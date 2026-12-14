import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  AddonContext,
  AddonSettingsValues,
  IAddonSettingsAPI,
} from '@rastrokit/sdk'
import { Either } from '@rastrokit/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CodexAddon } from './index'

const date = '2026-12-14'
const start = new Date(2026, 11, 14, 10).getTime()
const minute = 60_000
const scope = { kind: 'workspace', workspaceId: 'ws' } as const
let root: string
let addon: CodexAddon

function fixture(id: string, text: string, at: number): string {
  return [
    JSON.stringify({ type: 'session_meta', payload: { id } }),
    JSON.stringify({
      timestamp: new Date(at).toISOString(),
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    }),
  ].join('\n')
}

function createContext(values: AddonSettingsValues = {}) {
  const register = vi.fn<IAddonSettingsAPI['register']>()
  const appendTimeline = vi
    .fn<AddonContext['core']['observer']['appendTimeline']>()
    .mockResolvedValue(Either.success())
  const context = {
    core: {
      addons: {
        getSettings: async () =>
          Either.success({ values: { codexSessionsPath: root, ...values } }),
      },
      observer: { appendTimeline },
      workspaces: {
        list: async () =>
          Either.success([{ id: 'ws', name: 'Teste', status: 'configured' }]),
      },
    },
    contributions: { settings: { register } },
  } as unknown as AddonContext
  addon.activate(context)
  return { registration: register.mock.calls[0]?.[1], appendTimeline }
}

describe('provedores do Codex', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rastro-codex-addon-'))
    addon = new CodexAddon()
    vi.useFakeTimers()
    vi.setSystemTime(start + minute)

    const nested = join(root, '2026', '12', '14')
    await mkdir(nested, { recursive: true })

    const current = join(nested, 'rollout-current.jsonl')
    const stale = join(nested, 'rollout-stale.jsonl')
    await writeFile(current, fixture('current', 'Pedido do dia', start))
    await writeFile(
      stale,
      fixture('stale', 'Arquivo antigo não deve ser lido', start),
    )
    await utimes(current, new Date(start), new Date(start))
    await utimes(
      stale,
      new Date(start - 86_400_000),
      new Date(start - 86_400_000),
    )
  })

  afterEach(async () => {
    await addon.deactivate()
    vi.useRealTimers()
    await rm(root, { recursive: true, force: true })
  })

  it('ignora mtime antigo, mostra o ao vivo e só troca para o ID definitivo ao fechar a janela', async () => {
    const { registration } = createContext()
    const provider = registration?.observerTimelineProvider
    const snapshot = registration?.observerSnapshotProvider
    if (!provider || !snapshot)
      return expect.fail('Provedores do Observar não registrados')

    const first = await provider({ scope, date })
    if (first.isFailure()) return expect.fail(first.failure.messageKey)
    expect(first.success.items).toEqual([
      expect.objectContaining({
        itemId: `live-codex-current-${start}`,
        title: 'Pedido do dia',
        metadata: expect.objectContaining({
          isLive: true,
          pedidos: '1. Pedido do dia',
        }),
      }),
    ])

    const active = await snapshot({ scope })
    if (active.isFailure()) return expect.fail(active.failure.messageKey)
    expect(active.success.status).toBe('active')

    vi.setSystemTime(start + 4 * minute)
    const pending = await provider({ scope, date })
    if (pending.isFailure()) return expect.fail(pending.failure.messageKey)
    expect(pending.success.items).toEqual([
      expect.objectContaining({
        itemId: `live-codex-current-${start}`,
        subtitle: expect.stringContaining('Aguardando encerramento'),
      }),
    ])
    expect(pending.success.items[0]?.metadata).not.toHaveProperty('isLive')

    vi.setSystemTime(start + 15 * minute)
    const closed = await provider({ scope, date })
    if (closed.isFailure()) return expect.fail(closed.failure.messageKey)
    expect(closed.success.items).toEqual([
      expect.objectContaining({
        itemId: `codex-current-${start}`,
        supersedesItemIds: [`live-codex-current-${start}`],
      }),
    ])
  })

  it('grava um bloco já concluído pelo polling, mesmo sem abrir a timeline', async () => {
    vi.setSystemTime(start + 2 * minute)
    const { appendTimeline } = createContext({ sessionGapMinutes: 2 })

    await vi.waitFor(() =>
      expect(appendTimeline).toHaveBeenCalledExactlyOnceWith({
        workspaceId: 'ws',
        date,
        items: [expect.objectContaining({ itemId: `codex-current-${start}` })],
      }),
    )

    await vi.advanceTimersByTimeAsync(15_000)
    expect(appendTimeline).toHaveBeenCalledTimes(1)
  })

  it('respeita a captura desativada nos dois provedores', async () => {
    const { registration } = createContext({ enableCodexObserver: false })
    const timeline = await registration?.observerTimelineProvider?.({
      scope,
      date,
    })
    const snapshot = await registration?.observerSnapshotProvider?.({ scope })

    expect(timeline?.success).toEqual({ items: [] })
    expect(snapshot?.success).toMatchObject({ status: 'idle', items: [] })
  })
})
