import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createVibeServerClient } from './vibeServerClient.js'

const temps: string[] = []
const servers: Server[] = []

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-server-client-'))
  temps.push(dir)
  return dir
}

async function startFakePeer(handler: (req: Record<string, unknown>) => unknown): Promise<number> {
  const server = createServer((socket) => {
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      const req = JSON.parse(text) as Record<string, unknown>
      const reply = handler(req)
      if (reply !== undefined) socket.end(`${JSON.stringify(reply)}\n`)
      else socket.destroy()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

function writeReg(vibeHome: string, name: string, body: Record<string, unknown>): string {
  const dir = join(vibeHome, 'active', 'app-servers')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, JSON.stringify(body))
  return file
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('VibeServerClient', () => {
  const SESSION_ID = '7b9c47e8-dc3a-916d-bc31-3230e5f820e9'
  const UID = process.getuid?.() ?? 0

  it('reads session state then enqueues a user turn over the authenticated loopback peer server', async () => {
    const vibeHome = tempHome()
    const received: Record<string, unknown>[] = []
    const port = await startFakePeer((req) => {
      received.push(req)
      if (req.request === 'session/read') {
        return {
          held: true,
          error: null,
          result: {
            state: {
              session: { status: { type: 'idle' } },
              activeCallbacks: [],
              turnQueue: { items: [], paused: false },
            },
          },
        }
      }
      if (req.request === 'session/turn/enqueue') {
        return { held: true, error: null, result: { queueItemId: 'qi-1', waits: false } }
      }
      return { held: false, result: null, error: null }
    })

    writeReg(vibeHome, 'peer.json', { process_id: 4242, port, token: 'secret-token-1' })
    const client = createVibeServerClient({ vibeHome, uid: UID, platform: process.platform, alive: (pid) => pid === 4242 })

    expect(client.hasPeer(4242)).toBe(true)
    expect(client.hasPeer(9999)).toBe(false)

    expect(await client.prompt(4242, SESSION_ID, 'run the test suite')).toBe('sent')
    expect(received).toHaveLength(2)
    expect(received[0]).toEqual({
      token: 'secret-token-1',
      method: 'held',
      sessionId: SESSION_ID,
      request: 'session/read',
      params: { sessionId: SESSION_ID },
    })
    expect(received[1]).toMatchObject({
      token: 'secret-token-1',
      method: 'held',
      sessionId: SESSION_ID,
      request: 'session/turn/enqueue',
      params: {
        sessionId: SESSION_ID,
        idempotencyKey: expect.any(String),
        entries: [{
          role: 'user',
          entryId: expect.any(String),
          content: [{ type: 'text', text: 'run the test suite' }],
          annotations: {},
        }],
      },
    })
  })

  it('refuses busy, waiting, paused-queue, unheld, and invalid sessions without enqueueing', async () => {
    const vibeHome = tempHome()
    let readState: Record<string, unknown> = { held: true, result: { state: { session: { status: { type: 'running' } } } } }
    let enqueues = 0
    const port = await startFakePeer((req) => {
      if (req.request === 'session/turn/enqueue') {
        enqueues++
        return { held: true, result: { queueItemId: 'qi-x' } }
      }
      return readState
    })
    writeReg(vibeHome, 'peer.json', { process_id: 5000, port, token: 'tok' })
    const client = createVibeServerClient({ vibeHome, uid: UID, platform: process.platform, alive: () => true })

    expect(await client.prompt(5000, SESSION_ID, 'hi')).toBe('busy')
    readState = { held: true, result: { state: { session: { status: { type: 'blocked' } } } } }
    expect(await client.prompt(5000, SESSION_ID, 'hi')).toBe('waiting')
    readState = { held: true, result: { state: { session: { status: { type: 'idle' } }, activeCallbacks: [{ id: 'cb-1' }] } } }
    expect(await client.prompt(5000, SESSION_ID, 'hi')).toBe('waiting')
    readState = { held: true, result: { state: { session: { status: { type: 'idle' } }, turnQueue: { items: [], paused: true } } } }
    expect(await client.prompt(5000, SESSION_ID, 'hi')).toBe('busy')
    readState = { held: true, result: { state: { session: { status: { type: 'idle' } }, turnQueue: { items: [{ id: '1' }], paused: false } } } }
    expect(await client.prompt(5000, SESSION_ID, 'hi')).toBe('busy')
    readState = { held: false, result: null, error: null }
    expect(await client.prompt(5000, SESSION_ID, 'hi')).toBe('gone')
    expect(await client.prompt(5000, '../bad', 'hi')).toBe('failed')
    expect(await client.prompt(5000, SESSION_ID, '   ')).toBe('failed')
    expect(await client.prompt(5000, SESSION_ID, 'bad\x00text')).toBe('failed')
    expect(enqueues).toBe(0)
  })

  it('rejects cli-shared registrations, symlinks, and missing peers', async () => {
    const vibeHome = tempHome()
    writeReg(vibeHome, 'shared.json', { process_id: 6001, port: 12345, token: 'tok', role: 'cli-shared' })
    const real = join(vibeHome, 'outside.json')
    writeFileSync(real, JSON.stringify({ process_id: 6002, port: 12345, token: 'tok' }))
    symlinkSync(real, join(vibeHome, 'active', 'app-servers', 'link.json'))

    const client = createVibeServerClient({ vibeHome, uid: UID, platform: process.platform, alive: () => true })
    expect(client.hasPeer(6001)).toBe(false)
    expect(client.hasPeer(6002)).toBe(false)
    expect(await client.prompt(6001, SESSION_ID, 'hello')).toBe('gone')
  })
})
