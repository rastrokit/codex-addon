import type { AddonObserverTimelineItem } from '@rastrokit/sdk'

import type { CodexInteraction, CodexSession } from './session-parser'

export const LIVE_WINDOW_MS = 3 * 60_000

export interface CodexDay {
  readonly key: string
  readonly start: number
  readonly end: number
}

export interface CodexBlock {
  readonly id: string
  readonly session: CodexSession
  readonly start: number
  readonly end: number
  readonly interactions: readonly CodexInteraction[]
}

export function getLocalDateKey(timestamp: number): string {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function parseLocalDay(key: string): CodexDay | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return

  const day = new Date(`${key}T00:00:00`)
  const start = day.getTime()
  if (!Number.isFinite(start) || getLocalDateKey(start) !== key) return

  day.setDate(day.getDate() + 1)
  return { key, start, end: day.getTime() }
}

export function groupCodexSession(
  session: CodexSession,
  day: CodexDay,
  gapMs: number,
): CodexBlock[] {
  const blocks: CodexBlock[] = []
  let current: CodexBlock | undefined
  let interactions: CodexInteraction[] = []

  for (const interaction of session.interactions) {
    if (interaction.at < day.start) continue
    if (interaction.at >= day.end) break

    if (!current || interaction.at - current.end >= gapMs) {
      if (current) blocks.push(current)
      interactions = [interaction]
      current = {
        id: `codex-${session.id}-${interaction.at}`,
        session,
        start: interaction.at,
        end: interaction.at,
        interactions,
      }
      continue
    }

    interactions.push(interaction)
    current = { ...current, end: interaction.at }
  }

  if (current) blocks.push(current)
  return blocks
}

export function isClosed(
  block: CodexBlock,
  now: number,
  gapMs: number,
): boolean {
  return now - block.end >= gapMs
}

export function isRecent(
  block: CodexBlock,
  now: number,
  gapMs: number,
): boolean {
  const elapsed = now - block.end
  return (
    elapsed >= 0 && elapsed < LIVE_WINDOW_MS && !isClosed(block, now, gapMs)
  )
}

export function buildCodexTimelineItem(
  block: CodexBlock,
  now: number,
  gapMs: number,
): AddonObserverTimelineItem {
  const closed = isClosed(block, now, gapMs)
  const live = isRecent(block, now, gapMs)
  const projects = new Set<string>()
  const files = new Set<string>()
  const prompts: string[] = []
  const actions = new Map<CodexInteraction['kind'], number>()
  let model: string | undefined

  for (const interaction of block.interactions) {
    actions.set(interaction.kind, (actions.get(interaction.kind) ?? 0) + 1)
    if (interaction.project) projects.add(interaction.project)
    if (interaction.prompt) prompts.push(interaction.prompt)
    if (interaction.model) model = interaction.model
    if (interaction.files) interaction.files.forEach((file) => files.add(file))
  }

  const activity: string[] = []
  const actionLabels: readonly [CodexInteraction['kind'], string][] = [
    ['command', 'execuções de comando'],
    ['file-change', 'registros de alteração'],
    ['tool', 'registros de ferramenta'],
    ['reply', 'mensagens do Codex'],
  ]

  for (const [kind, label] of actionLabels) {
    const count = actions.get(kind)
    if (count) activity.push(`${count} ${label}`)
  }

  const subtitle: string[] = []
  if (live) subtitle.push('Ao vivo')
  if (!closed && !live) subtitle.push('Aguardando encerramento')
  if (projects.size > 0)
    subtitle.push(Array.from(projects).slice(0, 2).join(', '))
  if (prompts.length > 0) subtitle.push(`${prompts.length} pedido(s)`)
  if (activity.length > 0) subtitle.push(activity.slice(0, 2).join(', '))

  return {
    // The SDK uses the live- prefix to keep unfinished blocks out of the JSONL.
    itemId: closed ? block.id : `live-${block.id}`,
    ...(closed ? { supersedesItemIds: [`live-${block.id}`] } : {}),
    title: block.session.title,
    subtitle: subtitle.join(' • '),
    eventGroup: { id: block.session.id, label: block.session.title },
    startedAt: new Date(block.start).toISOString(),
    endedAt: new Date(block.end).toISOString(),
    durationSeconds: Math.floor((block.end - block.start) / 1000),
    availableActions: [],
    metadata: {
      source: 'codex_session',
      ...(live ? { isLive: true } : {}),
      ...(projects.size > 0
        ? { projetos: Array.from(projects).slice(0, 8).join(', ') }
        : {}),
      ...(activity.length > 0 ? { ações: activity.join('\n') } : {}),
      ...(prompts.length > 0
        ? {
            pedidos: prompts
              .slice(0, 6)
              .map((prompt, index) => `${index + 1}. ${prompt}`)
              .join('\n'),
          }
        : {}),
      ...(files.size > 0
        ? { arquivos: Array.from(files).slice(0, 12).join('\n') }
        : {}),
      ...(model ? { modelo: model } : {}),
    },
  }
}
