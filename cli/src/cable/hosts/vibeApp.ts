import type { HostAdapter, Pane, Place } from './adapter.js'
import { createAppLink, type AppLinkDeps, type AppLinkVerbs } from './appLink.js'
import { APP_BUNDLES } from './hostDetect.js'
import { openPath, type OpenTarget } from './open.js'
import { RUN_TIMEOUT_MS } from './orca.js'
import type { Tab } from './tabs.js'
import type { PaneSwitch } from './types.js'
import type { VibeCliTarget } from './vibeSource.js'

export const VIBE_SESSION = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/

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
      if (place.app !== 'vibe' || place.engine !== 'vibe' || !session || !VIBE_SESSION.test(session)) return undefined
      return { adapter: 'vibe', id: session }
    },
    paneKey: (pane) => vibePaneKey(pane.id),
    ...createAppLink(deps, {
      session: VIBE_SESSION,
      url: (session) => `lechat://code/${session}`,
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

export function createVibeCliActions(deps: VibeCliActionDeps): {
  focusCli(target: VibeCliTarget, agentId: string): Promise<boolean>
  canShowCli(target: VibeCliTarget): boolean
  showCli(target: VibeCliTarget, agentId: string): Promise<PaneSwitch>
} {
  const adapterFor = (pane: Pane | undefined): HostAdapter | undefined =>
    pane ? deps.adapters.find((adapter) => adapter.id === pane.adapter) : undefined
  return {
    async focusCli(target, agentId) {
      deps.noteMove()
      const bundle = Object.hasOwn(APP_BUNDLES, target.app) ? APP_BUNDLES[target.app] : undefined
      if (target.tab && deps.tabsOpen()) {
        const selected = deps.selectTab(target.tab, true)
        if (target.pane) {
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
      if (target.pane && adapter?.show) return adapter.show(target.pane, agentId)
      return target.tab && deps.tabsOpen() ? 'ok' : 'failed'
    },
  }
}
