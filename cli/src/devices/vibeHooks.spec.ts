import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { afterEach, describe, expect, it } from 'vitest'
import {
  harnessVibeHooks,
  isManagedVibeHook,
  mergeVibeHooks,
  removeVibeHooks,
  vibeHooksInstalled,
  vibeHooksPath,
} from './vibeHooks.js'

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-hooks-spec-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('vibeHooks', () => {
  it('merges Harness hooks idempotently while preserving user hooks and other TOML keys', () => {
    const vibeHome = tempDir()
    const path = vibeHooksPath(vibeHome)
    writeFileSync(path, [
      'custom_flag = true',
      '',
      '[[hooks]]',
      'type = "post_agent"',
      'match = "main"',
      'command = "my-custom-tool --notify"',
      '',
    ].join('\n'))

    expect(vibeHooksInstalled(vibeHome)).toBe(false)
    expect(mergeVibeHooks(vibeHome)).toEqual({ ok: true, changed: true })
    expect(vibeHooksInstalled(vibeHome)).toBe(true)

    const first = parse(readFileSync(path, 'utf8')) as { custom_flag: boolean; hooks: Array<Record<string, unknown>> }
    expect(first.custom_flag).toBe(true)
    expect(first.hooks).toHaveLength(1 + harnessVibeHooks().length)
    expect(first.hooks[0]).toEqual({ type: 'post_agent', match: 'main', command: 'my-custom-tool --notify' })

    expect(mergeVibeHooks(vibeHome)).toEqual({ ok: true, changed: false })
    const second = parse(readFileSync(path, 'utf8')) as { hooks: Array<Record<string, unknown>> }
    expect(second.hooks).toHaveLength(1 + harnessVibeHooks().length)

    expect(removeVibeHooks(vibeHome)).toEqual({ ok: true, removed: 3 })
    expect(vibeHooksInstalled(vibeHome)).toBe(false)
    const afterRemove = parse(readFileSync(path, 'utf8')) as { custom_flag: boolean; hooks: Array<Record<string, unknown>> }
    expect(afterRemove.custom_flag).toBe(true)
    expect(afterRemove.hooks).toEqual([{ type: 'post_agent', match: 'main', command: 'my-custom-tool --notify' }])

    expect(removeVibeHooks(vibeHome)).toEqual({ ok: true, removed: 0 })
  })

  it('creates hooks.toml when $VIBE_HOME does not exist yet and handles remove when absent', () => {
    const vibeHome = join(tempDir(), 'fresh-vibe-home')
    expect(removeVibeHooks(vibeHome)).toEqual({ ok: true, removed: 0 })
    expect(mergeVibeHooks(vibeHome, '/opt/harness/bin/harness')).toEqual({ ok: true, changed: true })
    expect(vibeHooksInstalled(vibeHome)).toBe(true)
    const doc = parse(readFileSync(vibeHooksPath(vibeHome), 'utf8')) as { hooks: Array<Record<string, unknown>> }
    expect(doc.hooks.every((entry) => String(entry.command).startsWith('/opt/harness/bin/harness device vibe '))).toBe(true)
  })

  it('rejects symlinked hooks.toml and malformed TOML without overwriting', () => {
    const vibeHome = tempDir()
    const outside = join(tempDir(), 'target.toml')
    writeFileSync(outside, '[[hooks]]\ntype = "notification"\nmatch = "*"\ncommand = "echo ok"\n')
    symlinkSync(outside, vibeHooksPath(vibeHome))

    const symMerge = mergeVibeHooks(vibeHome)
    expect(symMerge.ok).toBe(false)
    expect(vibeHooksInstalled(vibeHome)).toBe(false)

    const badHome = tempDir()
    writeFileSync(vibeHooksPath(badHome), '[[hooks]\nbroken = [')
    expect(mergeVibeHooks(badHome).ok).toBe(false)
    expect(removeVibeHooks(badHome).ok).toBe(false)
  })

  it('recognizes both string and array forms of managed hook commands', () => {
    expect(isManagedVibeHook({ command: 'harness device vibe notify-hook' })).toBe(true)
    expect(isManagedVibeHook({ command: ['harness', 'device', 'vibe', 'start'] })).toBe(true)
    expect(isManagedVibeHook({ command: 'echo hello' })).toBe(false)
    expect(isManagedVibeHook(null)).toBe(false)
  })
})
