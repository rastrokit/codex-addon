import { posix, win32 } from 'node:path'

import { z } from 'zod'

const messagePart = z.object({
  type: z.string(),
  text: z.string().optional(),
})

const completedItem = z.object({
  type: z.string(),
  id: z.string().optional(),
  content: z.array(messagePart).optional(),
  cwd: z.string().optional(),
  changes: z.record(z.string(), z.object({ type: z.string() })).optional(),
  parsed_cmd: z.array(z.object({ path: z.string().optional() })).optional(),
  path: z.string().optional(),
})

const logRow = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session_meta'),
    payload: z.object({
      id: z.string().min(1),
      cwd: z.string().optional(),
      parent_thread_id: z.string().nullish(),
    }),
  }),
  z.object({
    type: z.literal('turn_context'),
    payload: z.object({
      cwd: z.string().optional(),
      model: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('token_usage_record'),
    payload: z.object({ model: z.string().optional() }),
  }),
  z.object({
    type: z.literal('event_msg'),
    timestamp: z.string(),
    payload: z.object({
      type: z.string(),
      item: completedItem.optional(),
      message: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('response_item'),
    timestamp: z.string(),
    payload: z.object({
      type: z.string(),
      role: z.string().optional(),
      content: z.array(messagePart).nullish(),
      name: z.string().optional(),
      call_id: z.string().optional(),
      arguments: z.string().optional(),
      input: z.string().optional(),
    }),
  }),
])

const pathArguments = z.object({
  path: z.string().optional(),
  file: z.string().optional(),
  file_path: z.string().optional(),
})

type ContentPart = z.infer<typeof messagePart>
type CompletedItem = z.infer<typeof completedItem>
type LogRow = z.infer<typeof logRow>
type LoggedToolCall = Extract<LogRow, { type: 'response_item' }>['payload']

type InteractionKind = 'prompt' | 'reply' | 'command' | 'file-change' | 'tool'

export interface CodexInteraction {
  readonly at: number
  readonly kind: InteractionKind
  readonly prompt?: string
  readonly project?: string
  readonly model?: string
  readonly files?: readonly string[]
}

export interface CodexSession {
  readonly id: string
  readonly title: string
  readonly interactions: readonly CodexInteraction[]
}

function parseRow(line: string): LogRow | undefined {
  try {
    const parsed = logRow.safeParse(JSON.parse(line))
    if (parsed.success) return parsed.data
  } catch {
    // A running Codex process can leave the last JSONL row incomplete.
  }
}

function cleanPrompt(text: string): string | undefined {
  const prompt = text
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .trim()

  if (!prompt) return
  if (prompt.startsWith('# AGENTS.md instructions for ')) return
  if (prompt.startsWith('<turn_aborted>')) return

  return prompt.replace(/\s+/g, ' ')
}

function shorten(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

function messageText(parts: readonly ContentPart[], partType: string): string {
  return parts
    .flatMap((part) => {
      if (part.type === partType && part.text) return [part.text]
      return []
    })
    .join('\n')
}

function fileName(path: string): string {
  return posix.basename(win32.basename(path.trim()))
}

function fileLabel(path: string, cwd: string | undefined): string {
  const style = path.startsWith('/') || cwd?.startsWith('/') ? posix : win32
  if (!style.isAbsolute(path)) return path.replace(/\\/g, '/')
  if (!cwd) return fileName(path)

  const relative = style.relative(cwd, path)
  if (!relative || relative.startsWith('..') || style.isAbsolute(relative))
    return fileName(path)

  return relative.replace(/\\/g, '/')
}

function readToolPaths(payload: LoggedToolCall): string[] {
  if (payload.name === 'apply_patch' && payload.input) {
    return Array.from(
      payload.input.matchAll(
        /^\*\*\* (?:Add|Update|Delete|Move to) File: (.+)$/gm,
      ),
      (match) => match[1],
    ).filter((path): path is string => Boolean(path))
  }

  if (!payload.arguments) return []

  try {
    const parsed = pathArguments.safeParse(JSON.parse(payload.arguments))
    if (!parsed.success) return []

    return [parsed.data.path, parsed.data.file, parsed.data.file_path].filter(
      (path): path is string => Boolean(path),
    )
  } catch {
    return []
  }
}

function completedInteraction(item: CompletedItem):
  | {
      kind: InteractionKind
      paths: readonly string[]
    }
  | undefined {
  if (item.type === 'CommandExecution') {
    const paths = item.parsed_cmd?.flatMap((command) => {
      if (command.path) return [command.path]
      return []
    })
    return { kind: 'command', paths: paths ?? [] }
  }

  if (item.type === 'FileChange' && item.changes) {
    return { kind: 'file-change', paths: Object.keys(item.changes) }
  }

  if (item.type === 'ImageView' && item.path) {
    return { kind: 'tool', paths: [item.path] }
  }

  if (item.type === 'McpToolCall') return { kind: 'tool', paths: [] }
}

export function parseCodexSession(
  lines: Iterable<string>,
): CodexSession | undefined {
  let sessionId: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  const interactions: CodexInteraction[] = []
  const seenIds = new Set<string>()
  const recentPrompts = new Map<string, { at: number; source: string }>()

  function record(
    at: number,
    kind: InteractionKind,
    rawPaths: readonly string[] = [],
    prompt?: string,
  ): void {
    const files = rawPaths.map((path) => fileLabel(path, cwd)).filter(Boolean)
    const project = cwd && fileName(cwd)
    interactions.push({
      at,
      kind,
      ...(prompt ? { prompt: shorten(prompt, 300) } : {}),
      ...(project ? { project } : {}),
      ...(model ? { model } : {}),
      ...(files.length > 0 ? { files } : {}),
    })
  }

  function recordPrompt(at: number, text: string, source: string): void {
    const prompt = cleanPrompt(text)
    if (!prompt) return

    const previous = recentPrompts.get(prompt)
    if (
      previous &&
      previous.source !== source &&
      Math.abs(at - previous.at) <= 2_000
    )
      return

    recentPrompts.set(prompt, { at, source })
    record(at, 'prompt', [], prompt)
  }

  for (const line of lines) {
    const row = parseRow(line)
    if (!row) continue

    if (row.type === 'session_meta') {
      if (row.payload.parent_thread_id) return
      sessionId = row.payload.id
      if (row.payload.cwd) cwd = row.payload.cwd
      continue
    }

    if (row.type === 'turn_context') {
      if (row.payload.cwd) cwd = row.payload.cwd
      if (row.payload.model) model = row.payload.model
      continue
    }

    if (row.type === 'token_usage_record') {
      if (row.payload.model) model = row.payload.model
      continue
    }

    const at = Date.parse(row.timestamp)
    if (!Number.isFinite(at)) continue

    if (row.type === 'event_msg') {
      if (row.payload.type === 'user_message' && row.payload.message) {
        recordPrompt(at, row.payload.message, 'user_message')
        continue
      }

      const item = row.payload.item
      if (row.payload.type !== 'item_completed' || !item) continue
      if (item.id && seenIds.has(item.id)) continue
      if (item.id) seenIds.add(item.id)

      if (item.type === 'UserMessage' && item.content) {
        const text = messageText(item.content, 'text')
        if (text.trim()) recordPrompt(at, text, 'UserMessage')
        if (
          !text.trim() &&
          item.content.some((part) => part.type === 'local_image')
        ) {
          recordPrompt(at, '[Imagem no pedido]', 'UserMessage')
        }
        continue
      }

      const action = completedInteraction(item)
      if (!action) continue
      if (item.cwd) cwd = item.cwd
      record(at, action.kind, action.paths)
      continue
    }

    const payload = row.payload
    if (payload.type === 'message' && payload.content) {
      if (payload.role === 'user') {
        const text = messageText(payload.content, 'input_text')
        if (text.trim()) recordPrompt(at, text, 'response_item')
        if (
          !text.trim() &&
          payload.content.some((part) => part.type === 'input_image')
        ) {
          recordPrompt(at, '[Imagem no pedido]', 'response_item')
        }
      }

      if (
        payload.role === 'assistant' &&
        messageText(payload.content, 'output_text').trim()
      ) {
        record(at, 'reply')
      }

      continue
    }

    if (payload.type !== 'function_call' && payload.type !== 'custom_tool_call')
      continue
    if (payload.call_id && seenIds.has(payload.call_id)) continue
    if (payload.call_id) seenIds.add(payload.call_id)
    record(at, 'tool', readToolPaths(payload))
  }

  if (!sessionId) return

  interactions.sort((left, right) => left.at - right.at)
  const firstPrompt = interactions.find(
    (interaction) => interaction.kind === 'prompt',
  )
  if (!firstPrompt?.prompt) return

  return {
    id: sessionId,
    title: shorten(firstPrompt.prompt, 100),
    interactions: interactions.filter(
      (interaction) => interaction.at >= firstPrompt.at,
    ),
  }
}
