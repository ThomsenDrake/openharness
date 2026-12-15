/**
 * Mistral Vibe Desktop's cloud sessions (`currentHostKind: "cloud-sandbox"`), read from the app's own query cache
 * (`code-cloud-cache.sqlite` under `le-chat-desktop`). Only `sessions.list`, `sessions.listPinned`, `sessions.byId`,
 * and `projects.list` rows are read — never `sessions.messages` or any credential/cookie store — and nothing is ever
 * written.
 *
 * Each read opens its own read-only SQLite connection and closes it immediately in `finally`, so we never hold the
 * app's `-wal` or `-shm` files open after Vibe Desktop quits.
 */
import { lstatSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { errorKind } from '../../lib/log.js'
import { builtinSqlite, idleWalStore, type DatabaseConstructor } from '../../lib/sqliteBuiltin.js'
import { vibeDesktopRoots } from './appPlaces.js'
import { observedTitle } from './observedTitle.js'

export const VIBE_CLOUD_DB = 'code-cloud-cache.sqlite'
export const VIBE_CLOUD_WATCHED: ReadonlySet<string> = new Set([VIBE_CLOUD_DB, `${VIBE_CLOUD_DB}-wal`])

const MAX_QUERY_ROWS = 256
const MAX_QUERY_BYTES = 2 * 1024 * 1024
const MAX_CLOUD_SESSIONS = 16
const BUSY_TIMEOUT_MS = 50
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
const SAFE_AGENT_NAME = /^[A-Za-z0-9._-]{1,64}$/
const CODE_AGENTS: ReadonlySet<string> = new Set(['vibe_code_web', 'nuage-session', 'vibe.code', 'vibe_code', 'code', 'default'])

const QUERY = "SELECT path, data, updated_at FROM queries WHERE path IN ('sessions.list','sessions.listPinned','sessions.byId','projects.list') ORDER BY updated_at ASC LIMIT " + MAX_QUERY_ROWS

export type VibeCloudStatus = 'working' | 'needs-you' | 'idle' | 'error'

export interface VibeCloudSession {
  id: string
  projectId?: string
  externalSessionId?: string
  agentName?: string
  title: string
  status: VibeCloudStatus
  waitingOn?: string
  updatedAt: number
}

export type VibeCloudRead =
  | { ok: true; sessions: readonly VibeCloudSession[] }
  | { ok: false; kind: string }

export interface VibeCloudStoreSeams {
  sqlite?: () => DatabaseConstructor | null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function mapCloudStatus(raw: Record<string, unknown>): { status: VibeCloudStatus; waitingOn?: string } {
  const status = raw.status
  const waitKind = raw.waitKind
  const hasWaitingSubagent = raw.hasWaitingSubagent === true
  if (status === 'active' && waitKind !== 'idle') return { status: 'working' }
  if (status === 'blocked') {
    if (waitKind === 'approval') return { status: 'needs-you', waitingOn: 'Approval needed' }
    if (waitKind === 'question') return { status: 'needs-you', waitingOn: 'A question' }
    if (hasWaitingSubagent) return { status: 'needs-you', waitingOn: 'Subagent waiting' }
    return { status: 'idle' }
  }
  if (status === 'failed') return { status: 'error' }
  return { status: 'idle' }
}

function priorityOf(status: VibeCloudStatus): number {
  if (status === 'needs-you') return 3
  if (status === 'working') return 2
  if (status === 'error') return 1
  return 0
}

export function cloudPaneIdOf(session: Pick<VibeCloudSession, 'id' | 'projectId' | 'externalSessionId' | 'agentName'>): string | undefined {
  if (session.projectId && SAFE_ID.test(session.projectId) && SAFE_ID.test(session.id)) {
    if (session.agentName && !CODE_AGENTS.has(session.agentName) && SAFE_AGENT_NAME.test(session.agentName)) {
      return `cloud:agent:${session.agentName}/${session.projectId}/${session.id}`
    }
    return `cloud:${session.projectId}/${session.id}`
  }
  if (session.externalSessionId && SAFE_ID.test(session.externalSessionId)) {
    return `cloud:ext:${session.externalSessionId}`
  }
  return undefined
}

export class VibeCloudStore {
  private readonly sqlite: () => DatabaseConstructor | null

  constructor(private readonly dir: string, seams: VibeCloudStoreSeams = {}) {
    this.sqlite = seams.sqlite ?? builtinSqlite
  }

  there(): boolean {
    try { return statSync(this.dir).isDirectory() } catch { return false }
  }

  read(): VibeCloudRead {
    try {
      const file = join(this.dir, VIBE_CLOUD_DB)
      let stats
      try {
        stats = lstatSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, sessions: [] }
        return { ok: false, kind: errorKind(error) }
      }
      if (!stats.isFile() || stats.isSymbolicLink()) return { ok: false, kind: 'not-a-file' }

      const Database = this.sqlite()
      if (!Database) return { ok: false, kind: 'no-sqlite' }

      let db: InstanceType<DatabaseConstructor> | undefined
      let rows: Array<{ path?: unknown; data?: unknown; updated_at?: unknown }>
      try {
        let location: string | URL = file
        if (idleWalStore(file)) {
          location = pathToFileURL(file)
          location.search = 'immutable=1'
        }
        db = new Database(location, { readOnly: true })
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
        rows = db.prepare(QUERY).all() as Array<{ path?: unknown; data?: unknown; updated_at?: unknown }>
      } finally {
        try { db?.close() } catch { /* closing a read-only handle */ }
      }

      const projectNames = new Map<string, string>()
      const rawById = new Map<string, { item: Record<string, unknown>; updatedAt: number }>()

      for (const row of rows) {
        if (typeof row.path !== 'string' || typeof row.data !== 'string' || row.data.length > MAX_QUERY_BYTES) continue
        let parsed: unknown
        try { parsed = JSON.parse(row.data) } catch { continue }
        if (!isObject(parsed)) continue
        const payload = parsed.json
        if (row.path === 'projects.list') {
          if (!isObject(payload) || !Array.isArray(payload.items)) continue
          for (const item of payload.items) {
            if (!isObject(item) || typeof item.id !== 'string' || !SAFE_ID.test(item.id)) continue
            const name = observedTitle(typeof item.name === 'string' ? item.name : undefined)
            if (name) projectNames.set(item.id, name)
          }
          continue
        }
        const items: unknown[] = isObject(payload) && Array.isArray(payload.items)
          ? payload.items
          : isObject(payload) ? [payload] : []
        const cacheUpdated = typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) && row.updated_at > 0
          ? row.updated_at
          : 0
        for (const item of items) {
          if (!isObject(item) || typeof item.id !== 'string' || !SAFE_ID.test(item.id)) continue
          const prev = rawById.get(item.id)
          if (!prev || cacheUpdated >= prev.updatedAt) {
            rawById.set(item.id, { item, updatedAt: cacheUpdated })
          }
        }
      }

      const sessions: VibeCloudSession[] = []
      for (const { item, updatedAt: cacheUpdated } of rawById.values()) {
        if (item.currentHostKind === 'local') continue
        if (item.isArchived === true) continue
        if (item.lineage !== null && item.lineage !== undefined) continue

        const id = item.id as string
        const projectId = typeof item.projectId === 'string' && SAFE_ID.test(item.projectId) ? item.projectId : undefined
        const externalSessionId = typeof item.externalSessionId === 'string' && SAFE_ID.test(item.externalSessionId)
          ? item.externalSessionId
          : undefined
        const agentName = typeof item.agentName === 'string' && SAFE_AGENT_NAME.test(item.agentName)
          ? item.agentName
          : undefined
        const title = observedTitle(typeof item.title === 'string' ? item.title : undefined)
          ?? (projectId ? projectNames.get(projectId) : undefined)
          ?? 'vibe'
        const { status, waitingOn } = mapCloudStatus(item)
        const updatedAt = parseIsoMs(item.bumpedAt) ?? parseIsoMs(item.createdAt) ?? cacheUpdated
        sessions.push({
          id,
          ...(projectId !== undefined && { projectId }),
          ...(externalSessionId !== undefined && { externalSessionId }),
          ...(agentName !== undefined && { agentName }),
          title,
          status,
          ...(waitingOn !== undefined && { waitingOn }),
          updatedAt,
        })
      }

      sessions.sort((a, b) =>
        priorityOf(b.status) - priorityOf(a.status)
        || b.updatedAt - a.updatedAt
        || a.id.localeCompare(b.id),
      )
      return { ok: true, sessions: sessions.slice(0, MAX_CLOUD_SESSIONS) }
    } catch (error) {
      return { ok: false, kind: errorKind(error) }
    }
  }
}

export function vibeCloudOption(
  platform: NodeJS.Platform,
  vars: NodeJS.ProcessEnv,
  home: string,
  override?: Pick<VibeCloudStore, 'there' | 'read'>,
): { watch: readonly string[]; store: Pick<VibeCloudStore, 'there' | 'read'> } | undefined {
  const root = vibeDesktopRoots(platform, vars, home)[0]
  if (!root) return undefined
  return { watch: root.watch, store: override ?? new VibeCloudStore(root.root) }
}
