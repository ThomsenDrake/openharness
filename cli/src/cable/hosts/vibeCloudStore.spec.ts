import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { cloudPaneIdOf, VIBE_CLOUD_DB, vibeCloudOption, VibeCloudStore } from './vibeCloudStore.js'

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-cloud-store-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

function createCloudDb(dir: string, rows: Array<{ path: string; input?: string; data: unknown; updatedAt: number }>): string {
  const file = join(dir, VIBE_CLOUD_DB)
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE queries (
        path TEXT NOT NULL,
        type TEXT NOT NULL,
        input TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        PRIMARY KEY (path, type, input)
      ) WITHOUT ROWID;
    `)
    const stmt = db.prepare('INSERT INTO queries (path, type, input, data, updated_at, last_used_at, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    rows.forEach((row, idx) => {
      const json = typeof row.data === 'string' ? row.data : JSON.stringify(row.data)
      stmt.run(row.path, 'query', row.input ?? JSON.stringify({ idx }), json, row.updatedAt, row.updatedAt, json.length)
    })
  } finally {
    db.close()
  }
  return file
}

describe('VibeCloudStore', () => {
  it('reads cloud sessions, merges fresher byId rows, filters local/archived/subagent rows, and maps states', () => {
    const dir = tempDir()
    createCloudDb(dir, [
      {
        path: 'projects.list',
        updatedAt: 100,
        data: {
          json: {
            items: [
              { id: 'proj-1', name: 'OpenHarness' },
              { id: 'proj-2', name: 'Fallback Project' },
            ],
          },
        },
      },
      {
        path: 'sessions.list',
        updatedAt: 200,
        data: {
          json: {
            items: [
              {
                id: 'sess-working',
                projectId: 'proj-1',
                externalSessionId: 'ext-1',
                currentHostKind: 'cloud-sandbox',
                title: 'Cloud refactor',
                status: 'active',
                waitKind: null,
                isArchived: false,
                lineage: null,
                bumpedAt: '2026-12-15T12:00:00.000Z',
                agentName: 'vibe.code',
                hasWaitingSubagent: false,
              },
              {
                id: 'sess-approval',
                projectId: 'proj-1',
                externalSessionId: 'ext-2',
                currentHostKind: 'cloud-sandbox',
                title: 'Needs approval',
                status: 'blocked',
                waitKind: 'approval',
                isArchived: false,
                lineage: null,
                bumpedAt: '2026-12-15T11:00:00.000Z',
                hasWaitingSubagent: false,
              },
              {
                id: 'sess-idle',
                projectId: 'proj-2',
                externalSessionId: 'ext-3',
                currentHostKind: 'cloud-sandbox',
                title: null,
                status: 'blocked',
                waitKind: 'idle',
                isArchived: false,
                lineage: null,
                bumpedAt: '2026-12-15T13:00:00.000Z',
                hasWaitingSubagent: false,
              },
              {
                id: 'sess-failed',
                projectId: 'proj-1',
                currentHostKind: 'cloud-sandbox',
                title: 'Broken build',
                status: 'failed',
                waitKind: null,
                isArchived: false,
                lineage: null,
                bumpedAt: '2026-12-15T10:00:00.000Z',
              },
              {
                id: 'sess-local',
                projectId: 'proj-1',
                currentHostKind: 'local',
                title: 'Local only',
                status: 'active',
                isArchived: false,
                lineage: null,
              },
              {
                id: 'sess-archived',
                projectId: 'proj-1',
                currentHostKind: 'cloud-sandbox',
                title: 'Old archived',
                status: 'blocked',
                waitKind: 'idle',
                isArchived: true,
                lineage: null,
              },
              {
                id: 'sess-subagent',
                projectId: 'proj-1',
                currentHostKind: 'cloud-sandbox',
                title: 'Child task',
                status: 'active',
                isArchived: false,
                lineage: { parentSessionId: 'sess-working' },
              },
            ],
          },
        },
      },
      {
        path: 'sessions.byId',
        updatedAt: 300,
        data: {
          json: {
            id: 'sess-approval',
            projectId: 'proj-1',
            externalSessionId: 'ext-2',
            currentHostKind: 'cloud-sandbox',
            title: 'Needs question answer',
            status: 'blocked',
            waitKind: 'question',
            isArchived: false,
            lineage: null,
            bumpedAt: '2026-12-15T12:30:00.000Z',
            agentName: 'custom-bot',
          },
        },
      },
    ])

    const store = new VibeCloudStore(dir)
    expect(store.there()).toBe(true)
    const res = store.read()
    expect(res.ok).toBe(true)
    if (!res.ok) return

    // Sorted by priority (needs-you > working > error > idle), then bumpedAt descending.
    expect(res.sessions.map((s) => [s.id, s.status, s.title, s.waitingOn])).toEqual([
      ['sess-approval', 'needs-you', 'Needs question answer', 'A question'],
      ['sess-working', 'working', 'Cloud refactor', undefined],
      ['sess-failed', 'error', 'Broken build', undefined],
      ['sess-idle', 'idle', 'Fallback Project', undefined],
    ])
    expect(cloudPaneIdOf(res.sessions[0])).toBe('cloud:agent:custom-bot/proj-1/sess-approval')
    expect(cloudPaneIdOf(res.sessions[1])).toBe('cloud:proj-1/sess-working')
    expect(cloudPaneIdOf({ id: 'sess-vcw', projectId: 'proj-1', agentName: 'vibe_code_web' })).toBe('cloud:proj-1/sess-vcw')
    expect(cloudPaneIdOf({ id: 'sess-nuage', projectId: 'proj-1', agentName: 'nuage-session' })).toBe('cloud:proj-1/sess-nuage')
    expect(cloudPaneIdOf({ id: 'sess-ext', externalSessionId: 'ext-9' })).toBe('cloud:ext:ext-9')
    expect(cloudPaneIdOf({ id: '../bad' })).toBeUndefined()
  })

  it('returns empty when the cache file is absent and rejects symlinks', () => {
    const dir = tempDir()
    const store = new VibeCloudStore(dir)
    expect(store.read()).toEqual({ ok: true, sessions: [] })

    const target = join(dir, 'real.sqlite')
    writeFileSync(target, '')
    symlinkSync(target, join(dir, VIBE_CLOUD_DB))
    expect(store.read()).toEqual({ ok: false, kind: 'not-a-file' })
  })

  it('resolves platform-specific Desktop cache watch roots via vibeCloudOption', () => {
    const darwin = vibeCloudOption('darwin', {}, '/Users/dev')
    expect(darwin?.watch[0]).toBe('/Users/dev/Library/Application Support/le-chat-desktop')
    const linux = vibeCloudOption('linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/dev')
    expect(linux?.watch[0]).toBe('/cfg/le-chat-desktop')
    const win = vibeCloudOption('win32', { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' }, 'C:\\Users\\dev')
    expect(win?.watch[0]).toBe('C:\\Users\\dev\\AppData\\Roaming\\le-chat-desktop')
    expect(vibeCloudOption('freebsd' as NodeJS.Platform, {}, '/home/dev')).toBeUndefined()
    const dir = tempDir()
    mkdirSync(join(dir, 'sub'), { recursive: true })
    expect(new VibeCloudStore(join(dir, 'missing')).there()).toBe(false)
  })
})
