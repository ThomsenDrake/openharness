import { VIBE_HINT_KEYS } from '../cable/hosts/vibeSource.js'
import { askedLine, cwdField, hookInput, MAX_TOOL_CHARS } from '../deviceClaude/asked.js'
import { DIAL_START_LINE, ownSkillIn } from '../deviceClaude/start.js'
import { NOTICE_SESSION } from '../lib/dialNotice.js'
import { within } from '../lib/sessionSearch/externals/support.js'
import { removeSkill, skillsFolderOf, writeSkill } from './dialSkill.js'
import { readRemoved, readSetup, setVibeSetupRemoved, writeRemoved } from './dialSkillFiles.js'
import { tellDevices } from './listenerClient.js'
import { mergeVibeHooks, removeVibeHooks, vibeHooksInstalled } from './vibeHooks.js'

const SAVE_FAILED = 'Could not save the dial setting.'
const HINT_CONTROL = /[\u0000-\u001f\u007f]/

export function readOwnVibeHints(env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  const hints: Record<string, string> = {}
  for (const key of VIBE_HINT_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256 && !HINT_CONTROL.test(value)) {
      hints[key] = value
    }
  }
  return Object.keys(hints).length > 0 ? hints : undefined
}

export function vibeStartOutput(): string {
  return JSON.stringify({
    hook_specific_output: {
      additional_context: DIAL_START_LINE,
    },
  })
}

export function vibeDisabled(dataDir: string): boolean {
  return readRemoved(dataDir).vibe === true || readSetup(dataDir).vibeRemoved === true
}

export function vibeSkillAndHooksOn(dataDir: string, vibeHome: string): boolean {
  return !vibeDisabled(dataDir) && ownSkillIn(vibeHome)
}

export interface VibeStartDeps {
  stdin: AsyncIterable<Buffer | string>
  dataDir: string
  acts(): boolean
  out(line: string): void
  tell?: (dataDir: string, message: { type: string } & Record<string, unknown>) => Promise<boolean>
  env?: NodeJS.ProcessEnv
}

export async function runVibeStart(deps: VibeStartDeps): Promise<0> {
  try {
    const input = await hookInput(deps.stdin)
    if (!input) return 0
    if (input.parent_session_id !== undefined && input.parent_session_id !== null) return 0
    const cwd = input.cwd
    if (typeof cwd === 'string' && !within(deps.dataDir, cwd) && deps.acts()) {
      deps.out(vibeStartOutput())
    }
    const sessionId = input.session_id
    if (typeof sessionId === 'string' && NOTICE_SESSION.test(sessionId) && !vibeDisabled(deps.dataDir)) {
      const hints = readOwnVibeHints(deps.env)
      const tell = deps.tell ?? tellDevices
      await tell(deps.dataDir, {
        type: 'vibeEvent',
        sessionId,
        event: 'session_start',
        ...cwdField(input.cwd),
        ...(hints !== undefined && { hints }),
      }).catch(() => false)
    }
  } catch {
    return 0
  }
  return 0
}

export interface VibeNotifyHookDeps {
  stdin: AsyncIterable<Buffer | string>
  dataDir: string
  acts(): boolean
  tell?: (dataDir: string, message: { type: string } & Record<string, unknown>) => Promise<boolean>
  env?: NodeJS.ProcessEnv
}

function vibeNotificationMessage(
  input: Record<string, unknown>,
  hints?: Record<string, string>,
): ({ type: 'vibeEvent' } & Record<string, unknown>) | null {
  if (input.parent_session_id !== undefined && input.parent_session_id !== null) return null
  const sessionId = input.session_id
  if (typeof sessionId !== 'string' || !NOTICE_SESSION.test(sessionId)) return null
  const kind = input.notification_type
  const cwd = cwdField(input.cwd)
  const rawMessage = typeof input.message === 'string' ? input.message : ''
  const rawTool = typeof input.tool_name === 'string' && input.tool_name ? input.tool_name.slice(0, MAX_TOOL_CHARS) : undefined
  const withHints = hints !== undefined ? { hints } : {}
  if (kind === 'approval_requested') {
    const summary = askedLine(rawMessage, rawTool ?? 'Approval needed')
    return { type: 'vibeEvent', sessionId, event: 'approval_requested', ...(rawTool && { tool: rawTool }), summary, ...cwd, ...withHints }
  }
  if (kind === 'question_asked') {
    const summary = askedLine(rawMessage, 'A question')
    return { type: 'vibeEvent', sessionId, event: 'question_asked', summary, ...cwd, ...withHints }
  }
  if (kind === 'turn_completed') {
    return { type: 'vibeEvent', sessionId, event: 'turn_completed', ...cwd, ...withHints }
  }
  if (kind === 'turn_failed') {
    const summary = rawMessage ? askedLine(rawMessage, 'Turn failed') : undefined
    return { type: 'vibeEvent', sessionId, event: 'turn_failed', ...(summary && { summary }), ...cwd, ...withHints }
  }
  return null
}

export async function runVibeNotifyHook(deps: VibeNotifyHookDeps): Promise<0> {
  try {
    const input = await hookInput(deps.stdin)
    if (!input || !deps.acts()) return 0
    const message = vibeNotificationMessage(input, readOwnVibeHints(deps.env))
    if (!message) return 0
    const tell = deps.tell ?? tellDevices
    await tell(deps.dataDir, message)
  } catch {
    return 0
  }
  return 0
}

export async function runVibeSessionEnd(deps: VibeNotifyHookDeps): Promise<0> {
  try {
    const input = await hookInput(deps.stdin)
    if (!input || !deps.acts()) return 0
    if (input.parent_session_id !== undefined && input.parent_session_id !== null) return 0
    const sessionId = input.session_id
    if (typeof sessionId !== 'string' || !NOTICE_SESSION.test(sessionId)) return 0
    const tell = deps.tell ?? tellDevices
    await tell(deps.dataDir, { type: 'vibeEvent', sessionId, event: 'turn_completed', ...cwdField(input.cwd) })
  } catch {
    return 0
  }
  return 0
}

export interface VibeCommandDeps {
  dataDir: string
  platform: NodeJS.Platform
  vibeHome: string
  installed(): boolean
  harnessCommand?: string
  stdin: AsyncIterable<Buffer | string>
  tell?: (dataDir: string, message: { type: string } & Record<string, unknown>) => Promise<boolean>
  env?: NodeJS.ProcessEnv
  out(line: string): void
  err(line: string): void
}

export async function runVibeCommand(verb: string, json: boolean, deps: VibeCommandDeps): Promise<number> {
  const supported = deps.platform === 'darwin' || deps.platform === 'linux' || deps.platform === 'win32'
  switch (verb) {
    case 'status': {
      const hooksInstalled = vibeHooksInstalled(deps.vibeHome)
      const skillInstalled = ownSkillIn(deps.vibeHome)
      const disabled = vibeDisabled(deps.dataDir)
      const status = {
        supported,
        installed: deps.installed(),
        enabled: !disabled && hooksInstalled && skillInstalled,
        hooksInstalled,
        skillInstalled,
      }
      deps.out(json ? JSON.stringify(status) : JSON.stringify(status, null, 2))
      return 0
    }
    case 'enable': {
      if (!supported) {
        deps.err('The dial reaches Mistral Vibe on macOS, Linux and Windows.')
        return 1
      }
      if (writeRemoved(deps.dataDir, 'vibe', false) !== undefined || setVibeSetupRemoved(deps.dataDir, false) !== undefined) {
        deps.err(SAVE_FAILED)
        return 1
      }
      const skills = skillsFolderOf(deps.vibeHome, true)
      const skillResult = skills !== null ? writeSkill(skills, 'vibe') : 'failed'
      if (skillResult === 'theirs') {
        deps.err('Mistral Vibe already has a skill named dial that Harness did not write; it stays.')
      }
      const hooksResult = mergeVibeHooks(deps.vibeHome, deps.harnessCommand)
      if (!hooksResult.ok) {
        deps.err(hooksResult.error)
        return 1
      }
      if (skillResult === 'failed') {
        deps.err('Could not write the Mistral Vibe skill.')
        return 1
      }
      return 0
    }
    case 'disable': {
      let error = writeRemoved(deps.dataDir, 'vibe', true) === undefined ? undefined : SAVE_FAILED
      if (setVibeSetupRemoved(deps.dataDir, true) !== undefined) error ??= SAVE_FAILED
      const hooksResult = removeVibeHooks(deps.vibeHome)
      if (!hooksResult.ok) error ??= hooksResult.error
      const skills = skillsFolderOf(deps.vibeHome, false)
      if (skills !== null && removeSkill(skills) === 'failed') {
        error ??= 'Could not remove the Mistral Vibe skill.'
      }
      if (error !== undefined) {
        deps.err(error)
        return 1
      }
      return 0
    }
    case 'start':
      return runVibeStart({
        stdin: deps.stdin,
        dataDir: deps.dataDir,
        acts: () => vibeSkillAndHooksOn(deps.dataDir, deps.vibeHome),
        out: deps.out,
        tell: deps.tell,
        env: deps.env,
      })
    case 'notify-hook':
    case 'asked':
      return runVibeNotifyHook({
        stdin: deps.stdin,
        dataDir: deps.dataDir,
        acts: () => !vibeDisabled(deps.dataDir),
        tell: deps.tell,
        env: deps.env,
      })
    case 'session-end':
      return runVibeSessionEnd({
        stdin: deps.stdin,
        dataDir: deps.dataDir,
        acts: () => !vibeDisabled(deps.dataDir),
        tell: deps.tell,
      })
    default:
      return -1
  }
}
