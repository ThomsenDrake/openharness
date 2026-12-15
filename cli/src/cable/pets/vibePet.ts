/**
 * Built-in animated Mistral Vibe mascot ("Le Chat" pixel cat in Mistral's sunset palette) for the Harness USB dial.
 *
 * Firmware 0.1.16 compiles in pets for claude, codex, muse and fo, and checks `pet_store_lookup(engine)` first for
 * every engine (pet_store.c). Serving this lightweight (~15 KB) HPET pack as a built-in fallback for `'vibe'` gives
 * Mistral Vibe an animated pet across rest, working, listening, sending, asking and relaxing states on existing dial
 * firmware without touching `pets.json` or overriding any custom pet the user sets.
 */
import { createHash } from 'node:crypto'
import { panelOrder, type ConvertedPet, type IndexedFrame, type PetScene } from './convert.js'
import { encodePack, PACK_VERSION } from './pack.js'

const GRID = 24
const SCENE_CELL = 7 // 24 * 7 = 168 px on the 466 px round OLED dial
const SMALL_SCALE = 4 // 24 * 4 = 96 px 2x picture -> 48 x 48 px 1x small pet
const SMALL_W = (GRID * SMALL_SCALE) / 2
const SMALL_H = (GRID * SMALL_SCALE) / 2

function rgb565Panel(r: number, g: number, b: number): number {
  return panelOrder(((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3))
}

// Palette indices (0 = transparent). Ordered around Mistral's signature sunset gradient + crisp terminal/eye accents.
const PALETTE: readonly number[] = [
  0,
  rgb565Panel(0xff, 0xd8, 0x00), // 1: Y - Mistral bright yellow
  rgb565Panel(0xff, 0xaf, 0x00), // 2: A - Mistral golden amber
  rgb565Panel(0xff, 0x82, 0x05), // 3: O - Mistral vibrant orange
  rgb565Panel(0xfa, 0x50, 0x0f), // 4: D - Mistral deep orange
  rgb565Panel(0xe1, 0x05, 0x00), // 5: R - Mistral crimson red
  rgb565Panel(0xff, 0xf4, 0xcc), // 6: C - warm cream (muzzle / belly / highlights)
  rgb565Panel(0x1e, 0x19, 0x24), // 7: K - deep charcoal (eyes / terminal body)
  rgb565Panel(0xff, 0xff, 0xff), // 8: W - pure white (eye glints / sparkles)
  rgb565Panel(0x38, 0xbd, 0xf8), // 9: B - cool cyan (screen glow / sound waves)
  rgb565Panel(0x4a, 0xde, 0x80), // 10: G - mint green (code lines / done sparkle)
]

const CHAR_TO_IDX: Readonly<Record<string, number>> = {
  '.': 0,
  Y: 1,
  A: 2,
  O: 3,
  D: 4,
  R: 5,
  C: 6,
  K: 7,
  W: 8,
  B: 9,
  G: 10,
}

type Pixel = keyof typeof CHAR_TO_IDX

interface CatPose {
  /** Vertical shift of the cat body (in grid cells, positive = down). */
  dy?: number
  eyes?: 'open' | 'blink' | 'happy' | 'wide' | 'sleep'
  tail?: 'left' | 'mid' | 'right'
  earTwitch?: 'none' | 'left' | 'right'
  paw?: 'rest' | 'waveUp' | 'waveMid' | 'typeLeft' | 'typeRight' | 'loaf'
  prop?: 'none' | 'laptopA' | 'laptopB' | 'laptopC' | 'wavesIn' | 'wavesOut' | 'sendA' | 'sendB' | 'sendC' | 'askA' | 'askB' | 'doneA' | 'doneB' | 'zzzA' | 'zzzB' | 'fail'
}

function makeCanvas(): Uint8Array {
  return new Uint8Array(GRID * GRID)
}

function setPx(buf: Uint8Array, x: number, y: number, ch: Pixel): void {
  if (x < 0 || x >= GRID || y < 0 || y >= GRID) return
  buf[y * GRID + x] = CHAR_TO_IDX[ch]
}

function fillRect(buf: Uint8Array, x0: number, y0: number, w: number, h: number, ch: Pixel): void {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) setPx(buf, x, y, ch)
  }
}

function drawCat(pose: CatPose): Uint8Array {
  const buf = makeCanvas()
  const dy = pose.dy ?? 0
  const eyes = pose.eyes ?? 'open'
  const tail = pose.tail ?? 'mid'
  const ear = pose.earTwitch ?? 'none'
  const paw = pose.paw ?? 'rest'
  const prop = pose.prop ?? 'none'

  // Pointed pixel cat ears with Mistral yellow crown and cream inner ear.
  const leftEarDrop = ear === 'left' ? 1 : 0
  const rightEarDrop = ear === 'right' ? 1 : 0
  // Left ear (x: 5..8)
  setPx(buf, 6, 4 + dy + leftEarDrop, 'Y')
  fillRect(buf, 5, 5 + dy + leftEarDrop, 3, 1, 'Y')
  fillRect(buf, 5, 6 + dy + leftEarDrop, 4, 1, 'A')
  setPx(buf, 6, 6 + dy + leftEarDrop, 'C')
  // Right ear (x: 15..18)
  setPx(buf, 17, 4 + dy + rightEarDrop, 'Y')
  fillRect(buf, 16, 5 + dy + rightEarDrop, 3, 1, 'Y')
  fillRect(buf, 15, 6 + dy + rightEarDrop, 4, 1, 'A')
  setPx(buf, 17, 6 + dy + rightEarDrop, 'C')

  // Head (x: 5..18, y: 7..13) with horizontal Mistral sunset stripes!
  fillRect(buf, 6, 7 + dy, 12, 1, 'Y')
  fillRect(buf, 5, 8 + dy, 14, 2, 'A')
  fillRect(buf, 5, 10 + dy, 14, 2, 'O')
  fillRect(buf, 6, 12 + dy, 12, 2, 'D')

  // Subtle top stripe accent like the Mistral M crown.
  setPx(buf, 11, 7 + dy, 'A')
  setPx(buf, 12, 7 + dy, 'A')

  // Cheek highlights / whiskers.
  setPx(buf, 4, 10 + dy, 'C')
  setPx(buf, 4, 12 + dy, 'C')
  setPx(buf, 19, 10 + dy, 'C')
  setPx(buf, 19, 12 + dy, 'C')

  // Warm cream muzzle & tiny nose.
  fillRect(buf, 10, 11 + dy, 4, 2, 'C')
  setPx(buf, 11, 11 + dy, 'R')
  setPx(buf, 12, 11 + dy, 'R')

  // Eyes (left: x 8..9, right: x 14..15, y: 9..10).
  if (eyes === 'open') {
    fillRect(buf, 8, 9 + dy, 2, 2, 'K')
    fillRect(buf, 14, 9 + dy, 2, 2, 'K')
    setPx(buf, 8, 9 + dy, 'W')
    setPx(buf, 14, 9 + dy, 'W')
  } else if (eyes === 'wide') {
    fillRect(buf, 7, 9 + dy, 3, 2, 'K')
    fillRect(buf, 14, 9 + dy, 3, 2, 'K')
    setPx(buf, 8, 9 + dy, 'W')
    setPx(buf, 15, 9 + dy, 'W')
  } else if (eyes === 'blink' || eyes === 'sleep') {
    fillRect(buf, 8, 10 + dy, 2, 1, 'K')
    fillRect(buf, 14, 10 + dy, 2, 1, 'K')
  } else if (eyes === 'happy') {
    setPx(buf, 8, 9 + dy, 'K')
    setPx(buf, 9, 10 + dy, 'K')
    setPx(buf, 7, 10 + dy, 'K')
    setPx(buf, 15, 9 + dy, 'K')
    setPx(buf, 14, 10 + dy, 'K')
    setPx(buf, 16, 10 + dy, 'K')
  }

  // Body (x: 6..17, y: 14..19) continuing the Mistral gradient down to crimson.
  if (paw === 'loaf') {
    fillRect(buf, 5, 14 + dy, 14, 2, 'O')
    fillRect(buf, 4, 16 + dy, 16, 2, 'D')
    fillRect(buf, 5, 18 + dy, 14, 2, 'R')
    fillRect(buf, 9, 15 + dy, 6, 3, 'C')
    // Tucked paws.
    fillRect(buf, 7, 19 + dy, 3, 1, 'C')
    fillRect(buf, 14, 19 + dy, 3, 1, 'C')
  } else {
    fillRect(buf, 7, 14 + dy, 10, 2, 'O')
    fillRect(buf, 6, 16 + dy, 12, 2, 'D')
    fillRect(buf, 7, 18 + dy, 10, 2, 'R')
    // Cream chest / belly.
    fillRect(buf, 10, 14 + dy, 4, 4, 'C')
    // Feet.
    fillRect(buf, 7, 20 + dy, 3, 1, 'C')
    fillRect(buf, 14, 20 + dy, 3, 1, 'C')
  }

  // Swishing striped tail on the right side (unless waving paw covers it).
  if (tail === 'mid') {
    fillRect(buf, 18, 17 + dy, 2, 1, 'R')
    fillRect(buf, 19, 15 + dy, 2, 2, 'D')
    setPx(buf, 20, 14 + dy, 'O')
  } else if (tail === 'right') {
    fillRect(buf, 18, 18 + dy, 2, 1, 'R')
    fillRect(buf, 20, 16 + dy, 2, 2, 'D')
    setPx(buf, 21, 15 + dy, 'A')
  } else {
    fillRect(buf, 18, 16 + dy, 2, 1, 'R')
    fillRect(buf, 19, 14 + dy, 1, 2, 'O')
    setPx(buf, 18, 13 + dy, 'Y')
  }

  // Expressive paws.
  if (paw === 'waveUp') {
    fillRect(buf, 4, 13 + dy, 2, 3, 'O')
    fillRect(buf, 3, 11 + dy, 2, 2, 'C')
  } else if (paw === 'waveMid') {
    fillRect(buf, 4, 14 + dy, 2, 2, 'O')
    fillRect(buf, 3, 13 + dy, 2, 2, 'C')
  } else if (paw === 'typeLeft') {
    fillRect(buf, 7, 16 + dy, 2, 2, 'C')
    fillRect(buf, 15, 17 + dy, 2, 2, 'C')
  } else if (paw === 'typeRight') {
    fillRect(buf, 7, 17 + dy, 2, 2, 'C')
    fillRect(buf, 15, 16 + dy, 2, 2, 'C')
  }

  // Scene props.
  if (prop === 'laptopA' || prop === 'laptopB' || prop === 'laptopC') {
    // Mini dark laptop / terminal in front of the cat (x: 6..17, y: 17..22).
    fillRect(buf, 6, 17, 12, 5, 'K')
    fillRect(buf, 5, 22, 14, 1, 'C')
    // Glowing screen frame & animated code lines.
    fillRect(buf, 7, 18, 10, 3, 'B')
    fillRect(buf, 8, 18, 8, 3, 'K')
    if (prop === 'laptopA') {
      fillRect(buf, 8, 18, 5, 1, 'G')
      fillRect(buf, 8, 19, 3, 1, 'B')
      fillRect(buf, 8, 20, 6, 1, 'Y')
      setPx(buf, 15, 20, 'W')
      setPx(buf, 11, 2, 'Y')
      setPx(buf, 13, 3, 'W')
    } else if (prop === 'laptopB') {
      fillRect(buf, 8, 18, 3, 1, 'B')
      fillRect(buf, 8, 19, 6, 1, 'G')
      fillRect(buf, 8, 20, 4, 1, 'O')
      setPx(buf, 13, 20, 'W')
      setPx(buf, 12, 1, 'W')
      setPx(buf, 10, 3, 'A')
    } else {
      fillRect(buf, 8, 18, 6, 1, 'Y')
      fillRect(buf, 8, 19, 4, 1, 'G')
      fillRect(buf, 8, 20, 7, 1, 'B')
      setPx(buf, 15, 18, 'W')
      setPx(buf, 13, 2, 'Y')
      setPx(buf, 11, 1, 'O')
    }
  } else if (prop === 'wavesIn' || prop === 'wavesOut') {
    const col: Pixel = prop === 'wavesIn' ? 'B' : 'Y'
    const xL = prop === 'wavesIn' ? 2 : 1
    const xR = prop === 'wavesIn' ? 21 : 22
    fillRect(buf, xL, 8, 1, 5, col)
    fillRect(buf, xR, 8, 1, 5, col)
    setPx(buf, xL + 1, 7, col)
    setPx(buf, xL + 1, 13, col)
    setPx(buf, xR - 1, 7, col)
    setPx(buf, xR - 1, 13, col)
    if (prop === 'wavesOut') {
      fillRect(buf, 3, 9, 1, 3, 'B')
      fillRect(buf, 20, 9, 1, 3, 'B')
    }
  } else if (prop === 'sendA' || prop === 'sendB' || prop === 'sendC') {
    const sy = prop === 'sendA' ? 3 : prop === 'sendB' ? 2 : 1
    // Glowing Mistral spark / paper plane rising above.
    setPx(buf, 12, sy, 'W')
    fillRect(buf, 11, sy + 1, 3, 1, 'Y')
    fillRect(buf, 10, sy + 2, 5, 1, 'O')
    setPx(buf, 12, sy + 3, 'R')
  } else if (prop === 'askA' || prop === 'askB') {
    const ay = prop === 'askA' ? 1 : 0
    // Crisp '?' badge above right ear.
    fillRect(buf, 19, ay, 3, 1, 'Y')
    setPx(buf, 21, ay + 1, 'W')
    setPx(buf, 20, ay + 2, 'Y')
    setPx(buf, 20, ay + 4, 'W')
  } else if (prop === 'doneA' || prop === 'doneB') {
    const colA: Pixel = prop === 'doneA' ? 'G' : 'Y'
    const colB: Pixel = prop === 'doneA' ? 'W' : 'G'
    setPx(buf, 4, 3, colA)
    setPx(buf, 3, 4, colB)
    setPx(buf, 5, 4, colB)
    setPx(buf, 4, 5, colA)
    setPx(buf, 19, 2, colB)
    setPx(buf, 20, 3, colA)
  } else if (prop === 'zzzA' || prop === 'zzzB') {
    const oy = prop === 'zzzA' ? 0 : 1
    // Small floating 'z' shimmer.
    fillRect(buf, 19, 2 + oy, 3, 1, 'B')
    setPx(buf, 20, 3 + oy, 'W')
    fillRect(buf, 19, 4 + oy, 3, 1, 'B')
    setPx(buf, 4, 5 - oy, 'Y')
  } else if (prop === 'fail') {
    fillRect(buf, 20, 1, 1, 3, 'R')
    setPx(buf, 20, 5, 'W')
  }

  return buf
}

function upscaleSmall(cells: Uint8Array): IndexedFrame {
  const cols = GRID * SMALL_SCALE
  const rows = GRID * SMALL_SCALE
  const out = new Uint8Array(cols * rows)
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const v = cells[y * GRID + x]
      if (!v) continue
      for (let sy = 0; sy < SMALL_SCALE; sy++) {
        const rowOff = (y * SMALL_SCALE + sy) * cols + x * SMALL_SCALE
        for (let sx = 0; sx < SMALL_SCALE; sx++) out[rowOff + sx] = v
      }
    }
  }
  return { cols, rows, cell: 1, cells: out }
}

function sceneFrame(cells: Uint8Array): IndexedFrame {
  return { cols: GRID, rows: GRID, cell: SCENE_CELL, cells }
}

function buildVibeConvertedPet(): ConvertedPet {
  const frames: IndexedFrame[] = []
  const seen = new Map<string, number>()
  const add = (fr: IndexedFrame): number => {
    const key = `${fr.cols}x${fr.rows}x${fr.cell}:${Buffer.from(fr.cells).toString('latin1')}`
    let at = seen.get(key)
    if (at === undefined) {
      at = frames.length
      frames.push(fr)
      seen.set(key, at)
    }
    return at
  }

  const idleRaw = [
    drawCat({ dy: 0, eyes: 'open', tail: 'mid' }),
    drawCat({ dy: 0, eyes: 'open', tail: 'right' }),
    drawCat({ dy: -1, eyes: 'open', tail: 'right', earTwitch: 'right' }),
    drawCat({ dy: 0, eyes: 'blink', tail: 'mid' }),
    drawCat({ dy: 0, eyes: 'open', tail: 'left' }),
    drawCat({ dy: -1, eyes: 'open', tail: 'left', earTwitch: 'left' }),
    drawCat({ dy: 0, eyes: 'happy', tail: 'mid', paw: 'waveMid' }),
    drawCat({ dy: -1, eyes: 'happy', tail: 'right', paw: 'waveUp' }),
  ]
  const doneRaw = [
    drawCat({ dy: 0, eyes: 'happy', tail: 'mid', prop: 'doneA' }),
    drawCat({ dy: -1, eyes: 'happy', tail: 'right', paw: 'waveUp', prop: 'doneB' }),
    drawCat({ dy: 0, eyes: 'happy', tail: 'left', paw: 'waveMid', prop: 'doneA' }),
    drawCat({ dy: -1, eyes: 'happy', tail: 'mid', prop: 'doneB' }),
  ]
  const askingRaw = [
    drawCat({ dy: 0, eyes: 'wide', tail: 'mid', earTwitch: 'right', prop: 'askA' }),
    drawCat({ dy: -1, eyes: 'wide', tail: 'right', earTwitch: 'left', prop: 'askB' }),
    drawCat({ dy: 0, eyes: 'wide', tail: 'left', prop: 'askA' }),
    drawCat({ dy: 0, eyes: 'blink', tail: 'mid', prop: 'askB' }),
  ]
  const workingRaw = [
    drawCat({ dy: 0, eyes: 'open', tail: 'mid', paw: 'typeLeft', prop: 'laptopA' }),
    drawCat({ dy: 0, eyes: 'open', tail: 'right', paw: 'typeRight', prop: 'laptopB' }),
    drawCat({ dy: 0, eyes: 'open', tail: 'mid', paw: 'typeLeft', prop: 'laptopC' }),
    drawCat({ dy: 0, eyes: 'blink', tail: 'left', paw: 'typeRight', prop: 'laptopA' }),
    drawCat({ dy: 0, eyes: 'open', tail: 'mid', paw: 'typeLeft', prop: 'laptopB' }),
    drawCat({ dy: 0, eyes: 'open', tail: 'right', paw: 'typeRight', prop: 'laptopC' }),
  ]
  const listeningRaw = [
    drawCat({ dy: 0, eyes: 'wide', tail: 'mid', prop: 'wavesIn' }),
    drawCat({ dy: -1, eyes: 'wide', tail: 'right', earTwitch: 'left', prop: 'wavesOut' }),
    drawCat({ dy: 0, eyes: 'wide', tail: 'left', earTwitch: 'right', prop: 'wavesIn' }),
    drawCat({ dy: -1, eyes: 'wide', tail: 'mid', prop: 'wavesOut' }),
  ]
  const sendingRaw = [
    drawCat({ dy: 0, eyes: 'happy', tail: 'mid', paw: 'waveMid', prop: 'sendA' }),
    drawCat({ dy: -1, eyes: 'happy', tail: 'right', paw: 'waveUp', prop: 'sendB' }),
    drawCat({ dy: -1, eyes: 'happy', tail: 'left', paw: 'waveUp', prop: 'sendC' }),
    drawCat({ dy: 0, eyes: 'open', tail: 'mid', paw: 'waveMid', prop: 'sendB' }),
  ]
  const failedRaw = [
    drawCat({ dy: 0, eyes: 'wide', tail: 'left', prop: 'fail' }),
    drawCat({ dy: 0, eyes: 'blink', tail: 'right', prop: 'fail' }),
  ]
  const relaxingRaw = [
    drawCat({ dy: 1, eyes: 'sleep', tail: 'mid', paw: 'loaf', prop: 'zzzA' }),
    drawCat({ dy: 1, eyes: 'sleep', tail: 'right', paw: 'loaf', prop: 'zzzA' }),
    drawCat({ dy: 0, eyes: 'sleep', tail: 'right', paw: 'loaf', prop: 'zzzB' }),
    drawCat({ dy: 1, eyes: 'sleep', tail: 'mid', paw: 'loaf', prop: 'zzzB' }),
    drawCat({ dy: 1, eyes: 'sleep', tail: 'left', paw: 'loaf', prop: 'zzzA' }),
    drawCat({ dy: 0, eyes: 'happy', tail: 'left', paw: 'loaf', prop: 'zzzB' }),
  ]

  const smallIdle = idleRaw.map((c) => add(upscaleSmall(c)))
  const smallDone = doneRaw.map((c) => add(upscaleSmall(c)))
  const smallAsking = askingRaw.map((c) => add(upscaleSmall(c)))

  const toScene = (raw: Uint8Array[], stepMs: number): PetScene => ({
    frames: raw.map((c) => add(sceneFrame(c))),
    stepMs,
    dx: 0,
    dy: 0,
  })

  const working = toScene(workingRaw, 110)
  const listening = toScene(listeningRaw, 130)
  const sending = toScene(sendingRaw, 110)
  const failed = toScene(failedRaw, 180)
  // Relaxing frames added last so version 1 drops only them, matching convertPet's invariant.
  const relaxing = toScene(relaxingRaw, 220)

  return {
    palette: [...PALETTE],
    frames,
    small: {
      w: SMALL_W,
      h: SMALL_H,
      loops: {
        idle: [...smallIdle.slice(0, 6), ...smallIdle.slice(0, 6), ...smallIdle.slice(6)],
        done: smallDone,
        asking: smallAsking,
      },
    },
    working,
    listening,
    sending,
    failed,
    relaxing,
    warnings: [],
  }
}

export interface BuiltInPet {
  readonly id: string
  readonly name: string
  pack(version?: number): Buffer
}

let cached: { id: string; v1: Buffer; v2: Buffer } | undefined

function ensureBuilt(): { id: string; v1: Buffer; v2: Buffer } {
  if (!cached) {
    const pet = buildVibeConvertedPet()
    const seed = createHash('sha256').update('openharness:builtin-pet:vibe:v1').update(JSON.stringify(pet.palette))
    for (const f of pet.frames) seed.update(f.cells)
    const digest = seed.digest().subarray(0, 8)
    const id = digest.toString('hex')
    cached = {
      id,
      v1: encodePack(pet, digest, 1),
      v2: encodePack(pet, digest, 2),
    }
  }
  return cached
}

export function builtInVibePet(): BuiltInPet {
  const { id } = ensureBuilt()
  return {
    id,
    name: 'Mistral Vibe',
    pack(version: number = PACK_VERSION): Buffer {
      const built = ensureBuilt()
      return version <= 1 ? built.v1 : built.v2
    },
  }
}
