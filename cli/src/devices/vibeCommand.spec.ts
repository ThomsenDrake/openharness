import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRemoved, readSetup } from './dialSkillFiles.js'
import { readOwnVibeHints, runVibeCommand, vibeStartOutput } from './vibeCommand.js'
import { vibeHooksInstalled, vibeHooksPath } from './vibeHooks.js'

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-cmd-spec-'))
  temps.push(dir)
  return dir
}

function stdinOf(payload: unknown): AsyncIterable<string> {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return {
    async *[Symbol.asyncIterator]() {
      yield text
    },
  }
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('runVibeCommand', () => {
  it('enables, reports status, and disables Vibe hooks and dial skill while recording opt-out', async () => {
    const dataDir = tempDir()
    const vibeHome = tempDir()
    const out: string[] = []
    const err: string[] = []
    const base = {
      dataDir,
      platform: 'darwin' as const,
      vibeHome,
      installed: () => true,
      stdin: stdinOf(''),
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    }

    expect(await runVibeCommand('status', true, base)).toBe(0)
    expect(JSON.parse(out.pop()!)).toEqual({
      supported: true,
      installed: true,
      enabled: false,
      hooksInstalled: false,
      skillInstalled: false,
    })

    expect(await runVibeCommand('enable', false, base)).toBe(0)
    expect(err).toEqual([])
    expect(vibeHooksInstalled(vibeHome)).toBe(true)
    const skillPath = join(vibeHome, 'skills', 'dial', 'SKILL.md')
    expect(existsSync(skillPath)).toBe(true)
    expect(readFileSync(skillPath, 'utf8')).toContain('harness device vibe disable')

    expect(await runVibeCommand('status', true, base)).toBe(0)
    expect(JSON.parse(out.pop()!)).toEqual({
      supported: true,
      installed: true,
      enabled: true,
      hooksInstalled: true,
      skillInstalled: true,
    })

    expect(await runVibeCommand('disable', false, base)).toBe(0)
    expect(vibeHooksInstalled(vibeHome)).toBe(false)
    expect(existsSync(skillPath)).toBe(false)
    expect(readRemoved(dataDir).vibe).toBe(true)
    expect(readSetup(dataDir).vibeRemoved).toBe(true)

    expect(await runVibeCommand('status', true, base)).toBe(0)
    expect(JSON.parse(out.pop()!)).toEqual({
      supported: true,
      installed: true,
      enabled: false,
      hooksInstalled: false,
      skillInstalled: false,
    })
  })

  it('outputs snake_case hook_specific_output on session_start and skips subagents, dataDir, or disabled state', async () => {
    const dataDir = tempDir()
    const vibeHome = tempDir()
    const out: string[] = []
    const err: string[] = []
    const make = (payload: unknown) => ({
      dataDir,
      platform: 'darwin' as const,
      vibeHome,
      installed: () => true,
      stdin: stdinOf(payload),
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    })

    expect(await runVibeCommand('enable', false, make(''))).toBe(0)

    expect(await runVibeCommand('start', false, make({
      hook_event_name: 'session_start',
      session_id: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa',
      parent_session_id: null,
      cwd: '/Users/dev/project',
      source: 'startup',
    }))).toBe(0)
    expect(out).toHaveLength(1)
    const parsed = JSON.parse(out.pop()!)
    expect(parsed).toEqual(JSON.parse(vibeStartOutput()))
    expect(parsed).toHaveProperty('hook_specific_output.additional_context')

    expect(await runVibeCommand('start', false, make({
      hook_event_name: 'session_start',
      session_id: 'child-1',
      parent_session_id: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa',
      cwd: '/Users/dev/project',
    }))).toBe(0)
    expect(out).toEqual([])

    expect(await runVibeCommand('start', false, make({
      hook_event_name: 'session_start',
      session_id: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa',
      parent_session_id: null,
      cwd: dataDir,
    }))).toBe(0)
    expect(out).toEqual([])

    expect(await runVibeCommand('disable', false, make(''))).toBe(0)
    expect(await runVibeCommand('start', false, make({
      hook_event_name: 'session_start',
      session_id: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa',
      parent_session_id: null,
      cwd: '/Users/dev/project',
    }))).toBe(0)
    expect(out).toEqual([])
  })

  it('routes notification hook events and session_end to the devices listener and ignores subagents', async () => {
    const dataDir = tempDir()
    const vibeHome = tempDir()
    const sent: Array<{ dataDir: string; message: Record<string, unknown> }> = []
    const tell = vi.fn(async (dir: string, message: Record<string, unknown>) => {
      sent.push({ dataDir: dir, message })
      return true
    })
    const run = (verb: string, payload: unknown, env: NodeJS.ProcessEnv = {}) => runVibeCommand(verb, false, {
      dataDir,
      platform: 'darwin',
      vibeHome,
      installed: () => true,
      stdin: stdinOf(payload),
      tell,
      env,
      out: () => {},
      err: () => {},
    })

    const sessionId = 'b3eaf16a-e751-3066-ea4b-e37c803e55fa'
    expect(await run('notify-hook', {
      hook_event_name: 'notification',
      session_id: sessionId,
      parent_session_id: null,
      cwd: '/Users/dev/project',
      notification_type: 'approval_requested',
      tool_name: 'file_system.bash',
      message: 'Run npm test',
    })).toBe(0)
    expect(sent.pop()?.message).toEqual({
      type: 'vibeEvent',
      sessionId,
      event: 'approval_requested',
      tool: 'file_system.bash',
      summary: 'Run npm test',
      cwd: '/Users/dev/project',
    })

    expect(await run('asked', {
      hook_event_name: 'notification',
      session_id: sessionId,
      parent_session_id: null,
      cwd: '/Users/dev/project',
      notification_type: 'question_asked',
      message: 'Deploy now?',
    })).toBe(0)
    expect(sent.pop()?.message).toEqual({
      type: 'vibeEvent',
      sessionId,
      event: 'question_asked',
      summary: 'Deploy now?',
      cwd: '/Users/dev/project',
    })

    expect(await run('notify-hook', {
      hook_event_name: 'notification',
      session_id: sessionId,
      parent_session_id: null,
      notification_type: 'turn_completed',
    })).toBe(0)
    expect(sent.pop()?.message).toEqual({
      type: 'vibeEvent',
      sessionId,
      event: 'turn_completed',
    })

    expect(await run('notify-hook', {
      hook_event_name: 'notification',
      session_id: sessionId,
      parent_session_id: null,
      notification_type: 'turn_failed',
      message: 'Exit code 1',
    })).toBe(0)
    expect(sent.pop()?.message).toEqual({
      type: 'vibeEvent',
      sessionId,
      event: 'turn_failed',
      summary: 'Exit code 1',
    })

    expect(await run('session-end', {
      hook_event_name: 'session_end',
      session_id: sessionId,
      parent_session_id: null,
      cwd: '/Users/dev/project',
      reason: 'exit',
    })).toBe(0)
    expect(sent.pop()?.message).toEqual({
      type: 'vibeEvent',
      sessionId,
      event: 'turn_completed',
      cwd: '/Users/dev/project',
    })

    expect(await run('notify-hook', {
      hook_event_name: 'notification',
      session_id: 'child-abc',
      parent_session_id: sessionId,
      notification_type: 'approval_requested',
      tool_name: 'file_system.bash',
      message: 'Subagent command',
    })).toBe(0)
    expect(sent).toEqual([])
  })

  it('preserves user hooks in hooks.toml and leaves an unmanaged dial skill untouched on enable', async () => {
    const dataDir = tempDir()
    const vibeHome = tempDir()
    mkdirSync(join(vibeHome, 'skills', 'dial'), { recursive: true })
    writeFileSync(join(vibeHome, 'skills', 'dial', 'SKILL.md'), '# My custom dial skill\n')
    writeFileSync(vibeHooksPath(vibeHome), '[[hooks]]\ntype = "post_agent"\nmatch = "main"\ncommand = "echo user"\n')
    const err: string[] = []
    expect(await runVibeCommand('enable', false, {
      dataDir,
      platform: 'darwin',
      vibeHome,
      installed: () => true,
      stdin: stdinOf(''),
      out: () => {},
      err: (line) => err.push(line),
    })).toBe(0)
    expect(err.some((line) => line.includes('already has a skill named dial'))).toBe(true)
    expect(readFileSync(join(vibeHome, 'skills', 'dial', 'SKILL.md'), 'utf8')).toBe('# My custom dial skill\n')
    expect(readFileSync(vibeHooksPath(vibeHome), 'utf8')).toContain('echo user')
  })

  it('extracts only safe terminal/multiplexer host hints from its own env and sends session_start to devices', async () => {
    expect(readOwnVibeHints({
      REX_SESSION: 'session:1',
      REX_BLOCK: 'block:2',
      TERM_PROGRAM: 'rex',
      MISTRAL_API_KEY: 'secret-do-not-read',
      BAD_CTRL: 'a\nb',
    })).toEqual({
      REX_SESSION: 'session:1',
      REX_BLOCK: 'block:2',
      TERM_PROGRAM: 'rex',
    })
    expect(readOwnVibeHints({ MISTRAL_API_KEY: 'secret' })).toBeUndefined()

    const dataDir = tempDir()
    const vibeHome = tempDir()
    const sent: Array<Record<string, unknown>> = []
    const tell = vi.fn(async (_dir: string, message: Record<string, unknown>) => { sent.push(message); return true })
    expect(await runVibeCommand('enable', false, {
      dataDir, platform: 'darwin', vibeHome, installed: () => true, stdin: stdinOf(''), out: () => {}, err: () => {},
    })).toBe(0)
    expect(await runVibeCommand('start', false, {
      dataDir,
      platform: 'darwin',
      vibeHome,
      installed: () => true,
      stdin: stdinOf({ hook_event_name: 'session_start', session_id: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa', parent_session_id: null, cwd: '/Users/dev/app' }),
      tell,
      env: { REX_SESSION: 'session:1', REX_BLOCK: 'block:2' },
      out: () => {},
      err: () => {},
    })).toBe(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      type: 'vibeEvent',
      sessionId: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa',
      event: 'session_start',
      cwd: '/Users/dev/app',
      hints: { REX_SESSION: 'session:1', REX_BLOCK: 'block:2' },
    })
  })
})
