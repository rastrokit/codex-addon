import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { AppError, Either } from '@rastrokit/sdk'
import { z } from 'zod'

import { parseCodexSession, type CodexSession } from './session-parser'

const fsError = z.object({ code: z.string() })
const MAX_CACHED_LOGS = 64

interface CachedLog {
  readonly modifiedAt: number
  readonly size: number
  readonly result: Promise<Either<AppError, CodexSessionLog | undefined>>
}

export interface CodexSessionLog {
  readonly modifiedAt: number
  readonly session: CodexSession
}

export function defaultCodexSessionsDirectory(): string {
  return join(homedir(), '.codex', 'sessions')
}

export function resolveSessionsDirectory(directory: string): string {
  if (directory === '~') return homedir()
  if (directory.startsWith('~/') || directory.startsWith('~\\')) {
    return resolve(homedir(), directory.slice(2))
  }

  return resolve(directory)
}

async function jsonlFiles(
  root: string,
): Promise<Either<AppError, readonly string[]>> {
  const pending = [root]
  const files: string[] = []

  while (pending.length > 0) {
    const directory = pending.pop()
    if (!directory) break

    const entries = await readdir(directory, { withFileTypes: true })
      .then((value) => Either.success(value))
      .catch((error) => {
        const parsed = fsError.safeParse(error)
        if (parsed.success && parsed.data.code === 'ENOENT')
          return Either.success([])
        return Either.failure(
          AppError.Internal('CODEX_SESSIONS_DIRECTORY_UNREADABLE'),
        )
      })
    if (entries.isFailure()) return entries.forwardFailure()

    for (const entry of entries.success) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) pending.push(path)
      if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path)
    }
  }

  return Either.success(files)
}

export class CodexSessionScanner {
  private readonly cache = new Map<string, CachedLog>()

  async scan(
    root: string,
    modifiedSince: number,
  ): Promise<Either<AppError, readonly CodexSessionLog[]>> {
    const files = await jsonlFiles(root)
    if (files.isFailure()) return files.forwardFailure()

    const sessions = new Map<string, CodexSessionLog>()
    for (const path of files.success) {
      const result = await this.readChangedFile(path, modifiedSince)
      if (result.isFailure()) return result.forwardFailure()

      const log = result.success
      if (!log) continue
      const previous = sessions.get(log.session.id)
      if (!previous || log.modifiedAt > previous.modifiedAt) {
        sessions.set(log.session.id, log)
      }
    }

    return Either.success(Array.from(sessions.values()))
  }

  private async readChangedFile(
    path: string,
    modifiedSince: number,
  ): Promise<Either<AppError, CodexSessionLog | undefined>> {
    try {
      const info = await stat(path)
      if (!info.isFile() || info.mtimeMs < modifiedSince)
        return Either.success(undefined)

      const cached = this.cache.get(path)
      if (
        cached &&
        cached.modifiedAt === info.mtimeMs &&
        cached.size === info.size
      )
        return cached.result

      const result = readFile(path, 'utf8')
        .then((contents) => {
          const session = parseCodexSession(contents.split('\n'))
          if (!session) return Either.success(undefined)
          return Either.success({ session, modifiedAt: info.mtimeMs })
        })
        .catch((error) => {
          const parsed = fsError.safeParse(error)
          if (parsed.success && parsed.data.code === 'ENOENT')
            return Either.success(undefined)
          return Either.failure(AppError.Internal('CODEX_SESSION_UNREADABLE'))
        })

      this.cache.delete(path)
      this.cache.set(path, {
        modifiedAt: info.mtimeMs,
        size: info.size,
        result,
      })
      if (this.cache.size > MAX_CACHED_LOGS) {
        const oldest = this.cache.keys().next()
        if (!oldest.done) this.cache.delete(oldest.value)
      }

      const read = await result
      if (read.isFailure() && this.cache.get(path)?.result === result)
        this.cache.delete(path)
      return read
    } catch (error) {
      const parsed = fsError.safeParse(error)
      if (parsed.success && parsed.data.code === 'ENOENT')
        return Either.success(undefined)
      return Either.failure(AppError.Internal('CODEX_SESSION_UNREADABLE'))
    }
  }
}
