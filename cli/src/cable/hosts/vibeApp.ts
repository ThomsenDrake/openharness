import type { HostAdapter, Pane, Place } from './adapter.js'
import { createAppLink, type AppLinkDeps, type AppLinkVerbs } from './appLink.js'
import { APP_BUNDLES, detectHost } from './hostDetect.js'
import { openPath, type OpenTarget } from './open.js'
import { RUN_TIMEOUT_MS } from './orca.js'
import type { Tab } from './tabs.js'
import type { PaneSwitch, TypeResult } from './types.js'
import type { VibeCliTarget } from './vibeSource.js'

export const VIBE_SESSION = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
const VIBE_CLOUD_PROJECT_SESSION = /^cloud:([A-Za-z0-9][A-Za-z0-9-]{0,127})\/([A-Za-z0-9][A-Za-z0-9-]{0,127})$/
const VIBE_CLOUD_AGENT_SESSION = /^cloud:agent:([A-Za-z0-9._-]{1,64})\/([A-Za-z0-9][A-Za-z0-9-]{0,127})\/([A-Za-z0-9][A-Za-z0-9-]{0,127})$/
const VIBE_CLOUD_EXTERNAL_SESSION = /^cloud:ext:([A-Za-z0-9][A-Za-z0-9-]{0,127})$/
export const VIBE_PANE_ID = /^(?:[A-Za-z0-9][A-Za-z0-9-]{0,127}|cloud:(?:[A-Za-z0-9][A-Za-z0-9-]{0,127}\/[A-Za-z0-9][A-Za-z0-9-]{0,127}|agent:[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9][A-Za-z0-9-]{0,127}\/[A-Za-z0-9][A-Za-z0-9-]{0,127}|ext:[A-Za-z0-9][A-Za-z0-9-]{0,127}))$/

export function vibeDeepLinkUrl(paneId: string): string {
  const agent = VIBE_CLOUD_AGENT_SESSION.exec(paneId)
  if (agent) return `lechat://app/managed-agents/${encodeURIComponent(agent[1])}/${encodeURIComponent(agent[2])}/${encodeURIComponent(agent[3])}`
  const project = VIBE_CLOUD_PROJECT_SESSION.exec(paneId)
  if (project) return `lechat://app/code/${encodeURIComponent(project[1])}/${encodeURIComponent(project[2])}`
  const ext = VIBE_CLOUD_EXTERNAL_SESSION.exec(paneId)
  if (ext) return `lechat://app/code/sessions/${encodeURIComponent(ext[1])}`
  return `lechat://code/${paneId}`
}

export function vibePaneKey(sessionId: string): string {
  return `vibe-app:${sessionId}`
}

export function createVibeAppAdapter(
  deps: AppLinkDeps & { log(line: string): void },
): HostAdapter & Required<Pick<HostAdapter, 'canShow' | 'show' | 'paneKey'>> & Pick<AppLinkVerbs, 'canLink'> {
  const openBin = openPath(deps.bin)
  return {
    id: 'vibe',
    tap: 'instead',
    bundle: APP_BUNDLES.vibe,
    paneOf(place: Place): Pane | undefined {
      const session = place.sessionId
      if (place.app !== 'vibe' || place.engine !== 'vibe' || !session || !VIBE_PANE_ID.test(session)) return undefined
      return { adapter: 'vibe', id: session }
    },
    paneKey: (pane) => vibePaneKey(pane.id),
    ...createAppLink(deps, {
      session: VIBE_PANE_ID,
      url: vibeDeepLinkUrl,
      bundle: APP_BUNDLES.vibe,
      async forward() {
        deps.log('[device] open · vibe · fallback')
        if (deps.windows) return deps.windows.app(APP_BUNDLES.vibe)
        return (await deps.run(openBin, ['-b', APP_BUNDLES.vibe], RUN_TIMEOUT_MS)).code === 0
      },
    }),
  }
}

export interface VibeCliActionDeps {
  open(agentId: string, target: OpenTarget): Promise<boolean>
  adapters: readonly HostAdapter[]
  tabsOpen(): boolean
  selectTab(tab: Tab, raise: boolean): boolean
  noteMove(): void
}

const DESKTOP_OR_TAB_ADAPTERS: ReadonlySet<string> = new Set(['vibe', 'claude', 'codex', 'tabs'])

export function createVibeCliActions(deps: VibeCliActionDeps): {
  focusCli(target: VibeCliTarget, agentId: string): Promise<boolean>
  canShowCli(target: VibeCliTarget): boolean
  showCli(target: VibeCliTarget, agentId: string): Promise<PaneSwitch>
  canTypeCli(target: VibeCliTarget): boolean
  pinsCli(target: VibeCliTarget): boolean
  typeCli(target: VibeCliTarget, text: string, atPrompt: () => boolean, sessionId?: string): Promise<TypeResult>
  paneFromHints(hints: Readonly<Record<string, string>>, pid: number, app: string, ptyOwner?: string): Pane | undefined
} {
  const adapterFor = (pane: Pane | undefined): HostAdapter | undefined =>
    pane ? deps.adapters.find((adapter) => adapter.id === pane.adapter) : undefined
  const typingAdapter = (target: VibeCliTarget): HostAdapter | undefined => {
    const pane = target.pane
    if (!pane || pane.held) return undefined
    const adapter = adapterFor(pane)
    return adapter?.type && (adapter.canType?.(pane) ?? true) ? adapter : undefined
  }
  return {
    async focusCli(target, agentId) {
      deps.noteMove()
      const bundle = Object.hasOwn(APP_BUNDLES, target.app) ? APP_BUNDLES[target.app] : undefined
      if (target.tab && deps.tabsOpen()) {
        const selected = deps.selectTab(target.tab, true)
        if (target.pane && target.pane.adapter !== 'tabs') {
          const opened = await deps.open(agentId, { ...(bundle && { bundle }), pane: target.pane })
          return opened || selected
        }
        return selected || (bundle ? deps.open(agentId, { bundle }) : false)
      }
      return deps.open(agentId, { ...(bundle && { bundle }), ...(target.pane && { pane: target.pane }) })
    },
    canShowCli(target) {
      const adapter = adapterFor(target.pane)
      if (target.pane && adapter?.canShow?.(target.pane)) return true
      return Boolean(target.tab && deps.tabsOpen())
    },
    async showCli(target, agentId) {
      if (target.tab && deps.tabsOpen()) deps.selectTab(target.tab, false)
      const adapter = adapterFor(target.pane)
      if (target.pane && target.pane.adapter !== 'tabs' && adapter?.show) return adapter.show(target.pane, agentId)
      return target.tab && deps.tabsOpen() ? 'ok' : 'failed'
    },
    canTypeCli(target) {
      return typingAdapter(target) !== undefined
    },
    pinsCli(target) {
      return Boolean(typingAdapter(target)?.pins)
    },
    async typeCli(target, text, atPrompt, sessionId) {
      const adapter = typingAdapter(target)
      if (!adapter?.type || !target.pane) return false
      return adapter.type(target.pane, text, 'vibe', atPrompt, ...(sessionId ? [sessionId] : []))
    },
    paneFromHints(hints, pid, app, ptyOwner) {
      const place: Place = {
        app,
        host: detectHost({ ...hints }),
        hints,
        engine: 'vibe',
        pid,
        ...(ptyOwner !== undefined && { ptyOwner }),
      }
      for (const adapter of deps.adapters) {
        if (DESKTOP_OR_TAB_ADAPTERS.has(adapter.id)) continue
        const pane = adapter.paneOf(place)
        if (pane) return pane
      }
      return undefined
    },
  }
}
