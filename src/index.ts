import type {
  AddonContext,
  AddonObserverSnapshot,
  AddonObserverTimelineItem,
  AddonObserverTimelineResponse,
  AddonSettingsSchema,
  IAddon,
} from '@rastrokit/sdk'
import { AppError, Either } from '@rastrokit/sdk'
import { z } from 'zod'

import {
  buildCodexTimelineItem,
  type CodexBlock,
  type CodexDay,
  getLocalDateKey,
  groupCodexSession,
  isClosed,
  isRecent,
  parseLocalDay,
} from './session-blocks'
import {
  CodexSessionScanner,
  type CodexSessionLog,
  defaultCodexSessionsDirectory,
  resolveSessionsDirectory,
} from './session-scanner'

const ADDON_ID = 'rastrokit-codex'
const POLL_MS = 15_000
const DEFAULT_GAP_MINUTES = 15
const defaultDirectory = defaultCodexSessionsDirectory()

const settingsSchema = z.object({
  enableCodexObserver: z.boolean().default(true),
  sessionGapMinutes: z
    .number()
    .int()
    .min(1)
    .max(120)
    .default(DEFAULT_GAP_MINUTES),
  codexSessionsPath: z.string().trim().min(1).default(defaultDirectory),
})

interface CodexObserverSettings {
  readonly enabled: boolean
  readonly gapMs: number
  readonly directory: string
}

type ScanResult = Either<AppError, readonly CodexSessionLog[]>

function blocksForDay(
  sessions: readonly CodexSessionLog[],
  day: CodexDay,
  gapMs: number,
): CodexBlock[] {
  return sessions
    .filter((log) => log.modifiedAt >= day.start)
    .flatMap((log) => groupCodexSession(log.session, day, gapMs))
    .sort((left, right) => left.start - right.start)
}

function idleSnapshot(statusLabel: string): AddonObserverSnapshot {
  return { status: 'idle', statusLabel, items: [] }
}

export class CodexAddon implements IAddon {
  private readonly scanner = new CodexSessionScanner()
  private readonly savedByWorkspaceDay = new Map<string, Set<string>>()
  private context: AddonContext | null = null
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private poll: Promise<void> | undefined
  private lastPollDay: string | undefined

  activate(context: AddonContext): void {
    this.context = context
    context.contributions.settings.register(
      (): AddonSettingsSchema => [
        {
          id: 'codex-observer',
          label: 'Codex',
          groups: [
            {
              id: 'codex-observer-settings',
              label: 'Sessões locais',
              fields: [
                {
                  id: 'enableCodexObserver',
                  label: 'Mostrar sessões do Codex no Observar',
                  type: 'boolean',
                  scope: 'configuration',
                  defaultValue: true,
                },
                {
                  id: 'sessionGapMinutes',
                  label: 'Intervalo máximo entre interações (minutos)',
                  description: 'Defina um intervalo de 1 a 120 minutos.',
                  type: 'number',
                  scope: 'configuration',
                  defaultValue: DEFAULT_GAP_MINUTES,
                },
                {
                  id: 'codexSessionsPath',
                  label: 'Pasta de sessões do Codex',
                  type: 'directory',
                  scope: 'configuration',
                  defaultValue: defaultDirectory,
                },
              ],
            },
          ],
        },
      ],
      {
        observerSnapshotProvider: ({ scope }) => {
          if (scope.kind !== 'workspace')
            return Either.success(idleSnapshot('Codex'))
          return this.getSnapshot(context, scope.workspaceId)
        },
        observerTimelineProvider: ({ scope, date }) => {
          if (scope.kind !== 'workspace') return Either.success({ items: [] })
          return this.getTimeline(context, scope.workspaceId, date)
        },
        onApply: ({ scope, values }) => {
          if (scope.kind !== 'workspace') return Either.success()
          if (!settingsSchema.safeParse(values).success) {
            return Either.failure(
              AppError.ValidationError('CODEX_OBSERVER_SETTINGS_INVALID'),
            )
          }

          return Either.success()
        },
      },
    )

    this.startPoll()
    this.pollTimer = setInterval(() => this.startPoll(), POLL_MS)
  }

  async deactivate(): Promise<void> {
    clearInterval(this.pollTimer)
    this.context = null
    await this.poll
    this.savedByWorkspaceDay.clear()
  }

  private async getSettings(
    context: AddonContext,
    workspaceId: string,
  ): Promise<Either<AppError, CodexObserverSettings>> {
    const result = await context.core.addons.getSettings(ADDON_ID, {
      kind: 'workspace',
      workspaceId,
    })
    if (result.isFailure()) return result.forwardFailure()

    const parsed = settingsSchema.safeParse(result.success.values)
    if (!parsed.success)
      return Either.failure(
        AppError.ValidationError('CODEX_OBSERVER_SETTINGS_INVALID'),
      )

    return Either.success({
      enabled: parsed.data.enableCodexObserver,
      gapMs: parsed.data.sessionGapMinutes * 60_000,
      directory: resolveSessionsDirectory(parsed.data.codexSessionsPath),
    })
  }

  private async getTimeline(
    context: AddonContext,
    workspaceId: string,
    date: string,
  ): Promise<Either<AppError, AddonObserverTimelineResponse>> {
    const day = parseLocalDay(date)
    if (!day)
      return Either.failure(
        AppError.ValidationError('CODEX_OBSERVER_DATE_INVALID'),
      )

    const settings = await this.getSettings(context, workspaceId)
    if (settings.isFailure()) return settings.forwardFailure()
    if (!settings.success.enabled) return Either.success({ items: [] })

    const sessions = await this.scanner.scan(
      settings.success.directory,
      day.start,
    )
    if (sessions.isFailure()) return sessions.forwardFailure()

    const now = Date.now()
    const gapMs = settings.success.gapMs
    const items = blocksForDay(sessions.success, day, gapMs).map((block) =>
      buildCodexTimelineItem(block, now, gapMs),
    )

    return Either.success({ items })
  }

  private async getSnapshot(
    context: AddonContext,
    workspaceId: string,
  ): Promise<Either<AppError, AddonObserverSnapshot>> {
    const settings = await this.getSettings(context, workspaceId)
    if (settings.isFailure()) return settings.forwardFailure()
    if (!settings.success.enabled)
      return Either.success(idleSnapshot('Captura do Codex desativada'))

    const now = Date.now()
    const day = parseLocalDay(getLocalDateKey(now))
    if (!day)
      return Either.failure(AppError.Internal('CODEX_OBSERVER_DATE_INVALID'))

    const sessions = await this.scanner.scan(
      settings.success.directory,
      day.start,
    )
    if (sessions.isFailure()) return sessions.forwardFailure()

    const gapMs = settings.success.gapMs
    const active = blocksForDay(sessions.success, day, gapMs).filter((block) =>
      isRecent(block, now, gapMs),
    )
    if (active.length === 0)
      return Either.success(idleSnapshot('Sem atividade recente no Codex'))

    return Either.success({
      status: 'active',
      statusLabel: `${active.length} bloco(s) ativo(s) no Codex`,
      items: active.map((block) => {
        const item = buildCodexTimelineItem(block, now, gapMs)
        return {
          itemId: item.itemId,
          title: item.title,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
          status: 'pending',
          timestamp: item.endedAt,
          durationSeconds: item.durationSeconds,
          data: { isLive: true },
          availableActions: [],
        }
      }),
    })
  }

  private startPoll(): void {
    const context = this.context
    if (!context || this.poll) return

    this.poll = this.persistClosedBlocks(context)
      .catch(() => {
        console.warn('[Codex] Falha ao atualizar as sessões locais.')
      })
      .finally(() => {
        this.poll = undefined
      })
  }

  private async persistClosedBlocks(context: AddonContext): Promise<void> {
    const now = Date.now()
    const today = parseLocalDay(getLocalDateKey(now))
    if (!today) return
    const previous = parseLocalDay(getLocalDateKey(today.start - 1))
    if (!previous) return

    if (this.lastPollDay !== today.key) {
      this.savedByWorkspaceDay.clear()
      this.lastPollDay = today.key
    }

    const workspaces = await context.core.workspaces.list()
    if (workspaces.isFailure()) return

    const scans = new Map<string, Promise<ScanResult>>()

    for (const workspace of workspaces.success) {
      if (this.context !== context) return
      const result = await this.getSettings(context, workspace.id)
      if (result.isFailure() || !result.success.enabled) continue

      const { directory, gapMs } = result.success
      let scan = scans.get(directory)
      if (!scan) {
        scan = this.scanner.scan(directory, previous.start)
        scans.set(directory, scan)
      }

      const sessions = await scan
      if (sessions.isFailure()) continue

      for (const day of [previous, today]) {
        if (this.context !== context) return
        const key = JSON.stringify([workspace.id, day.key])
        const saved = this.savedByWorkspaceDay.get(key)
        const items = blocksForDay(sessions.success, day, gapMs)
          .filter(
            (block) => isClosed(block, now, gapMs) && !saved?.has(block.id),
          )
          .map((block) => buildCodexTimelineItem(block, now, gapMs))

        await this.writeClosedBlocks(context, workspace.id, day.key, key, items)
      }
    }
  }

  private async writeClosedBlocks(
    context: AddonContext,
    workspaceId: string,
    date: string,
    key: string,
    items: readonly AddonObserverTimelineItem[],
  ): Promise<void> {
    if (items.length === 0) return

    const saved = await context.core.observer.appendTimeline({
      workspaceId,
      date,
      items,
    })
    if (saved.isFailure()) return

    const ids = this.savedByWorkspaceDay.get(key)
    this.savedByWorkspaceDay.set(
      key,
      new Set([...(ids ?? []), ...items.map((item) => item.itemId)]),
    )
  }
}

export default new CodexAddon()
