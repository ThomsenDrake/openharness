import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { observedAgentId } from './observed.js'
import type { ProcessName } from './scannedApp.js'
import { parseVibeHookEvent, VibeSource, type VibeCliTarget, type VibeSourceDeps } from './vibeSource.js'

const temps: string[] = []
function tempVibeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-source-spec-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

interface SessionFixture {
  id: string
  pid: number
  status?: 'running' | 'idle' | 'failed'
  kind?: 'root' | 'fork' | 'subagent'
  parentSessionId?: string | null
  title?: string
  cwd?: string
  model?: string
  effort?: string
  desktop?: boolean
  archivedAt?: string | null
  lockName?: string
  noSummary?: boolean
}

function writeFixture(vibeHome: string, fixture: SessionFixture): void {
  const activeDir = join(vibeHome, 'logs', 'session', 'active')
  const unifiedDir = join(vibeHome, 'logs', 'session', 'unified', fixture.id)
  mkdirSync(activeDir, { recursive: true })
  mkdirSync(unifiedDir, { recursive: true })
  writeFileSync(join(activeDir, fixture.lockName ?? `${fixture.id}.lock.json`), JSON.stringify({
    acquired_at: '2026-12-15T12:00:00Z',
    lease_version: 1,
    process_id: fixture.pid,
    session_id: fixture.id,
  }))
  if (!fixture.noSummary) {
    writeFileSync(join(unifiedDir, 'listing-summary.json'), JSON.stringify({
      summary_version: 1,
      entry: {
        session_id: fixture.id,
        session: {
          id: fixture.id,
          rootSessionId: fixture.id,
          parentSessionId: fixture.parentSessionId ?? null,
          title: fixture.title ?? 'Session title',
          titleSource: 'auto',
          preview: 'Working on changes',
          status: { type: fixture.status ?? 'running' },
          createdAt: 1700000000000,
          updatedAt: 1700000001000,
        },
        metadata: {
          cwd: fixture.cwd ?? '/Users/dev/project',
          active_model: fixture.model ?? 'mistral-large-4-0',
          agent_name: 'default',
          approval_policy: 'accept-edits',
          reasoning_effort: fixture.effort ?? 'high',
          parent_session_id: fixture.parentSessionId ?? null,
        },
        identity: {
          kind: fixture.kind ?? 'root',
          session_id: fixture.id,
          root_session_id: fixture.id,
          parent_session_id: fixture.parentSessionId ?? null,
          depth: fixture.kind === 'subagent' ? 1 : 0,
        },
      },
    }))
  }
  if (fixture.desktop) {
    writeFileSync(join(unifiedDir, 'owner.json'), JSON.stringify({ entrypoint: 'desktop', account: { id: 'acc-1' } }))
  }
  if (fixture.archivedAt !== undefined) {
    writeFileSync(join(unifiedDir, 'meta.json'), JSON.stringify({
      session_id: fixture.id,
      parent_session_id: fixture.parentSessionId ?? null,
      origin_directory: fixture.cwd ?? '/Users/dev/project',
      archived_at: fixture.archivedAt,
    }))
  }
}

function makeDeps(vibeHome: string, over: Partial<VibeSourceDeps> = {}) {
  const watchers: Array<{ folders: readonly string[]; changed: (file?: string) => void; stopped: boolean }> = []
  const timers: Array<{ run: () => void; cancelled: boolean }> = []
  const logs: string[] = []
  let nowMs = 1_700_000_000_000
  let monoMs = 1_000
  const deps: VibeSourceDeps = {
    vibeHome,
    home: '/Users/dev',
    platform: 'darwin',
    watch: (folders, changed) => {
      const entry = { folders, changed, stopped: false }
      watchers.push(entry)
      return () => { entry.stopped = true }
    },
    after: (_ms, run) => {
      const entry = { run, cancelled: false }
      timers.push(entry)
      return () => { entry.cancelled = true }
    },
    processes: async () => [],
    focusDesktop: vi.fn(async () => true),
    canShowDesktop: vi.fn(() => true),
    showDesktop: vi.fn(async () => 'ok' as const),
    focusCli: vi.fn(async () => true),
    canShowCli: vi.fn(() => true),
    showCli: vi.fn(async () => 'ok' as const),
    now: () => nowMs,
    monotonic: () => monoMs,
    log: (line) => logs.push(line),
    ...over,
  }
  const flushTimers = () => {
    for (const timer of [...timers]) {
      if (!timer.cancelled) {
        timer.cancelled = true
        timer.run()
      }
    }
  }
  return {
    deps,
    watchers,
    logs,
    flushTimers,
    advanceNow: (ms: number) => { nowMs += ms; monoMs += ms },
  }
}

describe('parseVibeHookEvent', () => {
  it('accepts valid hook payloads and rejects invalid or control-character fields', () => {
    expect(parseVibeHookEvent({
      sessionId: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa',
      event: 'approval_requested',
      tool: 'file_system.bash',
      summary: 'Run npm test',
      cwd: '/Users/dev/project',
    })).toEqual({
      sessionId: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa',
      event: 'approval_requested',
      tool: 'file_system.bash',
      summary: 'Run npm test',
      cwd: '/Users/dev/project',
    })
    expect(parseVibeHookEvent({ sessionId: '', event: 'turn_completed' })).toBeNull()
    expect(parseVibeHookEvent({ sessionId: '../bad', event: 'turn_completed' })).toBeNull()
    expect(parseVibeHookEvent({ sessionId: 'ok-1', event: 'unknown' })).toBeNull()
    expect(parseVibeHookEvent({ sessionId: 'ok-1', event: 'approval_requested', tool: 'bad\nname' })).toBeNull()
    expect(parseVibeHookEvent({ sessionId: 'ok-1', event: 'question_asked', summary: 'x'.repeat(201) })).toBeNull()
    expect(parseVibeHookEvent({ sessionId: 'ok-1', event: 'turn_failed', cwd: '/bad\x00path' })).toBeNull()
  })
})

describe('VibeSource', () => {
  it('handles missing $VIBE_HOME cleanly with zero sessions', async () => {
    const missing = join(tempVibeHome(), 'does-not-exist')
    const { deps, watchers } = makeDeps(missing)
    const source = new VibeSource(deps)
    await source.start()
    expect(source.list()).toEqual([])
    expect(watchers).toHaveLength(2)
    source.stop()
    expect(watchers.every((w) => w.stopped)).toBe(true)
  })

  it('discovers a live CLI session by walking vibe-app-server -> vibe -> terminal and focuses it', async () => {
    const vibeHome = tempVibeHome()
    const id = '11111111-1111-4111-8111-111111111111'
    writeFixture(vibeHome, { id, pid: 21243, status: 'running', title: 'Refactor auth', cwd: '/Users/dev/auth' })
    const rows: ProcessName[] = [
      { pid: 21243, ppid: 21242, executable: '/Users/dev/.local/bin/vibe-app-server' },
      { pid: 21242, ppid: 21200, executable: '/Users/dev/.local/bin/vibe' },
      { pid: 21200, ppid: 21000, executable: '/bin/zsh' },
      { pid: 21000, ppid: 1, executable: '/Applications/Ghostty.app/Contents/MacOS/ghostty' },
    ]
    const seenTargets: VibeCliTarget[] = []
    const { deps } = makeDeps(vibeHome, {
      processes: async () => rows,
      apps: async (pids) => new Map(pids.map((pid) => [pid, 'ghostty'])),
      tty: async (pid) => (pid === 21242 ? { tty: 'ttys003' } : undefined),
      focusCli: async (target) => { seenTargets.push(target); return true },
      showCli: async (target) => { seenTargets.push(target); return 'ok' },
    })
    const source = new VibeSource(deps)
    await source.start()

    const listed = source.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      id: observedAgentId('vibe', id),
      name: 'Refactor auth',
      engine: 'vibe',
      app: 'ghostty',
      host: 'ghostty',
      state: 'working',
      cwd: '/Users/dev/auth',
      sessionId: id,
    })
    expect(source.capabilities(listed[0])).toEqual({ status: true, voice: false, focus: true, answer: false })
    expect(source.hasPane(listed[0])).toBe(true)
    expect(await source.focus(listed[0])).toBe(true)
    expect(await source.showPane(listed[0])).toBe('ok')
    expect(seenTargets[0]).toMatchObject({ pid: 21242, app: 'ghostty', host: 'ghostty', tab: { app: 'ghostty', tty: 'ttys003' } })
    source.stop()
  })

  it('discovers multiple concurrent Vibe Desktop sessions on one shared vibe-app-server PID', async () => {
    const vibeHome = tempVibeHome()
    const idA = '22222222-2222-4222-8222-222222222221'
    const idB = '22222222-2222-4222-8222-222222222222'
    writeFixture(vibeHome, { id: idA, pid: 30001, status: 'running', title: 'Desktop A', desktop: true })
    writeFixture(vibeHome, { id: idB, pid: 30001, status: 'idle', title: 'Desktop B', desktop: false })
    const rows: ProcessName[] = [
      { pid: 30001, ppid: 30000, executable: '/Applications/Vibe.app/Contents/Resources/vibe-app-server' },
      { pid: 30000, ppid: 1, executable: '/Applications/Vibe.app/Contents/MacOS/Vibe' },
    ]
    const focusDesktop = vi.fn(async () => true)
    const showDesktop = vi.fn(async () => 'ok' as const)
    const { deps } = makeDeps(vibeHome, {
      processes: async () => rows,
      focusDesktop,
      showDesktop,
    })
    const source = new VibeSource(deps)
    await source.start()

    const listed = source.list()
    expect(listed).toHaveLength(2)
    expect(listed.every((a) => a.app === 'vibe' && a.host === 'vibe')).toBe(true)
    expect(listed.find((a) => a.sessionId === idA)?.state).toBe('working')
    expect(listed.find((a) => a.sessionId === idB)?.state).toBe('idle')

    await source.focus(listed.find((a) => a.sessionId === idA)!)
    await source.showPane(listed.find((a) => a.sessionId === idB)!)
    expect(focusDesktop).toHaveBeenCalledWith(idA, observedAgentId('vibe', idA))
    expect(showDesktop).toHaveBeenCalledWith(idB, observedAgentId('vibe', idB))
    source.stop()
  })

  it('filters out child-* locks, subagent identity, non-null parent_session_id, archived, and stale/non-vibe PIDs', async () => {
    const vibeHome = tempVibeHome()
    const rootId = '33333333-3333-4333-8333-333333333331'
    const childId = 'child-33333333-3333-4333-8333-333333333332'
    const subagentId = '33333333-3333-4333-8333-333333333333'
    const parentedId = '33333333-3333-4333-8333-333333333334'
    const archivedId = '33333333-3333-4333-8333-333333333335'
    const staleId = '33333333-3333-4333-8333-333333333336'
    const wrongExeId = '33333333-3333-4333-8333-333333333337'

    writeFixture(vibeHome, { id: rootId, pid: 40001, status: 'running', title: 'Root Session', desktop: true })
    writeFixture(vibeHome, { id: childId, pid: 40001, lockName: `${childId}.lock.json`, desktop: true })
    writeFixture(vibeHome, { id: subagentId, pid: 40001, kind: 'subagent', parentSessionId: rootId, desktop: true })
    writeFixture(vibeHome, { id: parentedId, pid: 40001, kind: 'root', parentSessionId: rootId, desktop: true })
    writeFixture(vibeHome, { id: archivedId, pid: 40001, archivedAt: '2026-12-15T12:05:00Z', desktop: true })
    writeFixture(vibeHome, { id: staleId, pid: 40999, desktop: true })
    writeFixture(vibeHome, { id: wrongExeId, pid: 40002, desktop: true })

    const rows: ProcessName[] = [
      { pid: 40001, ppid: 40000, executable: '/Applications/Vibe.app/Contents/Resources/vibe-app-server' },
      { pid: 40000, ppid: 1, executable: '/Applications/Vibe.app/Contents/MacOS/Vibe' },
      { pid: 40002, ppid: 1, executable: '/bin/sleep' },
    ]
    const { deps } = makeDeps(vibeHome, {
      processes: async () => rows,
      alive: (pid) => pid === 40001 || pid === 40002,
    })
    const source = new VibeSource(deps)
    await source.start()

    expect(source.list().map((a) => a.sessionId)).toEqual([rootId])
    source.stop()
  })

  it('tracks running -> idle -> failed transitions, unseenDone while unfocused, markSeen, and hook events', async () => {
    const vibeHome = tempVibeHome()
    const id = '44444444-4444-4444-8444-444444444444'
    const agentId = observedAgentId('vibe', id)
    writeFixture(vibeHome, { id, pid: 50001, status: 'running', title: 'Build feature', desktop: true })
    let focused = false
    const rows: ProcessName[] = [
      { pid: 50001, ppid: 50000, executable: '/Applications/Vibe.app/Contents/Resources/vibe-app-server' },
      { pid: 50000, ppid: 1, executable: '/Applications/Vibe.app/Contents/MacOS/Vibe' },
    ]
    const { deps, watchers, flushTimers } = makeDeps(vibeHome, {
      processes: async () => rows,
      isFocused: () => focused,
    })
    const source = new VibeSource(deps)
    const changes = vi.fn()
    source.onChange(changes)
    await source.start()
    expect(source.list()[0]).toMatchObject({ state: 'working', unseenDone: false })

    source.onHookEvent({ sessionId: id, event: 'approval_requested', tool: 'file_system.bash', summary: 'Run tests' })
    expect(source.list()[0].state).toBe('needs-you')
    expect(source.waitingOn(agentId)).toBe('Run tests')
    expect(source.promptsAsked(agentId)).toBe(1)

    source.onHookEvent({ sessionId: id, event: 'question_asked', summary: 'Deploy to staging?' })
    expect(source.list()[0].state).toBe('needs-you')
    expect(source.waitingOn(agentId)).toBe('Deploy to staging?')
    expect(source.promptsAsked(agentId)).toBe(2)

    source.onHookEvent({ sessionId: id, event: 'turn_completed' })
    expect(source.waitingOn(agentId)).toBeUndefined()
    expect(source.list()[0]).toMatchObject({ state: 'done', unseenDone: true })

    source.markSeen(agentId)
    expect(source.list()[0].unseenDone).toBe(false)

    writeFixture(vibeHome, { id, pid: 50001, status: 'running', title: 'Build feature', desktop: true })
    watchers[0].changed()
    flushTimers()
    await vi.waitFor(() => expect(source.list()[0].state).toBe('working'))

    focused = false
    writeFixture(vibeHome, { id, pid: 50001, status: 'idle', title: 'Build feature', desktop: true })
    watchers[0].changed()
    flushTimers()
    await vi.waitFor(() => expect(source.list()[0]).toMatchObject({ state: 'done', unseenDone: true }))

    source.onHookEvent({ sessionId: id, event: 'turn_failed', summary: 'Build failed' })
    expect(source.list()[0].state).toBe('error')

    writeFixture(vibeHome, { id, pid: 50001, status: 'failed', title: 'Build feature', desktop: true })
    watchers[0].changed()
    flushTimers()
    await vi.waitFor(() => expect(source.list()[0].state).toBe('error'))

    expect(changes).toHaveBeenCalled()
    source.stop()
  })

  it('rejects symlinked lock files and symlinked listing-summary.json', async () => {
    const vibeHome = tempVibeHome()
    const outside = tempVibeHome()
    const id = '55555555-5555-4555-8555-555555555555'
    const activeDir = join(vibeHome, 'logs', 'session', 'active')
    const unifiedDir = join(vibeHome, 'logs', 'session', 'unified', id)
    mkdirSync(activeDir, { recursive: true })
    mkdirSync(unifiedDir, { recursive: true })

    const fakeLock = join(outside, 'leak.json')
    writeFileSync(fakeLock, JSON.stringify({ lease_version: 1, process_id: 60001, session_id: id }))
    symlinkSync(fakeLock, join(activeDir, `${id}.lock.json`))

    const id2 = '55555555-5555-4555-8555-555555555556'
    const unifiedDir2 = join(vibeHome, 'logs', 'session', 'unified', id2)
    mkdirSync(unifiedDir2, { recursive: true })
    writeFileSync(join(activeDir, `${id2}.lock.json`), JSON.stringify({ lease_version: 1, process_id: 60001, session_id: id2 }))
    const fakeSummary = join(outside, 'summary.json')
    writeFileSync(fakeSummary, JSON.stringify({ summary_version: 1, entry: { session_id: id2, session: { title: 'LEAKED', status: { type: 'running' } } } }))
    symlinkSync(fakeSummary, join(unifiedDir2, 'listing-summary.json'))

    const rows: ProcessName[] = [
      { pid: 60001, ppid: 60000, executable: '/Applications/Vibe.app/Contents/Resources/vibe-app-server' },
      { pid: 60000, ppid: 1, executable: '/Applications/Vibe.app/Contents/MacOS/Vibe' },
    ]
    const { deps } = makeDeps(vibeHome, { processes: async () => rows })
    const source = new VibeSource(deps)
    await source.start()

    const listed = source.list()
    expect(listed.map((a) => a.sessionId)).toEqual([id2])
    expect(listed[0].name).not.toBe('LEAKED')
    source.stop()
  })
})
