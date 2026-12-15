import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodePack, PACK_MAX_BYTES } from './pack.js'
import { MAX_PACKS, PetStore } from './store.js'
import { builtInVibePet } from './vibePet.js'

const temps: string[] = []
function tempPetsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-pet-spec-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('builtInVibePet', () => {
  it('encodes valid HPET v1 and v2 packs that decode cleanly within the dial budget', () => {
    const pet = builtInVibePet()
    expect(pet.id).toMatch(/^[0-9a-f]{16}$/)
    expect(pet.name).toBe('Mistral Vibe')

    const v2 = pet.pack(2)
    expect(v2.length).toBeLessThan(PACK_MAX_BYTES)
    expect(v2.length).toBeLessThan(128 * 1024)
    expect(v2[4]).toBe(2)
    const d2 = decodePack(v2)
    expect(d2.id).toBe(pet.id)
    expect(d2.small.loops.idle.length).toBeGreaterThan(0)
    expect(d2.small.loops.done.length).toBeGreaterThan(0)
    expect(d2.small.loops.asking.length).toBeGreaterThan(0)
    expect(d2.working.frames.length).toBeGreaterThan(0)
    expect(d2.listening.frames.length).toBeGreaterThan(0)
    expect(d2.sending.frames.length).toBeGreaterThan(0)
    expect(d2.relaxing.frames.length).toBeGreaterThan(0)

    const v1 = pet.pack(1)
    expect(v1[4]).toBe(1)
    const d1 = decodePack(v1)
    expect(d1.id).toBe(pet.id)
    expect(d1.relaxing.frames).toEqual([])
  })

  it('integrates with PetStore.dialMapping without polluting pets.json or overriding custom pets', async () => {
    const dir = tempPetsDir()
    const vibe = builtInVibePet()
    const store = new PetStore(dir, { vibe })

    // User mapping stays empty for the Devices tab UI.
    expect(store.mapping()).toEqual({ all: null, engines: {} })
    // Dial mapping automatically includes Mistral Vibe.
    expect(store.dialMapping()).toEqual({ all: null, engines: { vibe: vibe.id } })
    // Built-in pack is served straight from memory for both v1 and v2.
    expect((await store.pack(vibe.id, 2)).equals(vibe.pack(2))).toBe(true)
    expect((await store.pack(vibe.id, 1)).equals(vibe.pack(1))).toBe(true)

    // Respects MAX_PACKS when 4 custom engine packs are already mapped.
    const full = new PetStore(dir, { vibe })
    const customIds = Array.from({ length: MAX_PACKS }, (_, i) => `${i + 1}`.repeat(16))
    ;(full as unknown as { map: { all: string | null; engines: Record<string, string> } }).map = {
      all: null,
      engines: { claude: customIds[0], codex: customIds[1], cursor: customIds[2], opencode: customIds[3] },
    }
    expect(full.dialMapping().engines.vibe).toBeUndefined()

    // Yields to a user "all" override.
    ;(full as unknown as { map: { all: string | null; engines: Record<string, string> } }).map = {
      all: customIds[0],
      engines: {},
    }
    expect(full.dialMapping()).toEqual({ all: customIds[0], engines: {} })
  })
})
