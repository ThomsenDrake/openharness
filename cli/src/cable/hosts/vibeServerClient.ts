/**
 * Mistral Vibe Desktop's local multiplexed `vibe-app-server` peer bus (`$VIBE_HOME/active/app-servers/*.json`):
 * used to check live session state (`session/read`) and submit voice turns (`session/turn/enqueue`) for local
 * Vibe Desktop sessions without UI automation.
 *
 * Security invariants (matching opencodeClient.ts):
 * - The directory and every registration file must be regular, non-symlink entries owned by this user within strict
 *   size and entry bounds (`O_NOFOLLOW` + `fstatSync`).
 * - Only non-shared (`role !== 'cli-shared'`) registrations whose `process_id` matches the session's verified live
 *   `vibe-app-server` PID and is owned by this user are contacted, strictly on `127.0.0.1` loopback.
 * - Tokens, transcripts, session IDs, and paths are never logged.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { CONTROL, MAX_TEXT, RUN_TIMEOUT_MS } from './orca.js'

export const MAX_SERVER_REG_BYTES = 4096
export const MAX_SERVER_REG_FILES = 32
export const MAX_SERVER_REPLY_BYTES = 1024 * 1024
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/

export type VibeServerPrompt = 'sent' | 'busy' | 'waiting' | 'gone' | 'failed'

export interface VibeServerClientDeps {
  vibeHome: string
  uid?: number
  platform: NodeJS.Platform
  alive?: (pid: number) => boolean
  timeoutMs?: number
}

export interface VibeServerClient {
  /** Whether a valid local peer registration exists for this live `vibe-app-server` PID (sync, no network). */
  hasPeer(pid: number): boolean
  /** Checks live session state via `session/read`, then enqueues a user turn via `session/turn/enqueue`. */
  prompt(pid: number, sessionId: string, text: string): Promise<VibeServerPrompt>
}

interface PeerReg {
  pid: number
  port: number
  token: string
}

interface HeldReply {
  held?: unknown
  result?: unknown
  error?: unknown
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function createVibeServerClient(deps: VibeServerClientDeps): VibeServerClient {
  const dir = join(deps.vibeHome, 'active', 'app-servers')
  const uid = deps.uid ?? process.getuid?.() ?? -1
  const alive = deps.alive ?? defaultAlive
  const timeoutMs = deps.timeoutMs ?? RUN_TIMEOUT_MS

  const owned = (st: Stats): boolean => deps.platform === 'win32' || st.uid === uid

  const readRegFile = (filePath: string): PeerReg | undefined => {
    const usable = (st: Stats): boolean => st.isFile() && st.size <= MAX_SERVER_REG_BYTES && owned(st)
    let fd: number | undefined
    try {
      if (!usable(lstatSync(filePath))) return undefined
      fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      if (!usable(fstatSync(fd))) return undefined
      const buf = Buffer.alloc(MAX_SERVER_REG_BYTES + 1)
      const size = readSync(fd, buf, 0, buf.length, 0)
      if (size > MAX_SERVER_REG_BYTES) return undefined
      const parsed: unknown = JSON.parse(buf.toString('utf8', 0, size))
      if (!isObject(parsed)) return undefined
      // Shared CLI app servers refuse peer writes (ADR 0023); Desktop's multiplexed server leaves role unset.
      if (parsed.role === 'cli-shared') return undefined
      const pid = parsed.process_id
      const port = parsed.port
      const token = parsed.token
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return undefined
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
      if (typeof token !== 'string' || token.length === 0 || token.length > 512) return undefined
      return { pid, port, token }
    } catch {
      return undefined
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  const findPeer = (pid: number): PeerReg | undefined => {
    if (!Number.isInteger(pid) || pid < 1 || !alive(pid)) return undefined
    let entries
    try {
      const st = lstatSync(dir)
      if (!st.isDirectory() || st.isSymbolicLink() || !owned(st)) return undefined
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return undefined
    }
    let checked = 0
    for (const entry of entries) {
      if (checked >= MAX_SERVER_REG_FILES) break
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      checked++
      const reg = readRegFile(join(dir, entry.name))
      if (reg && reg.pid === pid) return reg
    }
    return undefined
  }

  const rpc = (peer: PeerReg, payload: Record<string, unknown>): Promise<HeldReply | null> =>
    new Promise((resolve) => {
      let settled = false
      const done = (value: HeldReply | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolve(value)
      }
      const socket = createConnection({ host: '127.0.0.1', port: peer.port })
      const timer = setTimeout(() => done(null), timeoutMs)
      const chunks: Buffer[] = []
      let bytes = 0
      socket.on('error', () => done(null))
      socket.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > MAX_SERVER_REPLY_BYTES) return done(null)
        chunks.push(chunk)
      })
      socket.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8').trim())
          done(isObject(parsed) ? parsed : null)
        } catch {
          done(null)
        }
      })
      socket.on('close', () => done(null))
      socket.once('connect', () => {
        socket.end(`${JSON.stringify({ token: peer.token, ...payload })}\n`)
      })
    })

  return {
    hasPeer: (pid) => findPeer(pid) !== undefined,

    async prompt(pid, sessionId, text): Promise<VibeServerPrompt> {
      if (!SAFE_SESSION_ID.test(sessionId)) return 'failed'
      if (text.length === 0 || text.length > MAX_TEXT || CONTROL.test(text) || text.trim().length === 0) return 'failed'
      const peer = findPeer(pid)
      if (!peer) return 'gone'

      const readReply = await rpc(peer, {
        method: 'held',
        sessionId,
        request: 'session/read',
        params: { sessionId },
      })
      if (!readReply) return 'failed'
      if (readReply.held !== true) return 'gone'
      if (readReply.error !== null && readReply.error !== undefined) return 'failed'

      const result = isObject(readReply.result) ? readReply.result : undefined
      const state = isObject(result?.state) ? result.state : undefined
      const session = isObject(state?.session) ? state.session : undefined
      const status = isObject(session?.status) ? session.status : undefined
      if (status?.type === 'running') return 'busy'
      if (status?.type === 'blocked') return 'waiting'
      if (Array.isArray(state?.activeCallbacks) && state.activeCallbacks.length > 0) return 'waiting'
      const queue = isObject(state?.turnQueue) ? state.turnQueue : undefined
      if (queue?.paused === true) return 'busy'
      if (Array.isArray(queue?.items) && queue.items.length > 0) return 'busy'

      const id = randomUUID()
      const enqueueReply = await rpc(peer, {
        method: 'held',
        sessionId,
        request: 'session/turn/enqueue',
        params: {
          sessionId,
          idempotencyKey: id,
          entries: [{
            role: 'user',
            entryId: id,
            content: [{ type: 'text', text }],
            annotations: {},
          }],
        },
      })
      if (!enqueueReply) return 'failed'
      if (enqueueReply.held !== true) return 'gone'
      if (enqueueReply.error !== null && enqueueReply.error !== undefined) return 'failed'
      const enqueueResult = isObject(enqueueReply.result) ? enqueueReply.result : undefined
      return typeof enqueueResult?.queueItemId === 'string' && enqueueResult.queueItemId.length > 0 ? 'sent' : 'failed'
    },
  }
}
