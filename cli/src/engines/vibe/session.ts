import { constants, lstatSync, readdirSync } from 'node:fs'
import { lstat, open, readdir, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { openTranscriptSync } from '../kit/transcriptOpen.js'
import { closeSync, fstatSync, readSync } from 'node:fs'

export const MAX_VIBE_META_BYTES = 256 * 1024
export const MAX_VIBE_LOCK_BYTES = 16 * 1024
export const MAX_VIBE_CWD_CHARS = 4096

export const VIBE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
export const VIBE_LEGACY_DIR = /^session_\d{8}_\d{6}_([A-Za-z0-9-]+)$/

export type VibeStatusType = 'running' | 'idle' | 'failed'
export type VibeIdentityKind = 'root' | 'fork' | 'subagent'

export interface VibeLease {
  sessionId: string
  processId: number
  acquiredAt?: string
  leaseVersion?: number
}

export interface VibeUnifiedSummary {
  sessionId: string
  title?: string
  preview?: string
  status?: VibeStatusType
  createdAt?: number
  updatedAt?: number
  cwd?: string
  activeModel?: string
  agentName?: string
  approvalPolicy?: string
  reasoningEffort?: string
  identityKind?: VibeIdentityKind
  parentSessionId: string | null
  archivedAt: string | number | null
  entrypoint?: string
}

export interface VibeLegacyMeta {
  sessionId: string
  cwd?: string
  title?: string
  startTime?: string | number
  endTime?: string | number
  parentSessionId: string | null
  archivedAt: string | number | null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown, maxLen = 1024): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen ? value : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export function isVibeSubagentLockName(name: string): boolean {
  return name.startsWith('child-')
}

export function vibeSessionIdFromLockName(name: string): string | undefined {
  if (!name.endsWith('.lock.json') || isVibeSubagentLockName(name)) return undefined
  const id = name.slice(0, -'.lock.json'.length)
  return VIBE_SESSION_ID.test(id) ? id : undefined
}

export async function readRegularJsonFile(path: string, maxBytes: number): Promise<{ value: unknown; mtimeMs: number } | undefined> {
  let info
  try {
    info = await lstat(path)
  } catch {
    return undefined
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) return undefined
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch {
    return undefined
  }
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > maxBytes) return undefined
    const buffer = Buffer.alloc(opened.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > opened.size) return undefined
    return { value: JSON.parse(buffer.toString('utf8', 0, bytesRead)), mtimeMs: opened.mtimeMs }
  } catch {
    return undefined
  } finally {
    await handle.close()
  }
}

export function readRegularJsonFileSync(path: string, maxBytes: number): unknown | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined
  } catch {
    return undefined
  }
  let fd: number
  try {
    fd = openTranscriptSync(path)
  } catch {
    return undefined
  }
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size > maxBytes) return undefined
    const buffer = Buffer.alloc(opened.size + 1)
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
    if (bytesRead > opened.size) return undefined
    return JSON.parse(buffer.toString('utf8', 0, bytesRead))
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

export function parseVibeLease(value: unknown, expectedSessionId?: string): VibeLease | undefined {
  if (!isObject(value)) return undefined
  const processId = value.process_id
  const sessionId = value.session_id
  if (typeof processId !== 'number' || !Number.isSafeInteger(processId) || processId <= 0) return undefined
  if (typeof sessionId !== 'string' || !VIBE_SESSION_ID.test(sessionId) || isVibeSubagentLockName(sessionId)) return undefined
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) return undefined
  return {
    sessionId,
    processId,
    acquiredAt: nonEmptyString(value.acquired_at, 128),
    leaseVersion: finiteNumber(value.lease_version),
  }
}

function normalizeStatus(raw: unknown): VibeStatusType | undefined {
  return raw === 'running' || raw === 'idle' || raw === 'failed' ? raw : undefined
}

function normalizeIdentityKind(raw: unknown): VibeIdentityKind | undefined {
  return raw === 'root' || raw === 'fork' || raw === 'subagent' ? raw : undefined
}

function nonNullParent(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function archivedField(value: unknown): string | number | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return null
}

export async function readVibeUnifiedSession(sessionDir: string, sessionId: string): Promise<VibeUnifiedSummary | undefined> {
  try {
    const dirInfo = await lstat(sessionDir)
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return undefined
  } catch {
    return undefined
  }

  const [summaryRead, ownerRead, metaRead, openOptionsRead] = await Promise.all([
    readRegularJsonFile(join(sessionDir, 'listing-summary.json'), MAX_VIBE_META_BYTES),
    readRegularJsonFile(join(sessionDir, 'owner.json'), MAX_VIBE_LOCK_BYTES),
    readRegularJsonFile(join(sessionDir, 'meta.json'), MAX_VIBE_META_BYTES),
    readRegularJsonFile(join(sessionDir, 'open_options.json'), MAX_VIBE_LOCK_BYTES),
  ])

  const entry = isObject(summaryRead?.value) && isObject(summaryRead.value.entry) ? summaryRead.value.entry : undefined
  const session = isObject(entry?.session) ? entry.session : undefined
  const metadata = isObject(entry?.metadata) ? entry.metadata : undefined
  const identity = isObject(entry?.identity) ? entry.identity : undefined
  const meta = isObject(metaRead?.value) ? metaRead.value : undefined
  const metaEnv = isObject(meta?.environment) ? meta.environment : undefined
  const openOpts = isObject(openOptionsRead?.value) ? openOptionsRead.value : undefined
  const owner = isObject(ownerRead?.value) ? ownerRead.value : undefined

  if (!entry && !meta && !openOpts && !owner) return undefined

  const parentSessionId = nonNullParent(identity?.parent_session_id)
    ?? nonNullParent(session?.parentSessionId)
    ?? nonNullParent(metadata?.parent_session_id)
    ?? nonNullParent(meta?.parent_session_id)

  const identityKind = normalizeIdentityKind(identity?.kind)
  const archivedAt = archivedField(meta?.archived_at)
  const statusObj = isObject(session?.status) ? session.status : undefined
  const status = normalizeStatus(statusObj?.type)

  const cwd = nonEmptyString(metadata?.cwd, MAX_VIBE_CWD_CHARS)
    ?? nonEmptyString(openOpts?.cwd, MAX_VIBE_CWD_CHARS)
    ?? nonEmptyString(metaEnv?.working_directory, MAX_VIBE_CWD_CHARS)
    ?? nonEmptyString(meta?.origin_directory, MAX_VIBE_CWD_CHARS)

  const title = nonEmptyString(session?.title, 512) ?? nonEmptyString(meta?.title, 512)
  const preview = nonEmptyString(session?.preview, 4096)
  const createdAt = parseTimestampMs(session?.createdAt) ?? parseTimestampMs(meta?.start_time)
  const updatedAt = parseTimestampMs(session?.updatedAt)
    ?? parseTimestampMs(meta?.bumped_at)
    ?? parseTimestampMs(meta?.end_time)
    ?? parseTimestampMs(meta?.start_time)
    ?? summaryRead?.mtimeMs
    ?? metaRead?.mtimeMs

  const entrypoint = nonEmptyString(owner?.entrypoint, 64)

  return {
    sessionId,
    ...(title !== undefined && { title }),
    ...(preview !== undefined && { preview }),
    ...(status !== undefined && { status }),
    ...(createdAt !== undefined && { createdAt }),
    ...(updatedAt !== undefined && { updatedAt }),
    ...(cwd !== undefined && { cwd }),
    ...(nonEmptyString(metadata?.active_model, 128) !== undefined && { activeModel: nonEmptyString(metadata?.active_model, 128) }),
    ...(nonEmptyString(metadata?.agent_name, 128) !== undefined && { agentName: nonEmptyString(metadata?.agent_name, 128) }),
    ...(nonEmptyString(metadata?.approval_policy, 128) !== undefined && { approvalPolicy: nonEmptyString(metadata?.approval_policy, 128) }),
    ...(nonEmptyString(metadata?.reasoning_effort, 64) !== undefined && { reasoningEffort: nonEmptyString(metadata?.reasoning_effort, 64) }),
    ...(identityKind !== undefined && { identityKind }),
    parentSessionId,
    archivedAt,
    ...(entrypoint !== undefined && { entrypoint }),
  }
}

export function isVibeSubagentSummary(summary: Pick<VibeUnifiedSummary, 'identityKind' | 'parentSessionId'>): boolean {
  if (summary.identityKind === 'subagent') return true
  if (summary.identityKind === 'fork') return false
  return summary.parentSessionId !== null
}

export async function readVibeLegacyMeta(sessionDir: string): Promise<VibeLegacyMeta | undefined> {
  const read = await readRegularJsonFile(join(sessionDir, 'meta.json'), MAX_VIBE_META_BYTES)
  if (!read || !isObject(read.value)) return undefined
  const meta = read.value
  const sessionId = nonEmptyString(meta.session_id, 128)
  if (!sessionId) return undefined
  const metaEnv = isObject(meta.environment) ? meta.environment : undefined
  const cwd = nonEmptyString(metaEnv?.working_directory, MAX_VIBE_CWD_CHARS)
    ?? nonEmptyString(meta.origin_directory, MAX_VIBE_CWD_CHARS)
  const title = nonEmptyString(meta.title, 512)
  return {
    sessionId,
    ...(cwd !== undefined && { cwd }),
    ...(title !== undefined && { title }),
    startTime: typeof meta.start_time === 'string' || typeof meta.start_time === 'number' ? meta.start_time : undefined,
    endTime: typeof meta.end_time === 'string' || typeof meta.end_time === 'number' ? meta.end_time : undefined,
    parentSessionId: nonNullParent(meta.parent_session_id),
    archivedAt: archivedField(meta.archived_at),
  }
}

export function vibeSessionRoot(vibeHome: string): string {
  return join(vibeHome, 'logs', 'session')
}

export function findVibeTranscriptSync(vibeHome: string, sessionId: string): string | null {
  if (!VIBE_SESSION_ID.test(sessionId) || isVibeSubagentLockName(sessionId)) return null
  const root = vibeSessionRoot(vibeHome)
  const unifiedDir = join(root, 'unified', sessionId)
  for (const name of ['listing-summary.json', 'meta.json']) {
    const candidate = join(unifiedDir, name)
    try {
      if (lstatSync(candidate).isFile()) return candidate
    } catch {
      continue
    }
  }
  try {
    const entries = readdirSync(root, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = VIBE_LEGACY_DIR.exec(entry.name)
      if (!match) continue
      const shortId = match[1]
      if (shortId !== sessionId && !sessionId.startsWith(shortId)) {
        const meta = readRegularJsonFileSync(join(root, entry.name, 'meta.json'), MAX_VIBE_META_BYTES)
        if (!isObject(meta) || meta.session_id !== sessionId) continue
      }
      const messages = join(root, entry.name, 'messages.jsonl')
      try {
        if (lstatSync(messages).isFile()) return messages
      } catch {
        continue
      }
    }
  } catch {
    return null
  }
  return null
}

export async function listActiveVibeLeases(vibeHome: string, maxLocks = 64): Promise<VibeLease[]> {
  const activeDir = join(vibeSessionRoot(vibeHome), 'active')
  let entries
  try {
    const dirInfo = await lstat(activeDir)
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return []
    entries = await readdir(activeDir, { withFileTypes: true })
  } catch {
    return []
  }
  const leases: VibeLease[] = []
  for (const entry of entries) {
    if (leases.length >= maxLocks) break
    if (!entry.isFile()) continue
    const sessionId = vibeSessionIdFromLockName(entry.name)
    if (!sessionId) continue
    const read = await readRegularJsonFile(join(activeDir, entry.name), MAX_VIBE_LOCK_BYTES)
    const lease = parseVibeLease(read?.value, sessionId)
    if (lease) leases.push(lease)
  }
  return leases
}
