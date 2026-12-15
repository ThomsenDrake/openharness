/**
 * `harness device notify "<question>"`: an agent's one line for the person, posted to the devices' own listener, which
 * rings the dial with it (docs/plans/2026-11-16-dial-agent-notify-design.md). An agent runs it, often with a command's
 * output pasted in: any text is one line and exit 0, never an error, so the agent's turn goes on. The question, its
 * `--suggest` and `--waiting|--proceeding` make that one line, `Waiting · <q> · Suggest: <s>`,
 * `Proceeding · <q> · Doing: <s>` or `<q> · Suggest: <s>` (docs/plans/2026-11-22-needs-you-notify-design.md).
 * A card stays until its agent closes it: `--list` shows the caller's open cards and `--done <id>|all` closes them
 * (docs/plans/2026-11-27-dial-notice-cards-agent-closes-design.md). In Clarify's turn the agent asks in its own app, so a
 * notice there rings nothing and answers `not needed` (docs/plans/2026-11-30-notice-reply-design.md, "Clarify's turn").
 */
import { lstatSync, readdirSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import {
  MAX_VIBE_LOCK_BYTES, MAX_VIBE_META_BYTES, parseVibeLease, readRegularJsonFileSync, vibeSessionIdFromLockName, vibeSessionRoot,
} from '../engines/vibe/session.js'
import {
  composeNotice, isNoticeCard, isNoticeResult, NOTICE_CARD_ID, NOTICE_FULL, NOTICE_LIST_ANSWER_MAX, NOTICE_SESSION, noticeFolder,
  parseNotice, type NoticeAsk, type NoticeEngine,
} from '../lib/dialNotice.js'
import { maskSecrets } from '../lib/secretMask.js'
import { askDevices } from './listenerClient.js'

export const NOTICE_USAGE = 'harness device notify "<question>" [--suggest "<recommendation>"] [--waiting|--proceeding] [--engine <name>] [--session-id <id>] [--json]  for an agent: ring the dial when it needs the person to decide or act; --list [--json] shows your open cards, --done <id>|all closes them'

export interface NoticeDeps {
  dataDir: string
  env: NodeJS.ProcessEnv
  cwd: string
  vibeHome?: string
  alive?: (pid: number) => boolean
  out(line: string): void
  err(line: string): void
  /** `askDevices` by default; [options.why] hears the reason for a null. */
  ask?: (message: { type: string } & Record<string, unknown>, options?: { maxBytes?: number; why?: (reason: string) => void }) =>
    Promise<Record<string, unknown> | number | null>
}

export interface NoticeCallerOptions {
  engine?: NoticeEngine
  sessionId?: string
  vibeHome?: string
  alive?: (pid: number) => boolean
}

/** A card's age as `--list` prints it: seconds under a minute, minutes under an hour, else hours. */
export function formatAge(ageS: number): string {
  if (ageS < 60) return `${ageS}s`
  return ageS < 3600 ? `${Math.floor(ageS / 60)}m` : `${Math.floor(ageS / 3600)}h`
}

const session = (id: string | undefined): id is string => id !== undefined && NOTICE_SESSION.test(id)

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function activeVibeSessionInfo(vibeHome: string, sessionId: string): { subagent: boolean; running: boolean; cwd?: string } {
  const dir = join(vibeSessionRoot(vibeHome), 'unified', sessionId)
  try {
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return { subagent: false, running: false }
  } catch {
    return { subagent: false, running: false }
  }
  const summary = asObject(readRegularJsonFileSync(join(dir, 'listing-summary.json'), MAX_VIBE_META_BYTES))
  const entry = asObject(summary?.entry)
  const identity = asObject(entry?.identity)
  const sessionObj = asObject(entry?.session)
  const statusObj = asObject(sessionObj?.status)
  const metadata = asObject(entry?.metadata)
  const meta = asObject(readRegularJsonFileSync(join(dir, 'meta.json'), MAX_VIBE_META_BYTES))
  const openOpts = asObject(readRegularJsonFileSync(join(dir, 'open_options.json'), MAX_VIBE_LOCK_BYTES))
  const hasParent = (typeof identity?.parent_session_id === 'string' && identity.parent_session_id.length > 0)
    || (typeof sessionObj?.parentSessionId === 'string' && sessionObj.parentSessionId.length > 0)
    || (typeof metadata?.parent_session_id === 'string' && metadata.parent_session_id.length > 0)
    || (typeof meta?.parent_session_id === 'string' && meta.parent_session_id.length > 0)
  const subagent = identity?.kind === 'subagent' || (identity?.kind !== 'fork' && hasParent)
  const running = statusObj?.type === 'running'
  const metaEnv = asObject(meta?.environment)
  const cwd = [metadata?.cwd, openOpts?.cwd, metaEnv?.working_directory, meta?.origin_directory]
    .find((v): v is string => typeof v === 'string' && v.length > 0)
  return { subagent, running, cwd }
}

function narrowRunning(candidates: readonly { sessionId: string; running: boolean }[]): string | undefined {
  if (candidates.length === 1) return candidates[0].sessionId
  const running = candidates.filter((item) => item.running)
  return running.length === 1 ? running[0].sessionId : undefined
}

function detectVibeSessionId(vibeHome: string, cwd: string, alive: (pid: number) => boolean): string | undefined {
  const activeDir = join(vibeSessionRoot(vibeHome), 'active')
  let entries
  try {
    const info = lstatSync(activeDir)
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined
    entries = readdirSync(activeDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const targetCwd = cwd ? resolve(cwd) : ''
  const live: Array<{ sessionId: string; running: boolean; cwd?: string }> = []
  for (const entry of entries) {
    if (live.length >= 64) break
    if (!entry.isFile()) continue
    const sessionId = vibeSessionIdFromLockName(entry.name)
    if (!sessionId) continue
    const raw = readRegularJsonFileSync(join(activeDir, entry.name), MAX_VIBE_LOCK_BYTES)
    const lease = parseVibeLease(raw, sessionId)
    if (!lease || !alive(lease.processId)) continue
    const info = activeVibeSessionInfo(vibeHome, sessionId)
    if (info.subagent) continue
    live.push({ sessionId, running: info.running, cwd: info.cwd })
  }
  if (live.length === 0) return undefined
  if (targetCwd) {
    const exact = live.filter((item) => item.cwd && resolve(item.cwd) === targetCwd)
    if (exact.length > 0) {
      const picked = narrowRunning(exact)
      if (picked) return picked
    } else {
      const parents = live
        .map((item) => ({ item, root: item.cwd ? resolve(item.cwd) : '' }))
        .filter(({ root }) => root.length > 0 && targetCwd.startsWith(root.endsWith(sep) ? root : root + sep))
      if (parents.length > 0) {
        const deepest = Math.max(...parents.map(({ root }) => root.length))
        const picked = narrowRunning(parents.filter(({ root }) => root.length === deepest).map(({ item }) => item))
        if (picked) return picked
      }
    }
  }
  return narrowRunning(live)
}

/** Who calls, from this process's own environment and folder: nothing else of either leaves it. */
export function noticeCaller(
  env: NodeJS.ProcessEnv,
  cwd: string,
  options?: NoticeCallerOptions,
): Pick<NoticeAsk, 'engine' | 'sessionId' | 'folder'> {
  const caller: Pick<NoticeAsk, 'engine' | 'sessionId' | 'folder'> = {}
  if (options?.engine) {
    caller.engine = options.engine
    if (session(options.sessionId)) caller.sessionId = options.sessionId
  } else if (env.CLAUDECODE === '1' && session(env.CLAUDE_CODE_SESSION_ID)) {
    caller.engine = 'claude'
    caller.sessionId = env.CLAUDE_CODE_SESSION_ID
  } else if (session(env.CODEX_THREAD_ID)) {
    caller.engine = 'codex'
    caller.sessionId = env.CODEX_THREAD_ID
  } else if (env.VIBE_SESSION === '1') {
    caller.engine = 'vibe'
    if (session(options?.sessionId)) {
      caller.sessionId = options.sessionId
    } else if (session(env.VIBE_SESSION_ID)) {
      caller.sessionId = env.VIBE_SESSION_ID
    } else {
      const vibeHome = options?.vibeHome || env.VIBE_HOME || (env.HOME ? join(env.HOME, '.vibe') : undefined)
      if (vibeHome) {
        const detected = detectVibeSessionId(vibeHome, cwd, options?.alive ?? pidAlive)
        if (session(detected)) caller.sessionId = detected
      }
    }
  }
  const folder = noticeFolder(basename(cwd))
  if (folder) caller.folder = folder
  return caller
}

/** [words]: what follows `notify`. `--done` first, then `--list`, then the question, so closing or listing never rings.
 *  0 with `shown <id>`, `shown`, `no dial`, `limited` or `not needed` (nothing to ring for: no card) on stdout; 1 with
 *  the usage when there is no question: none, flags alone other than `--list` or `--done` (which exit 0), or only
 *  `--help` or `-h`. */
export async function runNotice(words: string[], deps: NoticeDeps): Promise<number> {
  const { question: asked, suggest: suggested, state, json, list, done, engine, sessionId } = parseNotice(words)
  const ask = deps.ask ?? ((message, options) => askDevices(deps.dataDir, message, options))
  const caller = noticeCaller(deps.env, deps.cwd, { engine, sessionId, vibeHome: deps.vibeHome, alive: deps.alive })
  if (done !== undefined || list) {
    // Typed outside an agent's session, the caller names no cards: nothing is asked.
    if (!caller.sessionId) return 0
    // Every outcome exits 0 and prints nothing, a malformed id too: an agent that lost track of its cards after a
    // compaction can run it safely.
    if (done !== undefined) {
      if (done === 'all' || NOTICE_CARD_ID.test(done)) await ask({ type: 'noticeDone', ...caller, id: done })
      return 0
    }
    const answer = await ask({ type: 'noticeList', ...caller }, { maxBytes: NOTICE_LIST_ANSWER_MAX })
    const listed = typeof answer === 'object' ? answer?.cards : undefined
    // Another process's answer: only what is a card is printed, and only a card's own fields.
    const cards = (Array.isArray(listed) ? listed : []).filter(isNoticeCard)
      .map(({ id, ageS, kind, line }) => ({ id, ageS, kind, line }))
    if (cards.length === 0) return 0
    if (json) deps.out(JSON.stringify(cards))
    else for (const card of cards) deps.out(`${card.id} ${formatAge(card.ageS)} ${card.kind} ${card.line}`)
    return 0
  }
  // Masked before the line and the whole text are composed, so no key an agent pasted leaves the machine.
  const question = maskSecrets(asked)
  const suggest = suggested === undefined ? undefined : maskSecrets(suggested)
  const text = composeNotice(question.text, suggest?.text, state)
  if (!text) {
    deps.err(NOTICE_USAGE)
    return 1
  }
  const masked = question.count + (suggest?.count ?? 0)
  if (masked > 0) deps.err(`harness device notify: ${masked} ${masked === 1 ? 'secret' : 'secrets'} masked as [secret]`)
  // The whole text, for a dial that shows more than the line: sent only when the line cut it.
  const full = composeNotice(question.text, suggest?.text, state, NOTICE_FULL)
  let reason: string | undefined
  const answer = await ask({ type: 'notice', text, ...(full !== text && { full }), ...caller }, { why: (said) => { reason = said } })
  const said = typeof answer === 'object' ? answer?.result : undefined
  // The listener's own rate (429) refuses a loop of notices before the devices hear them: over a limit all the same.
  const result = answer === 429 ? 'limited' : isNoticeResult(said) ? said : 'no dial'
  // A card shown has its id, so its agent can close it without a list. A caller with no session gets none: `--done`
  // sends nothing without one.
  const given = typeof answer === 'object' ? answer?.id : undefined
  const id = result === 'shown' && caller.sessionId && typeof given === 'string' && NOTICE_CARD_ID.test(given)
    ? given
    : undefined
  if (json) deps.out(JSON.stringify(id ? { result, id } : { result }))
  else deps.out(id ? `${result} ${id}` : result)
  if (typeof answer === 'number' && answer !== 429) reason = `status ${answer}`
  else if (answer !== null && typeof answer === 'object' && !isNoticeResult(said)) reason = 'unknown result'
  // A no dial says why, so a failed run shows which one it was. Not for `no listener`: an agent's shell would see it
  // each time no devices run. Only `notify` writes it: dial-watch's stderr is the Device app's log, attach promises none.
  if (reason && reason !== 'no listener') deps.err(`harness device notify: ${reason}`)
  return 0
}
