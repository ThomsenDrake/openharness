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
import { UNKNOWN_APP } from './hostDetect.js'
import { cutAnswer, observedAgentId } from './observed.js'
import { observedTitle } from './observedTitle.js'
import type { Nested, NestedLookup } from './outer.js'
import { parentChain, type ProcessName } from './scannedApp.js'
import { isTabApp, type Tab, type TabTty } from './tabs.js'
import type { Caps, HostAgent, HostAgentState, HostSource, Nest, PaneSwitch } from './types.js'
import { vibePaneKey } from './vibeApp.js'

const GAP_MS = 250
const MAX_LOCKS = 64
const MAX_LISTED = 16
const MAX_WAITS = 64

export type VibeHookEventKind = 'approval_requested' | 'question_asked' | 'turn_completed' | 'turn_failed'

export interface VibeHookEvent {
  sessionId: string
  event: VibeHookEventKind
  tool?: string
  summary?: string
  cwd?: string
}

const VIBE_HOOK_EVENTS: ReadonlySet<unknown> = new Set<VibeHookEventKind>([
  'approval_requested', 'question_asked', 'turn_completed', 'turn_failed',
])
const VIBE_HOOK_CONTROL = /[\u0000-\u001f\u007f]/
const VIBE_HOOK_SESSION = /^[A-Za-z0-9._-]{1,128}$/

export function parseVibeHookEvent(message: Record<string, unknown>): VibeHookEvent | null {
  const { sessionId, event, tool, summary, cwd } = message
  if (typeof sessionId !== 'string' || !VIBE_HOOK_SESSION.test(sessionId)) return null
  if (!VIBE_HOOK_EVENTS.has(event)) return null
  if (tool !== undefined && (typeof tool !== 'string' || tool.length > 64 || VIBE_HOOK_CONTROL.test(tool))) return null
  if (summary !== undefined && (typeof summary !== 'string' || Buffer.byteLength(summary) > 200 || VIBE_HOOK_CONTROL.test(summary))) return null
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length > 1024 || VIBE_HOOK_CONTROL.test(cwd))) return null
  return {
    sessionId,
    event: event as VibeHookEventKind,
    ...(tool !== undefined && { tool }),
    ...(summary !== undefined && { summary }),
    ...(cwd !== undefined && { cwd }),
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
  nested?: NestedLookup
  tty?(pid: number): Promise<TabTty | undefined>
  herdrTerminal?(pid: number): string | undefined
  vscodeTerminal?(pid: number): { editor: 'vscode' | 'cursor'; id: string } | undefined
  focusDesktop(sessionId: string, agentId: string): Promise<boolean>
  canShowDesktop(sessionId: string): boolean
  showDesktop(sessionId: string, agentId: string): Promise<PaneSwitch>
  focusCli?(target: VibeCliTarget, agentId: string): Promise<boolean>
  canShowCli?(target: VibeCliTarget): boolean
  showCli?(target: VibeCliTarget, agentId: string): Promise<PaneSwitch>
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
  cliTarget?: VibeCliTarget
  rawState: 'working' | 'idle' | 'error'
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
  return JSON.stringify(rows.map(({ agent, desktop }) => [
    agent.id, agent.name, agent.cwd, agent.host, agent.app, agent.nest, agent.state, agent.unseenDone, agent.lastAnswer, desktop,
  ]))
}

export class VibeSource implements HostSource {
  readonly id = 'vibe'
  private readonly listeners = new Set<() => void>()
  private rows = new Map<string, Row>()
  private readonly waits = new Map<string, WaitState>()
  private readonly promptCounts = new Map<string, number>()
  private readonly sessionWatches = new Map<string, () => void>()
  private rootWatches: Array<() => void> = []
  private running = false
  private stops = 0
  private again = false
  private pass: Pass | undefined
  private failed = false
  private said: number | undefined
  private firstPass: (() => void) | undefined

  constructor(private readonly deps: VibeSourceDeps) {}

  start(): Promise<void> {
    if (this.running) return Promise.resolve()
    this.running = true
    this.failed = false
    const first = new Promise<void>((resolve) => { this.firstPass = resolve })
    const chains = vibeWatchRoots(this.deps.vibeHome, this.deps.home, this.deps.platform)
    this.rootWatches = [
      this.deps.watch(chains.active.watch, () => this.schedule()),
      this.deps.watch(chains.unified.watch, () => this.schedule()),
    ]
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

  capabilities(agent: HostAgent): Caps {
    const row = this.rows.get(agent.id)
    if (!row) return { status: true, voice: false, focus: false, answer: false }
    const focus = row.desktop || (row.cliTarget !== undefined && this.deps.focusCli !== undefined)
    return { status: true, voice: false, focus, answer: false }
  }

  markSeen(agentId: string): void {
    const row = this.rows.get(agentId)
    if (!row?.agent.unseenDone) return
    row.agent.unseenDone = false
    this.emit()
  }

  waitingOn(agentId: string): string | undefined {
    return this.waits.get(agentId)?.summary
  }

  promptsAsked(agentId: string): number {
    return this.promptCounts.get(agentId) ?? 0
  }

  onHookEvent(event: VibeHookEvent): void {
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
    if (row.desktop) return this.deps.focusDesktop(row.sessionId, row.agent.id)
    if (row.cliTarget && this.deps.focusCli) return this.deps.focusCli(row.cliTarget, row.agent.id)
    return false
  }

  hasPane(agent: HostAgent): boolean {
    const row = this.rows.get(agent.id)
    if (!row) return false
    if (row.desktop) return this.deps.canShowDesktop(row.sessionId)
    return row.cliTarget !== undefined && (this.deps.canShowCli?.(row.cliTarget) ?? false)
  }

  async showPane(agent: HostAgent): Promise<PaneSwitch> {
    const row = this.rows.get(agent.id)
    if (!row) return 'failed'
    if (row.desktop) return this.deps.showDesktop(row.sessionId, row.agent.id)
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
    const leases = await listActiveVibeLeases(this.deps.vibeHome, MAX_LOCKS)
    if (leases.length === 0) return { rows: [], watchDirs: new Set() }

    const processRows = await this.deps.processes()
    const table = new Map(processRows.map((p) => [p.pid, p]))
    const alive = this.deps.alive ?? (() => true)

    const liveLeases = leases.filter((lease) => {
      const proc = table.get(lease.processId)
      return proc !== undefined && isVibeAppServerExecutable(proc.executable) && alive(lease.processId)
    })
    if (liveLeases.length === 0) return { rows: [], watchDirs: new Set() }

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

    const watchDirs = new Set<string>()
    const rows: Row[] = []

    for (const item of classified) {
      watchDirs.add(item.sessionDir)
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
        rows.push({
          sessionId: item.lease.sessionId,
          desktop: true,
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

      const cliTarget = await this.resolveCliTarget(item.cliPid, processRows, learnedApps, madeByMap)
      rows.push({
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

    rows.sort((a, b) => b.agent.lastActivityAt - a.agent.lastActivityAt || a.sessionId.localeCompare(b.sessionId))
    return { rows: rows.slice(0, MAX_LISTED), watchDirs }
  }

  private async resolveCliTarget(
    pid: number,
    processRows: readonly ProcessName[],
    learnedApps: ReadonlyMap<number, string>,
    madeByMap: ReadonlyMap<number, Omit<Nested, 'pid' | 'rows'>>,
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

    const hc = this.deps.herdrTerminal?.(pid)
    if (hc) {
      return { pid, app: 'herdr', host: 'herdr', pane: { adapter: 'herdr-app', id: hc } }
    }

    const vs = this.deps.vscodeTerminal?.(pid)
    if (vs) {
      return { pid, app: vs.editor, host: vs.editor, pane: { adapter: vs.editor, id: vs.id } }
    }

    const app = learnedApps.get(pid) ?? UNKNOWN_APP
    let tab: Tab | undefined
    if (isTabApp(app) && this.deps.tty) {
      const found = await this.deps.tty(pid).catch(() => undefined)
      if (found) tab = { app, tty: found.tty }
    }
    return { pid, app, host: app, ...(tab && { tab }) }
  }

  private apply({ rows, watchDirs }: { rows: Row[]; watchDirs: Set<string> }): void {
    this.syncSessionWatches(watchDirs)
    const before = shape([...this.rows.values()])
    const nextIds = new Set(rows.map((r) => r.agent.id))
    for (const id of [...this.waits.keys()]) {
      if (!nextIds.has(id) && this.rows.has(id)) this.waits.delete(id)
    }
    this.rows = new Map(rows.map((r) => [r.agent.id, r]))
    if (this.rows.size !== this.said) {
      this.said = this.rows.size
      this.deps.log(`[vibe] listed · ${this.said} sessions`)
    }
    if (shape(rows) !== before) this.emit()
  }
}
