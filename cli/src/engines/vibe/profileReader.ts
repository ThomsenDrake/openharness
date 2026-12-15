import type { InlineRuntimeContext, InlineRuntimeReader } from '../facets/inlineRuntime.js'
import type { ProfileEvidence, RuntimeModelOption } from '../facets/runtime.js'
import { addOption, record, RUNTIME_EFFORTS, text } from '../kit/runtime.js'

export function createRuntimeProfileReader(): InlineRuntimeReader {
  return {
    engine: 'vibe',
    async models(context: InlineRuntimeContext): Promise<RuntimeModelOption[]> {
      const output: RuntimeModelOption[] = []
      const seen = new Set<string>()
      const model = context.state.model
      if (model) addOption(output, seen, context.session, model, context.state.effort && RUNTIME_EFFORTS.has(context.state.effort) ? context.state.effort : 'auto', model)
      return output
    },
  }
}

export function transcriptEvidence(raw: Record<string, unknown>): ProfileEvidence | null {
  const entry = record(raw.entry)
  const metadata = record(entry?.metadata)
  const model = text(metadata?.active_model) || text(raw.active_model) || text(raw.model)
  const level = text(metadata?.reasoning_effort) || text(raw.reasoning_effort)
  const effort = level && RUNTIME_EFFORTS.has(level) ? level : ''
  if (!model && !effort) return null
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), confirms: true }
}
