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
    expect(parseVibeHookEvent({
      sessionId: 'ok-1',
      event: 'session_start',
      hints: { REX_SESSION: 'session:1', REX_BLOCK: 'block:2' },
    })).toEqual({
      sessionId: 'ok-1',
      event: 'session_start',
      hints: { REX_SESSION: 'session:1', REX_BLOCK: 'block:2' },
    })
    expect(parseVibeHookEvent({ sessionId: 'ok-1', event: 'session_start', hints: { SECRET_KEY: 'no' } })).toBeNull()
    expect(parseVibeHookEvent({ sessionId: 'ok-1', event: 'session_start', hints: { TERM_PROGRAM: 'bad\nval' } })).toBeNull()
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

  it('filters out child-* locks, subagent identity, non-fork parent_session_id, archived, and stale/non-vibe PIDs while keeping forked top-level sessions', async () => {
    const vibeHome = tempVibeHome()
    const rootId = '33333333-3333-4333-8333-333333333331'
    const forkId = '33333333-3333-4333-8333-333333333338'
    const childId = 'child-33333333-3333-4333-8333-333333333332'
    const subagentId = '33333333-3333-4333-8333-333333333333'
    const parentedId = '33333333-3333-4333-8333-333333333334'
    const archivedId = '33333333-3333-4333-8333-333333333335'
    const staleId = '33333333-3333-4333-8333-333333333336'
    const wrongExeId = '33333333-3333-4333-8333-333333333337'

    writeFixture(vibeHome, { id: rootId, pid: 40001, status: 'running', title: 'Root Session', desktop: true })
    writeFixture(vibeHome, { id: forkId, pid: 40001, kind: 'fork', parentSessionId: rootId, status: 'idle', title: 'Forked Session', desktop: true })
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

    expect(source.list().map((a) => a.sessionId)).toEqual([rootId, forkId])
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

  it('discovers cloud Vibe Desktop sessions from code-cloud-cache, keeps active ones live and idle ones resting, and opens via cloud deep links', async () => {
    const vibeHome = tempVibeHome()
    const focusDesktop = vi.fn(async () => true)
    const showDesktop = vi.fn(async () => 'ok' as const)
    const { deps, watchers, flushTimers } = makeDeps(vibeHome, {
      focusDesktop,
      showDesktop,
      cloud: {
        watch: ['/Users/dev/Library/Application Support/le-chat-desktop'],
        store: {
          there: () => true,
          read: () => ({
            ok: true,
            sessions: [
              {
                id: '01a27a0e-f724-753e-bcc9-f6c41c10b6ce',
                projectId: '01a27a0e-98e3-735a-9dd4-51f7954cb8f6',
                title: 'Cloud Active',
                status: 'working',
                updatedAt: 1700000010000,
              },
              {
                id: '01a27622-e0c2-75b5-82fb-d4605d21e635',
                projectId: '01a1da76-7261-719e-9356-c5f618af7283',
                title: 'Cloud Waiting',
                status: 'needs-you',
                waitingOn: 'Approval needed',
                updatedAt: 1700000009000,
              },
              {
                id: '01a276c6-f351-768c-9ed9-7e450570548d',
                projectId: '01a1da76-7261-719e-9356-c5f618af7283',
                title: 'Cloud Idle',
                status: 'idle',
                updatedAt: 1700000008000,
              },
            ],
          }),
        },
      },
    })
    const source = new VibeSource(deps)
    await source.start()
    expect(watchers).toHaveLength(3)

    const listed = source.list()
    expect(listed).toHaveLength(3)
    const active = listed.find((a) => a.name === 'Cloud Active')!
    const waiting = listed.find((a) => a.name === 'Cloud Waiting')!
    const idle = listed.find((a) => a.name === 'Cloud Idle')!
    expect(active).toMatchObject({ state: 'working', app: 'vibe', host: 'vibe' })
    expect(active.resting).toBeUndefined()
    expect(waiting).toMatchObject({ state: 'needs-you', app: 'vibe', host: 'vibe' })
    expect(source.waitingOn(waiting.id)).toBe('Approval needed')
    expect(idle).toMatchObject({ state: 'idle', resting: true, app: 'vibe', host: 'vibe' })
    expect(source.voiceRefusal(active)).toBe('Type in Vibe for cloud sessions.')

    await source.focus(active)
    expect(focusDesktop).toHaveBeenCalledWith(
      'cloud:01a27a0e-98e3-735a-9dd4-51f7954cb8f6/01a27a0e-f724-753e-bcc9-f6c41c10b6ce',
      active.id,
    )
    // Ignored files on the cloud watch do not trigger redundant work; sqlite-wal wakes it.
    watchers[2].changed('Cookies')
    watchers[2].changed('code-cloud-cache.sqlite-wal')
    flushTimers()
    source.stop()
  })

  it('enables voice control for Vibe CLI sessions in Rex, Ghostty, and hook-hinted panes, and refuses when busy or waiting', async () => {
    const vibeHome = tempVibeHome()
    const id = '66666666-6666-4666-8666-666666666666'
    writeFixture(vibeHome, { id, pid: 70002, status: 'idle', title: 'Rex CLI', cwd: '/Users/dev/app' })
    const rows: ProcessName[] = [
      { pid: 70002, ppid: 70001, executable: '/Users/dev/.local/bin/vibe-app-server' },
      { pid: 70001, ppid: 70000, executable: '/Users/dev/.local/bin/vibe' },
      { pid: 70000, ppid: 1, executable: '/Users/dev/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex' },
    ]
    const typed: Array<{ target: VibeCliTarget; text: string; sessionId?: string }> = []
    const { deps } = makeDeps(vibeHome, {
      processes: async () => rows,
      apps: async () => new Map([[70001, 'rex']]),
      rexPanes: async () => [{
        session: 'session:01a25765-f645-7d7d-b643-f2de0dc9c4e8',
        window: 'window:01a25765-f678-7dda-8829-bbe910f303de',
        block: 'block:01a25765-f646-71d8-ad98-94cd2459176b',
        pid: 70001,
      }],
      canTypeCli: (target) => target.pane?.adapter === 'rex',
      pinsCli: (target) => target.pane?.adapter === 'rex',
      typeCli: async (target, text, atPrompt, sessionId) => {
        expect(atPrompt()).toBe(true)
        typed.push({ target, text, sessionId })
        return true
      },
    })
    const source = new VibeSource(deps)
    await source.start()

    const agent = source.list()[0]
    expect(agent).toMatchObject({ app: 'rex', host: 'rex', state: 'idle' })
    expect(source.paneOf(agent.id, 'rex')).toBe('session:01a25765-f645-7d7d-b643-f2de0dc9c4e8/block:01a25765-f646-71d8-ad98-94cd2459176b/70001')
    expect(source.cliPids()).toEqual([70001])
    expect(source.capabilities(agent)).toEqual({ status: true, voice: true, focus: true, answer: false })
    expect(source.takesCard(agent)).toBe(true)
    expect(source.voiceRefusal(agent)).toBeUndefined()

    expect(await source.send(agent, 'run the test suite', 'plain')).toEqual({ ok: true })
    expect(typed).toHaveLength(1)
    expect(typed[0].text).toBe('run the test suite')
    expect(typed[0].sessionId).toBeUndefined()

    expect(await source.send(agent, 'yes proceed', 'card')).toEqual({ ok: true })
    expect(typed[1].sessionId).toBe(id)

    // Needs-you refuses voice so Enter never answers an approval prompt accidentally.
    source.onHookEvent({ sessionId: id, event: 'approval_requested', tool: 'bash', summary: 'Run rm' })
    const waitingRes = await source.send(source.list()[0], 'hello', 'plain')
    expect(waitingRes.ok).toBe(false)
    if (!waitingRes.ok) expect(waitingRes.reason).toContain('waiting for your answer')
    source.stop()
  })

  it('enables voice control for local Vibe Desktop sessions when vibe-app-server exposes a local peer, while keeping cloud sessions focus-only', async () => {
    const vibeHome = tempVibeHome()
    const localId = '88888888-8888-4888-8888-888888888881'
    const cloudId = '01a27a0e-f724-753e-bcc9-f6c41c10b6ce'
    writeFixture(vibeHome, { id: localId, pid: 80001, status: 'idle', title: 'Local Desktop Voice', desktop: true })
    const prompts: Array<{ pid: number; sessionId: string; text: string }> = []
    let nextOutcome: 'sent' | 'busy' | 'waiting' | 'gone' | 'failed' = 'sent'
    const rows: ProcessName[] = [
      { pid: 80001, ppid: 80000, executable: '/Applications/Vibe.app/Contents/Resources/bin/vibe-app-server/vibe-app-server' },
      { pid: 80000, ppid: 1, executable: '/Applications/Vibe.app/Contents/MacOS/Vibe' },
    ]
    const { deps } = makeDeps(vibeHome, {
      processes: async () => rows,
      alive: (pid) => pid === 80001,
      appServer: {
        hasPeer: (pid) => pid === 80001,
        prompt: async (pid, sessionId, text) => {
          prompts.push({ pid, sessionId, text })
          return nextOutcome
        },
      },
      cloud: {
        watch: [],
        store: {
          there: () => true,
          read: () => ({
            ok: true,
            sessions: [{ id: cloudId, projectId: 'proj-1', title: 'Cloud Desktop', status: 'idle', updatedAt: 1700000001000 }],
          }),
        },
      },
    })
    const source = new VibeSource(deps)
    await source.start()

    const local = source.list().find((a) => a.sessionId === localId)!
    const cloud = source.list().find((a) => a.sessionId === cloudId)!
    expect(source.capabilities(local)).toEqual({ status: true, voice: true, focus: true, answer: false })
    expect(source.takesCard(local)).toBe(true)
    expect(source.voiceRefusal(local)).toBeUndefined()
    expect(source.capabilities(cloud)).toEqual({ status: true, voice: false, focus: true, answer: false })
    expect(source.voiceRefusal(cloud)).toBe('Type in Vibe for cloud sessions.')
    expect(await source.send(cloud, 'hello')).toEqual({ ok: false, reason: 'Type in Vibe for cloud sessions.' })

    expect(await source.send(local, 'ship the PR')).toEqual({ ok: true })
    expect(prompts).toEqual([{ pid: 80001, sessionId: localId, text: 'ship the PR' }])

    nextOutcome = 'busy'
    expect(await source.send(local, 'again')).toMatchObject({ ok: false, busy: true })
    nextOutcome = 'waiting'
    expect(await source.send(local, 'again')).toMatchObject({ ok: false, reason: expect.stringContaining('waiting for your answer') })
    nextOutcome = 'gone'
    expect(await source.send(local, 'again')).toMatchObject({ ok: false, reason: expect.stringContaining('did not answer') })
    source.stop()
  })
})
