import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { parse, stringify } from 'smol-toml'
import { atomicWriteFile } from '../lib/secureState.js'

export const VIBE_HOOKS_FILE = 'hooks.toml'
const MAX_HOOKS_BYTES = 1024 * 1024
const MANAGED_COMMAND_RE = /\bdevice\s+vibe\s+(?:notify-hook|asked|start|session-end)\b/

export interface VibeHookEntry {
  type: string
  match: string
  command: string
  [key: string]: unknown
}

export function vibeHooksPath(vibeHome: string): string {
  return join(vibeHome, VIBE_HOOKS_FILE)
}

export function harnessVibeHooks(harnessCmd = 'harness'): VibeHookEntry[] {
  return [
    {
      type: 'notification',
      match: 're:approval_requested|question_asked|turn_completed|turn_failed',
      command: `${harnessCmd} device vibe notify-hook`,
    },
    {
      type: 'session_start',
      match: '*',
      command: `${harnessCmd} device vibe start`,
    },
    {
      type: 'session_end',
      match: '*',
      command: `${harnessCmd} device vibe session-end`,
    },
  ]
}

export function isManagedVibeHook(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const cmd = (entry as Record<string, unknown>).command
  if (typeof cmd === 'string') return MANAGED_COMMAND_RE.test(cmd)
  if (Array.isArray(cmd)) return MANAGED_COMMAND_RE.test(cmd.filter((part): part is string => typeof part === 'string').join(' '))
  return false
}

type ReadTomlResult =
  | { ok: true; exists: false; doc: Record<string, unknown> }
  | { ok: true; exists: true; doc: Record<string, unknown> }
  | { ok: false; error: string }

function readHooksToml(file: string): ReadTomlResult {
  let info
  try {
    info = lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, exists: false, doc: {} }
    return { ok: false, error: 'Could not read hooks.toml.' }
  }
  if (!info.isFile() || info.isSymbolicLink()) return { ok: false, error: 'hooks.toml is not a regular file.' }
  if (info.size > MAX_HOOKS_BYTES) return { ok: false, error: 'hooks.toml is too large.' }
  let fd: number
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch {
    return { ok: false, error: 'Could not open hooks.toml.' }
  }
  let text: string
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size > MAX_HOOKS_BYTES) return { ok: false, error: 'hooks.toml is not a regular file.' }
    const buffer = Buffer.alloc(opened.size)
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
    text = buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return { ok: false, error: 'Could not read hooks.toml.' }
  } finally {
    closeSync(fd)
  }
  if (!text.trim()) return { ok: true, exists: true, doc: {} }
  try {
    const parsed = parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'hooks.toml is not a TOML table.' }
    }
    return { ok: true, exists: true, doc: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, error: 'hooks.toml could not be parsed as TOML.' }
  }
}

function serializeHooksToml(doc: Record<string, unknown>): string {
  const keys = Object.keys(doc)
  if (keys.length === 0) return ''
  const out = stringify(doc)
  return out.endsWith('\n') ? out : `${out}\n`
}

export function mergeVibeHooks(vibeHome: string, harnessCmd = 'harness'): { ok: true; changed: boolean } | { ok: false; error: string } {
  const file = vibeHooksPath(vibeHome)
  const read = readHooksToml(file)
  if (!read.ok) return read
  const existingHooks = read.doc.hooks
  if (existingHooks !== undefined && !Array.isArray(existingHooks)) {
    return { ok: false, error: 'hooks.toml has a non-array hooks field.' }
  }
  const userHooks = (existingHooks ?? []).filter((entry) => !isManagedVibeHook(entry))
  const managed = harnessVibeHooks(harnessCmd)
  const nextHooks = [...userHooks, ...managed]
  const nextDoc: Record<string, unknown> = { ...read.doc, hooks: nextHooks }
  const nextText = serializeHooksToml(nextDoc)
  const prevText = read.exists ? serializeHooksToml(read.doc) : undefined
  if (read.exists && prevText === nextText) return { ok: true, changed: false }
  try {
    mkdirSync(vibeHome, { recursive: true, mode: 0o700 })
    if (!atomicWriteFile(file, nextText, 'cache')) return { ok: false, error: 'Could not write hooks.toml.' }
    return { ok: true, changed: true }
  } catch {
    return { ok: false, error: 'Could not write hooks.toml.' }
  }
}

export function removeVibeHooks(vibeHome: string): { ok: true; removed: number } | { ok: false; error: string } {
  const file = vibeHooksPath(vibeHome)
  const read = readHooksToml(file)
  if (!read.ok) return read
  if (!read.exists) return { ok: true, removed: 0 }
  const existingHooks = read.doc.hooks
  if (existingHooks === undefined) return { ok: true, removed: 0 }
  if (!Array.isArray(existingHooks)) return { ok: false, error: 'hooks.toml has a non-array hooks field.' }
  const kept = existingHooks.filter((entry) => !isManagedVibeHook(entry))
  const removed = existingHooks.length - kept.length
  if (removed === 0) return { ok: true, removed: 0 }
  const nextDoc: Record<string, unknown> = { ...read.doc }
  if (kept.length > 0) nextDoc.hooks = kept
  else delete nextDoc.hooks
  try {
    if (!atomicWriteFile(file, serializeHooksToml(nextDoc), 'cache')) return { ok: false, error: 'Could not write hooks.toml.' }
    return { ok: true, removed }
  } catch {
    return { ok: false, error: 'Could not write hooks.toml.' }
  }
}

export function vibeHooksInstalled(vibeHome: string): boolean {
  const read = readHooksToml(vibeHooksPath(vibeHome))
  if (!read.ok || !read.exists || !Array.isArray(read.doc.hooks)) return false
  const managed = read.doc.hooks.filter(isManagedVibeHook) as Record<string, unknown>[]
  const types = new Set(managed.map((entry) => entry.type))
  return types.has('notification') && types.has('session_start')
}
