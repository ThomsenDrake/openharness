import { basename, join } from 'node:path'
import {
  isVibeSubagentSummary,
  listActiveVibeLeases,
  readVibeUnifiedSession,
  vibeSessionRoot,
  type VibeUnifiedSummary,
} from '../../engines/vibe/session.js'
import { errorKind } from '../../lib/log.js'
import type { Pane } from './adapter.js'
import { vibeWatchRoots } from './appPlaces.js'
import { agentPlaceName, UNKNOWN_APP } from './hostDetect.js'
import { cutAnswer, observedAgentId } from './observed.js'
import { observedTitle } from './observedTitle.js'
import { MAX_TEXT } from './orca.js'
import type { Nested, NestedLookup } from './outer.js'
import { rexBlocksRunning, rexPaneIds, type RexPane } from './rex.js'
import { parentChain, type ProcessName } from './scannedApp.js'
import { isTabApp, type Tab, type TabTty } from './tabs.js'
import {
  isAdapterRefusal,
  type Caps,
  type HostAgent,
  type HostAgentState,
  type HostSource,
  type Nest,
  type PaneSwitch,
  type SendKind,
  type SendResult,
  type TypeResult,
} from './types.js'
import { vibePaneKey } from './vibeApp.js'
import { cloudPaneIdOf, VIBE_CLOUD_WATCHED, type VibeCloudStore } from './vibeCloudStore.js'
import type { VibeServerClient } from './vibeServerClient.js'

const GAP_MS = 250
const MAX_LOCKS = 64
const MAX_LISTED = 16
const MAX_WAITS = 64
const MAX_HINT_VALUE_BYTES = 256

export type VibeHookEventKind = 'session_start' | 'approval_requested' | 'question_asked' | 'turn_completed' | 'turn_failed'

export const VIBE_HINT_KEYS = [
  'TERM_PROGRAM',
  '__CFBundleIdentifier',
  'REX_SESSION',
  'REX_BLOCK',
  'TMUX',
  'TMUX_PANE',
  'CMUX_SURFACE_ID',
  'CMUX_WORKSPACE_ID',
  'KITTY_WINDOW_ID',
  'KITTY_LISTEN_ON',
  'WEZTERM_PANE',
  'ORCA_TERMINAL_HANDLE',
  'ORCA_AGENT_SESSION_ID',
  'ZELLIJ',
  'ZELLIJ_SESSION_NAME',
  'ZELLIJ_PANE_ID',
  'HERDR_PANE_ID',
  'HC_TERMINAL_ID',
] as const

const VIBE_HINT_KEY_SET: ReadonlySet<string> = new Set(VIBE_HINT_KEYS)

export interface VibeHookEvent {
  sessionId: string
  event: VibeHookEventKind
  tool?: string
  summary?: string
  cwd?: string
  hints?: Record<string, string>
}

const VIBE_HOOK_EVENTS: ReadonlySet<unknown> = new Set<VibeHookEventKind>([
  'session_start', 'approval_requested', 'question_asked', 'turn_completed', 'turn_failed',
])
const VIBE_HOOK_CONTROL = /[\u0000-\u001f\u007f]/
const VIBE_HOOK_SESSION = /^[A-Za-z0-9._-]{1,128}$/

export const VIBE_DESKTOP_VOICE_REFUSAL = 'Type in Vibe for Desktop sessions.'
export const VIBE_CLOUD_VOICE_REFUSAL = 'Type in Vibe for cloud sessions.'

export function parseVibeHookEvent(message: Record<string, unknown>): VibeHookEvent | null {
  const { sessionId, event, tool, summary, cwd, hints } = message
  if (typeof sessionId !== 'string' || !VIBE_HOOK_SESSION.test(sessionId)) return null
  if (!VIBE_HOOK_EVENTS.has(event)) return null
  if (tool !== undefined && (typeof tool !== 'string' || tool.length > 64 || VIBE_HOOK_CONTROL.test(tool))) return null
  if (summary !== undefined && (typeof summary !== 'string' || Buffer.byteLength(summary) > 200 || VIBE_HOOK_CONTROL.test(summary))) return null
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length > 1024 || VIBE_HOOK_CONTROL.test(cwd))) return null
  let parsedHints: Record<string, string> | undefined
  if (hints !== undefined) {
    if (!hints || typeof hints !== 'object' || Array.isArray(hints)) return null
    const entries = Object.entries(hints as Record<string, unknown>)
    if (entries.length > VIBE_HINT_KEYS.length) return null
    const clean: Record<string, string> = {}
    for (const [key, value] of entries) {
      if (!VIBE_HINT_KEY_SET.has(key)) return null
      if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > MAX_HINT_VALUE_BYTES || VIBE_HOOK_CONTROL.test(value)) {
        return null
      }
      clean[key] = value
    }
    if (Object.keys(clean).length > 0) parsedHints = clean
  }
  return {
    sessionId,
    event: event as VibeHookEventKind,
    ...(tool !== undefined && { tool }),
    ...(summary !== undefined && { summary }),
    ...(cwd !== undefined && { cwd }),
    ...(parsedHints !== undefined && { hints: parsedHints }),
  }
}

export interface VibeCliTarget {
  pid: number
  app: string
  host: string
  nest?: Nest
  pane?: Pane
  tab?: Tab
}

export interface VibeSourceDeps {
  vibeHome: string
  home: string
  platform?: NodeJS.Platform
  watch(folders: readonly string[], changed: (file?: string) => void): () => void
  after(ms: number, run: () => void): () => void
  processes(): Promise<readonly ProcessName[]>
  alive?(pid: number): boolean
  apps?(pids: readonly number[], rows: readonly ProcessName[]): Promise<ReadonlyMap<number, string>>
  madeBy?(pids: readonly number[], rows: readonly ProcessName[]): Promise<ReadonlyMap<number, Omit<Nested, 'pid' | 'rows'>>>
  ptyOwner?(pid: number, rows: readonly ProcessName[]): Promise<string | undefined>
  nested?: NestedLookup
  tty?(pid: number): Promise<TabTty | undefined>
  rexPanes?(): Promise<readonly RexPane[] | null>
  herdrTerminal?(pid: number): string | undefined
  vscodeTerminal?(pid: number): boolean
  cloud?: {
    watch: readonly string[]
    store: Pick<VibeCloudStore, 'there' | 'read'>
  }
  appServer?: VibeServerClient
  focusDesktop(paneId: string, agentId: string): Promise<boolean>
  canShowDesktop(paneId: string): boolean
  showDesktop(paneId: string, agentId: string): Promise<PaneSwitch>
  focusCli?(target: VibeCliTarget, agentId: string): Promise<boolean>
  canShowCli?(target: VibeCliTarget): boolean
  showCli?(target: VibeCliTarget, agentId: string): Promise<PaneSwitch>
  canTypeCli?(target: VibeCliTarget): boolean
  pinsCli?(target: VibeCliTarget): boolean
  typeCli?(target: VibeCliTarget, text: string, atPrompt: () => boolean, sessionId?: string): Promise<TypeResult>
  paneFromHints?(hints: Readonly<Record<string, string>>, pid: number, app: string, ptyOwner?: string): Pane | undefined
  isFocused?(agentId: string): boolean
  now(): number
  monotonic(): number
  log(line: string): void
}

interface WaitState {
  summary: string
  prompts: number
}

interface Row {
  sessionId: string
  desktop: boolean
  cloud?: boolean
  desktopPaneId?: string
  desktopVoice?: boolean
  serverPid?: number
  cliTarget?: VibeCliTarget
  rawState: 'working' | 'idle' | 'error'
  cloudWaitingOn?: string
  agent: HostAgent & { sessionId: string }
}

interface Pass {
  under: boolean
  tooSoon: boolean
  cancel: () => void
}

export function isVibeAppServerExecutable(executable: string): boolean {
  const name = basename(executable).replace(/\.exe$/i, '')
  return name === 'vibe-app-server' || name === 'vibe-app-serve'
}

export function isVibeDesktopExecutable(executable: string): boolean {
  return executable.includes('/Vibe.app/') || executable.endsWith('/Vibe.app/Contents/MacOS/Vibe')
}

export function isVibeCliExecutable(executable: string): boolean {
  if (isVibeDesktopExecutable(executable)) return false
  const name = basename(executable).replace(/\.exe$/i, '')
  return name === 'vibe'
}

function mapStatus(status: VibeUnifiedSummary['status']): 'working' | 'idle' | 'error' {
  if (status === 'running') return 'working'
  if (status === 'failed') return 'error'
  return 'idle'
}

function shape(rows: readonly Row[]): string {
  return JSON.stringify(rows.map(({ agent, desktop, cloud, desktopPaneId, desktopVoice, cliTarget, cloudWaitingOn }) => [
    agent.id, agent.name, agent.cwd, agent.host, agent.app, agent.nest, agent.state, agent.resting,
    agent.unseenDone, agent.lastAnswer, desktop, cloud, desktopPaneId, desktopVoice, cliTarget?.pane?.adapter,
    cliTarget?.pane?.id, cliTarget?.tab?.tty, cloudWaitingOn,
  ]))
}

export class VibeSource implements HostSource {
  readonly id = 'vibe'
  private readonly listeners = new Set<() => void>()
  private rows = new Map<string, Row>()
  private readonly waits = new Map<string, WaitState>()
  private readonly promptCounts = new Map<string, number>()
  private readonly hintsBySession = new Map<string, Record<string, string>>()
  private readonly sessionWatches = new Map<string, () => void>()
  private rootWatches: Array<() => void> = []
  private running = false
  private stops = 0
  private again = false
  private pass: Pass | undefined
  private failed = false
  private cloudFailed = false
  private said: number | undefined
  private firstPass: (() => void) | undefined

  constructor(private readonly deps: VibeSourceDeps) {}

  start(): Promise<void> {
    if (this.running) return Promise.resolve()
    this.running = true
    this.failed = false
    this.cloudFailed = false
    const first = new Promise<void>((resolve) => { this.firstPass = resolve })
    const chains = vibeWatchRoots(this.deps.vibeHome, this.deps.home, this.deps.platform)
    this.rootWatches = [
      this.deps.watch(chains.active.watch, () => this.schedule()),
      this.deps.watch(chains.unified.watch, () => this.schedule()),
    ]
    if (this.deps.cloud) {
      this.rootWatches.push(this.deps.watch(this.deps.cloud.watch, (file) => {
        if (file === undefined || VIBE_CLOUD_WATCHED.has(file)) this.schedule()
      }))
    }
    this.schedule()
    return first
  }

  stop(): void {
    if (!this.running) return
    this.running = false
    this.stops++
    this.firstPassEnded()
    for (const unwatch of this.rootWatches) unwatch()
    this.rootWatches = []
    this.syncSessionWatches(new Set())
    this.again = false
    if (this.pass) {
      this.pass.cancel()
      this.pass.tooSoon = false
      this.next()
    }
    this.waits.clear()
    this.hintsBySession.clear()
    this.said = undefined
    if (this.rows.size > 0) {
      this.rows.clear()
      this.emit()
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  list(): HostAgent[] {
    return [...this.rows.values()].map(({ agent }) => ({ ...agent }))
  }

  paneOf(agentId: string, adapter: string): string | undefined {
    const pane = this.rows.get(agentId)?.cliTarget?.pane
    return pane?.adapter === adapter ? pane.id : undefined
  }

  cliPids(): number[] {
    const pids: number[] = []
    for (const row of this.rows.values()) {
      if (!row.desktop && row.cliTarget) pids.push(row.cliTarget.pid)
    }
    return pids
  }

  capabilities(agent: HostAgent): Caps {
    const row = this.rows.get(agent.id)
    if (!row) return { status: true, voice: false, focus: false, answer: false }
    const focus = (row.desktop && row.desktopPaneId !== undefined)
      || (row.cliTarget !== undefined && this.deps.focusCli !== undefined)
    const voice = row.desktop
      ? Boolean(row.desktopVoice && !row.cloud && row.serverPid !== undefined && this.deps.appServer)
      : row.cliTarget !== undefined && (this.deps.canTypeCli?.(row.cliTarget) ?? false)
    return { status: true, voice, focus, answer: false }
  }

  takesCard(agent: HostAgent): boolean {
    const row = this.rows.get(agent.id)
    if (!row) return false
    if (row.desktop) return Boolean(row.desktopVoice && !row.cloud && row.serverPid !== undefined && this.deps.appServer)
    if (!row.cliTarget) return false
    return this.deps.pinsCli?.(row.cliTarget) ?? false
  }

  voiceRefusal(agent: HostAgent): string | undefined {
    const row = this.rows.get(agent.id)
    if (!row) return undefined
    if (row.cloud) return VIBE_CLOUD_VOICE_REFUSAL
    if (row.desktop && !row.desktopVoice) return VIBE_DESKTOP_VOICE_REFUSAL
    return undefined
  }

  async send(agent: HostAgent, text: string, what: SendKind = 'plain'): Promise<SendResult> {
    if (text.length > MAX_TEXT) return { ok: false, reason: 'Too long. Say it shorter.' }
    const row = this.rows.get(agent.id)
    const name = row?.agent.name ?? agent.name
    if (!row) return { ok: false, reason: `${name} did not answer.` }
    if (row.desktop) {
      if (row.cloud) return { ok: false, reason: VIBE_CLOUD_VOICE_REFUSAL }
      if (!row.desktopVoice || row.serverPid === undefined || !this.deps.appServer) {
        return { ok: false, reason: VIBE_DESKTOP_VOICE_REFUSAL }
      }
      if (row.agent.state === 'needs-you') {
        return { ok: false, reason: `${name} is waiting for your answer in ${agentPlaceName(row.agent)}.` }
      }
      if (row.agent.state === 'working') {
        return { ok: false, reason: `${name} is busy. Say it when it is done.`, busy: true }
      }
      const outcome = await this.deps.appServer.prompt(row.serverPid, row.sessionId, text)
      if (outcome === 'sent') return { ok: true }
      if (outcome === 'busy') return { ok: false, reason: `${name} is busy. Say it when it is done.`, busy: true }
      if (outcome === 'waiting') {
        return { ok: false, reason: `${name} is waiting for your answer in ${agentPlaceName(row.agent)}.` }
      }
      return { ok: false, reason: `${name} did not answer.` }
    }
    const target = row.cliTarget
    if (!target || !this.deps.typeCli || !(this.deps.canTypeCli?.(target) ?? false)) {
      return { ok: false, reason: `${name} did not answer.` }
    }
    if (row.agent.state === 'needs-you') {
      return { ok: false, reason: `${name} is waiting for your answer in ${agentPlaceName(row.agent)}.` }
    }
    if (row.agent.state === 'working') {
      return { ok: false, reason: `${name} is busy. Say it when it is done.`, busy: true }
    }
    const atPrompt = (): boolean => {
      const current = this.rows.get(agent.id)
      return current !== undefined
        && !current.desktop
        && current.cliTarget?.pane?.adapter === target.pane?.adapter
        && current.cliTarget?.pane?.id === target.pane?.id
        && current.agent.state !== 'working'
        && current.agent.state !== 'needs-you'
    }
    const typed = await this.deps.typeCli(target, text, atPrompt, what === 'plain' ? undefined : row.sessionId)
    if (typed === true) return { ok: true }
    if (typed === 'busy') return { ok: false, reason: `${name} is busy. Say it when it is done.`, busy: true }
    if (typed === 'waiting') return { ok: false, reason: `${name} is waiting for your answer in ${agentPlaceName(row.agent)}.` }
    if (typed && typeof typed === 'object' && 'refused' in typed && isAdapterRefusal(typed.refused)) {
      return { ok: false, reason: typed.refused }
    }
    return { ok: false, reason: `${name} did not answer.` }
  }

  markSeen(agentId: string): void {
    const row = this.rows.get(agentId)
    if (!row?.agent.unseenDone) return
    row.agent.unseenDone = false
    if (row.agent.state === 'done') row.agent.state = 'idle'
    this.emit()
  }

  waitingOn(agentId: string): string | undefined {
    return this.waits.get(agentId)?.summary ?? this.rows.get(agentId)?.cloudWaitingOn
  }

  promptsAsked(agentId: string): number {
    return this.promptCounts.get(agentId) ?? 0
  }

  onHookEvent(event: VibeHookEvent): void {
    if (event.hints) {
      if (this.hintsBySession.size >= MAX_WAITS && !this.hintsBySession.has(event.sessionId)) {
        this.hintsBySession.delete(this.hintsBySession.keys().next().value!)
      }
      this.hintsBySession.set(event.sessionId, { ...this.hintsBySession.get(event.sessionId), ...event.hints })
    }
    if (event.event === 'session_start') {
      if (this.running) this.schedule()
      return
    }
    const agentId = observedAgentId('vibe', event.sessionId)
    const row = this.rows.get(agentId)
    const now = this.deps.now()
    if (event.event === 'approval_requested' || event.event === 'question_asked') {
      const count = (this.promptCounts.get(agentId) ?? 0) + 1
      this.promptCounts.set(agentId, count)
      const fallback = event.event === 'question_asked' ? 'A question' : (event.tool || 'Approval needed')
      const summary = event.summary?.trim() || fallback
      if (this.waits.size >= MAX_WAITS && !this.waits.has(agentId)) {
        this.waits.delete(this.waits.keys().next().value!)
      }
      this.waits.set(agentId, { summary, prompts: count })
      if (row) {
        row.agent.state = 'needs-you'
        row.agent.unseenDone = false
        row.agent.lastActivityAt = now
        this.emit()
      }
      if (this.running) this.schedule()
      return
    }
    this.waits.delete(agentId)
    if (row) {
      if (event.event === 'turn_failed') {
        row.rawState = 'error'
        row.agent.state = 'error'
        row.agent.unseenDone = false
        row.agent.lastActivityAt = now
        this.emit()
      } else {
        const wasBusy = row.rawState === 'working' || row.agent.state === 'working' || row.agent.state === 'needs-you'
        row.rawState = 'idle'
        const unseen = wasBusy && !this.deps.isFocused?.(agentId)
        row.agent.state = unseen ? 'done' : 'idle'
        row.agent.unseenDone = unseen
        row.agent.lastActivityAt = now
        this.emit()
      }
    }
    if (this.running) this.schedule()
  }

  async focus(agent: HostAgent): Promise<boolean> {
    const row = this.rows.get(agent.id)
    if (!row) return false
    if (row.desktop && row.desktopPaneId) return this.deps.focusDesktop(row.desktopPaneId, row.agent.id)
    if (row.cliTarget && this.deps.focusCli) return this.deps.focusCli(row.cliTarget, row.agent.id)
    return false
  }

  hasPane(agent: HostAgent): boolean {
    const row = this.rows.get(agent.id)
    if (!row) return false
    if (row.desktop && row.desktopPaneId) return this.deps.canShowDesktop(row.desktopPaneId)
    return row.cliTarget !== undefined && (this.deps.canShowCli?.(row.cliTarget) ?? false)
  }

  async showPane(agent: HostAgent): Promise<PaneSwitch> {
    const row = this.rows.get(agent.id)
    if (!row) return 'failed'
    if (row.desktop && row.desktopPaneId) return this.deps.showDesktop(row.desktopPaneId, row.agent.id)
    if (row.cliTarget && this.deps.showCli) return this.deps.showCli(row.cliTarget, row.agent.id)
    return 'failed'
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* guarded by caller */ }
    }
  }

  private schedule(): void {
    if (!this.running) return
    this.again = true
    if (!this.pass) void this.run()
  }

  private next(): void {
    const pass = this.pass
    if (!pass || pass.under || pass.tooSoon) return
    this.pass = undefined
    if (this.again) void this.run()
  }

  private firstPassEnded(): void {
    this.firstPass?.()
    this.firstPass = undefined
  }

  private syncSessionWatches(sessionDirs: ReadonlySet<string>): void {
    for (const [dir, unwatch] of this.sessionWatches) {
      if (sessionDirs.has(dir)) continue
      unwatch()
      this.sessionWatches.delete(dir)
    }
    for (const dir of sessionDirs) {
      if (!this.sessionWatches.has(dir)) {
        this.sessionWatches.set(dir, this.deps.watch([dir], () => this.schedule()))
      }
    }
  }

  private async run(): Promise<void> {
    const pass: Pass = { under: true, tooSoon: true, cancel: () => {} }
    this.pass = pass
    pass.cancel = this.deps.after(GAP_MS, () => {
      pass.tooSoon = false
      this.next()
    })
    this.again = false
    const stops = this.stops
    try {
      const built = await this.scan()
      if (this.stops !== stops) return
      this.apply(built)
      this.failed = false
    } catch (error) {
      if (!this.failed) this.deps.log(`[vibe] read · failed · ${errorKind(error)}`)
      this.failed = true
    } finally {
      pass.under = false
      if (this.stops === stops) this.firstPassEnded()
      this.next()
    }
  }

  private async scan(): Promise<{ rows: Row[]; watchDirs: Set<string> }> {
    const watchDirs = new Set<string>()
    const localRows: Row[] = []
    const localSessionIds = new Set<string>()

    const leases = await listActiveVibeLeases(this.deps.vibeHome, MAX_LOCKS)
    if (leases.length > 0) {
      const processRows = await this.deps.processes()
      const table = new Map(processRows.map((p) => [p.pid, p]))
      const alive = this.deps.alive ?? (() => true)

      const liveLeases = leases.filter((lease) => {
        const proc = table.get(lease.processId)
        return proc !== undefined && isVibeAppServerExecutable(proc.executable) && alive(lease.processId)
      })

      if (liveLeases.length > 0) {
        const unifiedRoot = join(vibeSessionRoot(this.deps.vibeHome), 'unified')
        const enriched = await Promise.all(liveLeases.map(async (lease) => {
          const sessionDir = join(unifiedRoot, lease.sessionId)
          const summary = await readVibeUnifiedSession(sessionDir, lease.sessionId)
          return { lease, sessionDir, summary }
        }))

        const nonSubagent = enriched.filter(({ summary }) => {
          if (!summary) return true
          if (isVibeSubagentSummary(summary)) return false
          if (summary.archivedAt !== null) return false
          return true
        })

        const cliPids: number[] = []
        const classified = nonSubagent.map((item) => {
          const chain = parentChain(item.lease.processId, table)
          const desktop = item.summary?.entrypoint === 'desktop'
            || chain.some((p) => isVibeDesktopExecutable(p.executable))
          const cliProc = desktop ? undefined : chain.slice(1).find((p) => isVibeCliExecutable(p.executable))
          const cliPid = cliProc?.pid ?? item.lease.processId
          if (!desktop) cliPids.push(cliPid)
          return { ...item, desktop, cliPid }
        })

        const uniqueCliPids = [...new Set(cliPids)]
        const [learnedApps, madeByMap] = uniqueCliPids.length > 0
          ? await Promise.all([
              this.deps.apps ? this.deps.apps(uniqueCliPids, processRows).catch(() => new Map<number, string>()) : Promise.resolve(new Map<number, string>()),
              this.deps.madeBy ? this.deps.madeBy(uniqueCliPids, processRows).catch(() => new Map<number, Omit<Nested, 'pid' | 'rows'>>()) : Promise.resolve(new Map<number, Omit<Nested, 'pid' | 'rows'>>()),
            ])
          : [new Map<number, string>(), new Map<number, Omit<Nested, 'pid' | 'rows'>>()]

        const needsRex = uniqueCliPids.some((pid) => learnedApps.get(pid) === 'rex')
        const rexPanes = needsRex && this.deps.rexPanes
          ? await this.deps.rexPanes().catch(() => null)
          : null

        for (const item of classified) {
          watchDirs.add(item.sessionDir)
          localSessionIds.add(item.lease.sessionId)
          const agentId = observedAgentId('vibe', item.lease.sessionId)
          const prev = this.rows.get(agentId)
          const rawState = mapStatus(item.summary?.status)
          const cwd = item.summary?.cwd
          const name = observedTitle(item.summary?.title) ?? (cwd && basename(cwd)) ?? 'vibe'
          const preview = item.summary?.preview ? cutAnswer(item.summary.preview) : undefined
          const lastActivityAt = item.summary?.updatedAt
            ?? (item.lease.acquiredAt ? Date.parse(item.lease.acquiredAt) : undefined)
            ?? this.deps.now()

          if (prev && prev.rawState === 'working' && rawState !== 'working') {
            this.waits.delete(agentId)
          }

          const wait = this.waits.get(agentId)
          let state: HostAgentState
          let unseenDone: boolean
          if (wait) {
            state = 'needs-you'
            unseenDone = false
          } else if (rawState === 'working') {
            state = 'working'
            unseenDone = false
          } else if (rawState === 'error') {
            state = 'error'
            unseenDone = false
          } else if (prev && (prev.rawState === 'working' || prev.agent.state === 'working' || prev.agent.state === 'needs-you')) {
            unseenDone = !this.deps.isFocused?.(agentId)
            state = unseenDone ? 'done' : 'idle'
          } else {
            unseenDone = prev?.agent.unseenDone ?? false
            state = unseenDone ? 'done' : 'idle'
          }

          if (item.desktop) {
            const desktopVoice = this.deps.appServer?.hasPeer(item.lease.processId) ?? false
            localRows.push({
              sessionId: item.lease.sessionId,
              desktop: true,
              desktopPaneId: item.lease.sessionId,
              desktopVoice,
              serverPid: item.lease.processId,
              rawState,
              agent: {
                id: agentId,
                engine: 'vibe',
                sessionId: item.lease.sessionId,
                paneKeys: [vibePaneKey(item.lease.sessionId)],
                callerPid: item.lease.processId,
                ...(cwd !== undefined && { cwd }),
                name,
                host: 'vibe',
                app: 'vibe',
                state,
                lastActivityAt: Number.isFinite(lastActivityAt) ? lastActivityAt : this.deps.now(),
                ...(preview !== undefined && { lastAnswer: preview }),
                unseenDone,
              },
            })
            continue
          }

          const cliTarget = await this.resolveCliTarget(
            item.lease.sessionId,
            item.cliPid,
            processRows,
            learnedApps,
            madeByMap,
            rexPanes,
          )
          localRows.push({
            sessionId: item.lease.sessionId,
            desktop: false,
            cliTarget,
            rawState,
            agent: {
              id: agentId,
              engine: 'vibe',
              sessionId: item.lease.sessionId,
              callerPid: item.cliPid,
              ...(cwd !== undefined && { cwd }),
              name,
              host: cliTarget.host,
              app: cliTarget.app,
              ...(cliTarget.nest !== undefined && { nest: cliTarget.nest }),
              state,
              lastActivityAt: Number.isFinite(lastActivityAt) ? lastActivityAt : this.deps.now(),
              ...(preview !== undefined && { lastAnswer: preview }),
              unseenDone,
            },
          })
        }
      }
    }

    const cloudRows = this.scanCloud(localSessionIds)
    localRows.sort((a, b) => b.agent.lastActivityAt - a.agent.lastActivityAt || a.sessionId.localeCompare(b.sessionId))
    const activeCloud = cloudRows.filter((r) => !r.agent.resting)
    const restingCloud = cloudRows.filter((r) => r.agent.resting)
    const combined = [...localRows, ...activeCloud, ...restingCloud]
    return { rows: combined.slice(0, MAX_LISTED), watchDirs }
  }

  private scanCloud(localSessionIds: ReadonlySet<string>): Row[] {
    if (!this.deps.cloud || !this.deps.cloud.store.there()) return []
    const read = this.deps.cloud.store.read()
    if (!read.ok) {
      if (!this.cloudFailed) this.deps.log(`[vibe] cloud · failed · ${read.kind}`)
      this.cloudFailed = true
      return []
    }
    this.cloudFailed = false
    const rows: Row[] = []
    for (const session of read.sessions) {
      if (localSessionIds.has(session.id)) continue
      const paneId = cloudPaneIdOf(session)
      const agentId = observedAgentId('vibe', session.id)
      const prev = this.rows.get(agentId)
      const rawState: 'working' | 'idle' | 'error' =
        session.status === 'working' ? 'working' : session.status === 'error' ? 'error' : 'idle'

      let state: HostAgentState
      let unseenDone: boolean
      if (session.status === 'needs-you') {
        state = 'needs-you'
        unseenDone = false
      } else if (rawState === 'working') {
        state = 'working'
        unseenDone = false
      } else if (rawState === 'error') {
        state = 'error'
        unseenDone = false
      } else if (prev && (prev.rawState === 'working' || prev.agent.state === 'working' || prev.agent.state === 'needs-you')) {
        unseenDone = !this.deps.isFocused?.(agentId)
        state = unseenDone ? 'done' : 'idle'
      } else {
        unseenDone = prev?.agent.unseenDone ?? false
        state = unseenDone ? 'done' : 'idle'
      }

      const resting = state === 'idle'
      rows.push({
        sessionId: session.id,
        desktop: true,
        cloud: true,
        ...(paneId !== undefined && { desktopPaneId: paneId }),
        rawState,
        ...(session.waitingOn !== undefined && { cloudWaitingOn: session.waitingOn }),
        agent: {
          id: agentId,
          engine: 'vibe',
          sessionId: session.id,
          ...(paneId !== undefined && { paneKeys: [vibePaneKey(paneId)] }),
          name: session.title,
          host: 'vibe',
          app: 'vibe',
          ...(resting && { resting: true as const }),
          state,
          lastActivityAt: session.updatedAt > 0 ? session.updatedAt : this.deps.now(),
          unseenDone,
        },
      })
    }
    return rows
  }

  private async resolveCliTarget(
    sessionId: string,
    pid: number,
    processRows: readonly ProcessName[],
    learnedApps: ReadonlyMap<number, string>,
    madeByMap: ReadonlyMap<number, Omit<Nested, 'pid' | 'rows'>>,
    rexPanes: readonly RexPane[] | null,
  ): Promise<VibeCliTarget> {
    const made = madeByMap.get(pid)
    if (made && this.deps.nested) {
      const lookup = this.deps.nested({ ...made, pid, rows: processRows })
      const placed = lookup ? await lookup.catch(() => undefined) : undefined
      if (placed) {
        const nest: Nest | undefined = made.host === 'tmux' || made.host === 'herdr' ? made.host : undefined
        const app = placed.app ?? (nest ?? UNKNOWN_APP)
        const host = nest ?? app
        const tab = placed.tty && isTabApp(app) ? { app, tty: placed.tty } : undefined
        return { pid, app, host, ...(nest && { nest }), ...(placed.pane && { pane: placed.pane }), ...(tab && { tab }) }
      }
      if (made.host === 'tmux' || made.host === 'herdr') {
        return { pid, app: made.host, host: made.host, nest: made.host }
      }
    }

    const learnedApp = learnedApps.get(pid) ?? UNKNOWN_APP
    const hints = this.hintsBySession.get(sessionId)
    if (hints && this.deps.paneFromHints) {
      const ptyOwner = this.deps.ptyOwner
        ? await this.deps.ptyOwner(pid, processRows).catch(() => undefined)
        : undefined
      const hintedPane = this.deps.paneFromHints(hints, pid, learnedApp, ptyOwner)
      if (hintedPane && !hintedPane.held) {
        const host = hintedPane.adapter === 'herdr-app' ? 'herdr' : hintedPane.adapter
        const app = learnedApp !== UNKNOWN_APP ? learnedApp : host
        return { pid, app, host, pane: hintedPane }
      }
    }

    if (rexPanes && rexPanes.length > 0) {
      const running = rexBlocksRunning(rexPanes, pid)
      if (running.length === 1) {
        const [{ session, block }] = running
        return {
          pid,
          app: 'rex',
          host: 'rex',
          pane: { adapter: 'rex', id: rexPaneIds(session, block, pid)[0] },
        }
      }
    }

    const hc = this.deps.herdrTerminal?.(pid)
    if (hc) {
      return { pid, app: 'herdr', host: 'herdr', pane: { adapter: 'herdr-app', id: hc } }
    }

    if ((learnedApp === 'vscode' || learnedApp === 'cursor') && this.deps.vscodeTerminal?.(pid)) {
      return { pid, app: learnedApp, host: learnedApp, pane: { adapter: learnedApp, id: `term:${pid}` } }
    }

    let tab: Tab | undefined
    let pane: Pane | undefined
    if (isTabApp(learnedApp) && this.deps.tty) {
      const found = await this.deps.tty(pid).catch(() => undefined)
      if (found) {
        tab = { app: learnedApp, tty: found.tty }
        if (learnedApp === 'ghostty' && found.start) {
          pane = { adapter: 'tabs', id: `ghostty:${found.tty}`, proof: { pid, start: found.start } }
        }
      }
    }
    return { pid, app: learnedApp, host: learnedApp, ...(pane && { pane }), ...(tab && { tab }) }
  }

  private apply({ rows, watchDirs }: { rows: Row[]; watchDirs: Set<string> }): void {
    this.syncSessionWatches(watchDirs)
    const before = shape([...this.rows.values()])
    const nextIds = new Set(rows.map((r) => r.agent.id))
    const nextSessionIds = new Set(rows.map((r) => r.sessionId))
    for (const id of [...this.waits.keys()]) {
      if (!nextIds.has(id) && this.rows.has(id)) this.waits.delete(id)
    }
    for (const sid of [...this.hintsBySession.keys()]) {
      if (!nextSessionIds.has(sid) && this.rows.has(observedAgentId('vibe', sid))) {
        this.hintsBySession.delete(sid)
      }
    }
    this.rows = new Map(rows.map((r) => [r.agent.id, r]))
    if (this.rows.size !== this.said) {
      this.said = this.rows.size
      this.deps.log(`[vibe] listed · ${this.said} sessions`)
    }
    if (shape(rows) !== before) this.emit()
  }
}
