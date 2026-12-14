import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import {
  buildCodexTimelineItem,
  getLocalDateKey,
  groupCodexSession,
  parseLocalDay,
} from './session-blocks'
import { parseCodexSession } from './session-parser'

const fixture = readFileSync(
  new URL('./fixtures/codex-session.sanitized.jsonl', import.meta.url),
  'utf8',
)

describe('leitura dos logs do Codex', () => {
  it('lê os dois registros do mesmo pedido uma vez e extrai evidências da amostra real sanitizada', () => {
    const session = parseCodexSession([...fixture.split('\n'), '{"timestamp":'])
    if (!session) return expect.fail('Sessão da fixture não foi reconhecida')

    expect(session.title).toBe('Revisar a importação de tarefas')
    expect(
      session.interactions.filter((entry) => entry.kind === 'prompt'),
    ).toHaveLength(1)
    expect(session.interactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'command',
          files: ['src/tasks.ts'],
          project: 'demo',
        }),
        expect.objectContaining({
          kind: 'file-change',
          files: ['src/import.ts'],
        }),
        expect.objectContaining({ kind: 'tool' }),
        expect.objectContaining({
          kind: 'reply',
          model: 'codex-fixture-model',
        }),
      ]),
    )
  })

  it('ignora uma sessão que só tem contexto injetado e chamadas automáticas', () => {
    const time = '2026-12-14T12:00:00Z'
    const rows = [
      { type: 'session_meta', payload: { id: 'automated' } },
      {
        timestamp: time,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<environment_context>ambiente</environment_context>',
            },
          ],
        },
      },
      {
        timestamp: time,
        type: 'response_item',
        payload: { type: 'function_call', name: 'exec_command' },
      },
    ]
    expect(
      parseCodexSession(rows.map((row) => JSON.stringify(row))),
    ).toBeUndefined()
  })

  it('trata um pedido enviado como imagem como interação do usuário', () => {
    const time = '2026-12-14T12:00:00Z'
    const rows = [
      { type: 'session_meta', payload: { id: 'image' } },
      {
        timestamp: time,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image' }],
        },
      },
      {
        timestamp: time,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'local_image' }] },
        },
      },
    ]
    const session = parseCodexSession(rows.map((row) => JSON.stringify(row)))
    expect(session?.title).toBe('[Imagem no pedido]')
    expect(session?.interactions).toHaveLength(1)
  })

  it('divide no limite configurado e conserva a identidade da conversa', () => {
    const session = parseCodexSession(fixture.split('\n'))
    if (!session) return expect.fail('Fixture inválida')

    const start = Date.parse('2026-12-14T12:00:00Z')
    const day = parseLocalDay(getLocalDateKey(start))
    if (!day) return expect.fail('Data inválida')
    const blocks = groupCodexSession(
      {
        ...session,
        interactions: [
          ...session.interactions,
          { kind: 'prompt', at: start + 16 * 60_000, prompt: 'Segundo pedido' },
        ],
      },
      day,
      15 * 60_000,
    )

    const items = blocks.map((block) =>
      buildCodexTimelineItem(block, start + 45 * 60_000, 15 * 60_000),
    )
    expect(items).toHaveLength(2)
    expect(new Set(items.map((item) => item.title))).toEqual(
      new Set([session.title]),
    )
    expect(new Set(items.map((item) => item.eventGroup?.id))).toEqual(
      new Set([session.id]),
    )
    expect(items.map((item) => item.durationSeconds)).toEqual([45, 0])
  })
})
