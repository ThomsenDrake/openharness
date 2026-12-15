import type { EngineNormalizer } from '../types.js'
import type { LastTurnText, LiveEvent, SessionEvent } from '../../lib/normalize.js'

type JsonObject = Record<string, unknown>

const MAX_OUTPUT = 2_000

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parse(line: string): JsonObject | null {
  try { return object(JSON.parse(line)) } catch { return null }
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n…[truncated]` : value
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      const p = object(part)
      return p && (p.type === 'text' || p.type === undefined) ? str(p.text) : ''
    })
    .filter(Boolean)
    .join('')
}

export class VibeNormalizer implements EngineNormalizer {
  private open = false
  private toolNames = new Map<string, string>()

  constructor(private readonly mode: 'live' | 'replay') {}

  get turnOpen(): boolean { return this.open }

  closeTurn(): void { this.open = false }

  ingest(line: string): LiveEvent[] {
    const raw = parse(line)
    if (!raw) return []

    const role = str(raw.role)
    if (role === 'user') return this.userMessage(raw)
    if (role === 'assistant') return this.assistantMessage(raw)
    if (role === 'tool') return this.toolMessage(raw)

    if (this.mode === 'replay' && isUnifiedSummary(raw)) {
      return summaryEvents(raw)
    }
    return []
  }

  finishReplay(): LiveEvent[] {
    return this.mode === 'replay' ? [{ type: 'done', payload: { result: 'success' } }] : []
  }

  private userMessage(raw: JsonObject): LiveEvent[] {
    const text = extractText(raw.content).trim()
    if (!text) return []
    if (this.mode === 'replay') return [{ type: 'user_message', payload: { content: text } }]
    const events: LiveEvent[] = []
    if (this.open) events.push({ type: 'turn_ended', payload: {} })
    this.open = true
    events.push({ type: 'turn_started', payload: { userMessage: text } })
    return events
  }

  private assistantMessage(raw: JsonObject): LiveEvent[] {
    const events: LiveEvent[] = []
    const text = extractText(raw.content)
    if (text) events.push({ type: 'text_delta', payload: { content: text } })
    const toolCalls = Array.isArray(raw.tool_calls) ? raw.tool_calls : []
    for (const call of toolCalls) {
      const c = object(call)
      if (!c) continue
      const fn = object(c.function)
      const id = str(c.id) || `vibe-tool-${this.toolNames.size + 1}`
      const tool = str(fn?.name) || str(c.name) || 'tool'
      let input: unknown = fn?.arguments ?? c.arguments ?? {}
      if (typeof input === 'string') {
        try { input = JSON.parse(input) } catch { input = { raw: input } }
      }
      this.toolNames.set(id, tool)
      events.push({ type: 'tool_start', payload: { id, tool, input } })
    }
    if (this.mode === 'live' && this.open && toolCalls.length === 0) {
      this.open = false
      events.push({ type: 'turn_ended', payload: {} })
    }
    return events
  }

  private toolMessage(raw: JsonObject): LiveEvent[] {
    const id = str(raw.tool_call_id) || str(raw.id)
    if (!id) return []
    const tool = this.toolNames.get(id) || str(raw.name) || 'tool'
    this.toolNames.delete(id)
    const output = extractText(raw.content)
    const isError = raw.is_error === true || raw.isError === true
    const first = output.split('\n').map((l) => l.trim()).find(Boolean) ?? ''
    const summary = isError ? (first ? `${tool} failed: ${first}` : `${tool} failed`) : (first || `${tool} completed`)
    return [{ type: 'tool_end', payload: { id, tool, output: clip(output, MAX_OUTPUT), isError, summary } }]
  }
}

function isUnifiedSummary(raw: JsonObject): boolean {
  return typeof raw.summary_version === 'number' && object(raw.entry) !== null
}

function summaryEvents(raw: JsonObject): LiveEvent[] {
  const entry = object(raw.entry)
  const session = object(entry?.session)
  const preview = str(session?.preview).trim()
  const title = str(session?.title).trim()
  const events: LiveEvent[] = []
  if (title) events.push({ type: 'user_message', payload: { content: title } })
  if (preview && preview !== title) events.push({ type: 'text_delta', payload: { content: preview } })
  return events
}

function parseWholeIfJson(rawLines: string[]): JsonObject | null {
  const joined = rawLines.join('\n').trim()
  if (!joined.startsWith('{') || !joined.endsWith('}')) return null
  return parse(joined)
}

export function vibeMessagesToEvents(rawLines: string[]): SessionEvent[] {
  const whole = rawLines.length > 1 ? parseWholeIfJson(rawLines) : null
  if (whole && isUnifiedSummary(whole)) {
    return [...summaryEvents(whole) as SessionEvent[], { type: 'done', payload: { result: 'success' } }]
  }
  const normalizer = new VibeNormalizer('replay')
  const events: SessionEvent[] = []
  for (const line of rawLines) events.push(...normalizer.ingest(line) as SessionEvent[])
  events.push(...normalizer.finishReplay() as SessionEvent[])
  return events
}

export function lastVibeTurnText(rawLines: string[]): LastTurnText | null {
  const whole = parseWholeIfJson(rawLines)
  if (whole && isUnifiedSummary(whole)) {
    const entry = object(whole.entry)
    const session = object(entry?.session)
    const title = str(session?.title).trim()
    const preview = str(session?.preview).trim()
    return preview ? { userMessage: title, assistantText: preview } : null
  }
  let userMessage = ''
  let assistantText = ''
  for (const line of rawLines) {
    const raw = parse(line)
    if (!raw) continue
    const role = str(raw.role)
    if (role === 'user') {
      const text = extractText(raw.content).trim()
      if (text) { userMessage = text; assistantText = '' }
    } else if (role === 'assistant') {
      const text = extractText(raw.content).trim()
      if (text) assistantText += `${assistantText ? '\n\n' : ''}${text}`
    }
  }
  return assistantText ? { userMessage, assistantText } : null
}

export function windowVibeLines(
  rawLines: string[],
  opts: { limit: number; before?: string },
): { window: string[]; hasMore: boolean; oldestCursor: string | null; staleCursor?: boolean } {
  let endIndex = rawLines.length
  if (opts.before) {
    const match = /^vibe:(\d+)$/.exec(opts.before)
    if (!match) return { window: [], hasMore: false, oldestCursor: null, staleCursor: true }
    endIndex = Number(match[1])
    if (!Number.isSafeInteger(endIndex) || endIndex < 0 || endIndex > rawLines.length) {
      return { window: [], hasMore: false, oldestCursor: null, staleCursor: true }
    }
  }

  let start = Math.max(0, endIndex - opts.limit)
  while (start > 0) {
    const raw = parse(rawLines[start])
    if (raw && str(raw.role) === 'user') break
    start--
  }
  return {
    window: rawLines.slice(start, endIndex),
    hasMore: start > 0,
    oldestCursor: `vibe:${start}`,
  }
}
