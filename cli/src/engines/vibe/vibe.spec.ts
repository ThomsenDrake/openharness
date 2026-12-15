import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ENGINE_INSTALL } from '../../lib/engineInstall.js'
import { buildEngineCommandArgv } from '../../lib/engineLaunch.js'
import { ENGINE_PROCESS_SIGNATURES, engineProcessMatch, resumeSessionId } from '../../lib/processTable.js'
import { OTHER_ENGINES } from '../otherEngines.js'
import { ENGINES } from '../types.js'
import { lastVibeTurnText, vibeMessagesToEvents, VibeNormalizer, windowVibeLines } from './normalizer.js'
import { createRuntimeProfileReader, transcriptEvidence } from './profileReader.js'
import {
  findVibeTranscriptSync,
  isVibeSubagentLockName,
  isVibeSubagentSummary,
  listActiveVibeLeases,
  readVibeLegacyMeta,
  readVibeUnifiedSession,
  vibeSessionIdFromLockName,
} from './session.js'

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-engine-spec-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('vibe engine registration and discovery', () => {
  it('registers vibe in ENGINES, OTHER_ENGINES, ENGINE_INSTALL, process signatures, and launch args', () => {
    expect(ENGINES).toContain('vibe')
    expect(OTHER_ENGINES).toContain('vibe')
    expect(ENGINE_INSTALL.vibe).toMatchObject({
      source: 'https://github.com/mistralai/mistral-vibe',
    })
    expect(ENGINE_PROCESS_SIGNATURES.vibe).toBeDefined()
    expect(engineProcessMatch({ executable: '/Users/dev/.local/bin/vibe', commandPath: '/Users/dev/.local/bin/vibe', args: 'vibe --resume abc' }, 'vibe').score).toBeGreaterThan(0)
    expect(engineProcessMatch({ executable: '/Users/dev/.local/bin/vibe-app-server', commandPath: '/Users/dev/.local/bin/vibe-app-server', args: 'vibe-app-server' }, 'vibe').score).toBeGreaterThan(0)
    expect(engineProcessMatch({ executable: '/bin/zsh', commandPath: '/bin/zsh', args: 'zsh' }, 'vibe').score).toBe(0)

    expect(resumeSessionId('vibe', 'vibe --resume b3eaf16a-e751-3066-ea4b-e37c803e55fa --auto-approve')).toBe('b3eaf16a-e751-3066-ea4b-e37c803e55fa')
    expect(resumeSessionId('vibe', 'vibe --session-id=11111111-1111-4111-8111-111111111111')).toBe('11111111-1111-4111-8111-111111111111')
    expect(resumeSessionId('vibe', 'vibe -c')).toBeNull()

    const cmd = buildEngineCommandArgv('vibe', { resumeSessionId: 'b3eaf16a-e751-3066-ea4b-e37c803e55fa', bypassPermission: true })
    expect(cmd).toContain('--resume')
    expect(cmd).toContain('b3eaf16a-e751-3066-ea4b-e37c803e55fa')
    expect(cmd).toContain('--auto-approve')
  })
})

describe('vibe session readers', () => {
  it('reads active leases, filters child-* locks, and rejects symlinks', async () => {
    const vibeHome = tempDir()
    const outside = tempDir()
    const activeDir = join(vibeHome, 'logs', 'session', 'active')
    mkdirSync(activeDir, { recursive: true })
    const validId = 'b3eaf16a-e751-3066-ea4b-e37c803e55fa'
    writeFileSync(join(activeDir, `${validId}.lock.json`), JSON.stringify({
      acquired_at: '2026-12-15T12:00:00Z',
      lease_version: 1,
      process_id: 21243,
      session_id: validId,
    }))
    writeFileSync(join(activeDir, 'child-abc.lock.json'), JSON.stringify({
      lease_version: 1,
      process_id: 21243,
      session_id: 'child-abc',
    }))
    const outsideFile = join(outside, 'sym.lock.json')
    writeFileSync(outsideFile, JSON.stringify({ lease_version: 1, process_id: 21244, session_id: 'sym-1' }))
    symlinkSync(outsideFile, join(activeDir, 'sym-1.lock.json'))

    expect(isVibeSubagentLockName('child-abc.lock.json')).toBe(true)
    expect(vibeSessionIdFromLockName(`${validId}.lock.json`)).toBe(validId)
    expect(vibeSessionIdFromLockName('child-abc.lock.json')).toBeUndefined()

    const leases = await listActiveVibeLeases(vibeHome)
    expect(leases).toEqual([{
      acquiredAt: '2026-12-15T12:00:00Z',
      leaseVersion: 1,
      processId: 21243,
      sessionId: validId,
    }])
  })

  it('reads unified listing-summary.json, owner.json, meta.json, and open_options.json fallbacks', async () => {
    const vibeHome = tempDir()
    const id = 'a1b2c3d4-0000-4000-8000-000000000001'
    const dir = join(vibeHome, 'logs', 'session', 'unified', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'listing-summary.json'), JSON.stringify({
      summary_version: 1,
      entry: {
        session_id: id,
        session: {
          id,
          title: 'Unified title',
          preview: 'Preview text',
          status: { type: 'running' },
          createdAt: 1700000000000,
          updatedAt: 1700000002000,
        },
        metadata: {
          cwd: '/Users/dev/app',
          active_model: 'mistral-large-4-0',
          reasoning_effort: 'high',
          agent_name: 'default',
          parent_session_id: null,
        },
        identity: { kind: 'root', parent_session_id: null },
      },
    }))
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ entrypoint: 'desktop' }))

    const summary = await readVibeUnifiedSession(dir, id)
    expect(summary).toMatchObject({
      sessionId: id,
      title: 'Unified title',
      status: 'running',
      cwd: '/Users/dev/app',
      activeModel: 'mistral-large-4-0',
      reasoningEffort: 'high',
      entrypoint: 'desktop',
      identityKind: 'root',
      parentSessionId: null,
      archivedAt: null,
    })
    expect(isVibeSubagentSummary(summary!)).toBe(false)
    expect(isVibeSubagentSummary({ identityKind: 'fork', parentSessionId: id })).toBe(false)
    expect(isVibeSubagentSummary({ identityKind: 'subagent', parentSessionId: id })).toBe(true)
    expect(isVibeSubagentSummary({ identityKind: 'root', parentSessionId: id })).toBe(true)

    const fallbackId = 'a1b2c3d4-0000-4000-8000-000000000002'
    const fallbackDir = join(vibeHome, 'logs', 'session', 'unified', fallbackId)
    mkdirSync(fallbackDir, { recursive: true })
    writeFileSync(join(fallbackDir, 'open_options.json'), JSON.stringify({ cwd: '/Users/dev/fallback' }))
    writeFileSync(join(fallbackDir, 'meta.json'), JSON.stringify({
      session_id: fallbackId,
      title: 'Meta fallback',
      archived_at: null,
    }))
    const fallback = await readVibeUnifiedSession(fallbackDir, fallbackId)
    expect(fallback).toMatchObject({
      sessionId: fallbackId,
      title: 'Meta fallback',
      cwd: '/Users/dev/fallback',
    })
    expect(fallback?.entrypoint).toBeUndefined()
  })

  it('reads legacy session directories and locates unified/legacy transcripts', async () => {
    const vibeHome = tempDir()
    const legacyDir = join(vibeHome, 'logs', 'session', 'session_20261215_120000_abcd1234')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'meta.json'), JSON.stringify({
      session_id: 'abcd1234',
      title: 'Legacy CLI run',
      origin_directory: '/Users/dev/legacy',
      start_time: '2026-12-15T12:00:00Z',
    }))
    writeFileSync(join(legacyDir, 'messages.jsonl'), '{"role":"user","content":"hi"}\n')

    const meta = await readVibeLegacyMeta(legacyDir)
    expect(meta).toMatchObject({
      sessionId: 'abcd1234',
      title: 'Legacy CLI run',
      cwd: '/Users/dev/legacy',
    })
    expect(findVibeTranscriptSync(vibeHome, 'abcd1234')).toBe(join(legacyDir, 'messages.jsonl'))
  })
})

describe('vibe normalizer and profile reader', () => {
  it('normalizes legacy messages.jsonl lines, extracts last turn text, and reads profile evidence', () => {
    const lines = [
      JSON.stringify({ role: 'user', content: 'Fix the failing test', timestamp: '2026-12-15T12:00:00Z' }),
      JSON.stringify({
        role: 'assistant',
        content: 'I will check the test file.',
        tool_calls: [{ id: 'tc-1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
        model: 'mistral-large-4-0',
        reasoning_effort: 'high',
      }),
      JSON.stringify({ role: 'tool', tool_call_id: 'tc-1', name: 'read_file', content: 'ok' }),
      JSON.stringify({ role: 'assistant', content: 'Fixed the test and verified it passes.' }),
    ]
    const events = vibeMessagesToEvents(lines)
    expect(events.some((e) => e.type === 'user_message')).toBe(true)
    expect(events.some((e) => e.type === 'tool_start')).toBe(true)
    expect(events.some((e) => e.type === 'tool_end')).toBe(true)
    expect(events.some((e) => e.type === 'text_delta')).toBe(true)

    const normalizer = new VibeNormalizer('live')
    expect(normalizer.ingest(lines[0]).some((e) => e.type === 'turn_started')).toBe(true)
    expect(lastVibeTurnText(lines)).toEqual({
      userMessage: 'Fix the failing test',
      assistantText: 'I will check the test file.\n\nFixed the test and verified it passes.',
    })
    const windowed = windowVibeLines(lines, { limit: 10 })
    expect(windowed.window).toHaveLength(lines.length)
    expect(windowed.hasMore).toBe(false)

    expect(transcriptEvidence({ model: 'mistral-large-4-0', reasoning_effort: 'high' })).toEqual({
      model: 'mistral-large-4-0',
      effort: 'high',
      confirms: true,
    })
    expect(transcriptEvidence({ entry: { metadata: { active_model: 'mistral-large-4-0', reasoning_effort: 'medium' } } })).toEqual({
      model: 'mistral-large-4-0',
      effort: 'medium',
      confirms: true,
    })
    const reader = createRuntimeProfileReader()
    expect(reader.engine).toBe('vibe')
  })
})
