import { describe, expect, it, vi } from 'vitest'
import { APP_BUNDLES } from './hostDetect.js'
import { createVibeAppAdapter, createVibeCliActions, vibePaneKey } from './vibeApp.js'

describe('createVibeAppAdapter', () => {
  it('opens Vibe Desktop sessions via lechat://code/<id> and falls back to raising ai.mistral.lechat.desktop', async () => {
    const runs: Array<[string, readonly string[]]> = []
    const logs: string[] = []
    let failFirst = false
    const adapter = createVibeAppAdapter({
      platform: 'darwin',
      onPath: () => null,
      inFront: () => true,
      log: (line) => logs.push(line),
      run: async (bin, args) => {
        runs.push([bin, args])
        if (failFirst) {
          failFirst = false
          return { code: 1, stdout: '' }
        }
        return { code: 0, stdout: '' }
      },
    })

    const id = 'b3eaf16a-e751-3066-ea4b-e37c803e55fa'
    expect(adapter.id).toBe('vibe')
    expect(adapter.bundle).toBe(APP_BUNDLES.vibe)
    expect(adapter.paneOf({ app: 'vibe', host: 'vibe', hints: {}, engine: 'vibe', sessionId: id })).toEqual({ adapter: 'vibe', id })
    expect(adapter.paneOf({ app: 'ghostty', host: 'ghostty', hints: {}, engine: 'vibe', sessionId: id })).toBeUndefined()
    expect(adapter.paneOf({ app: 'vibe', host: 'vibe', hints: {}, engine: 'vibe', sessionId: '../bad' })).toBeUndefined()
    expect(adapter.paneKey({ adapter: 'vibe', id })).toBe(vibePaneKey(id))

    expect(await adapter.focus({ adapter: 'vibe', id })).toBe(true)
    expect(runs).toEqual([['/usr/bin/open', ['-b', 'ai.mistral.lechat.desktop', `lechat://code/${id}`]]])

    runs.length = 0
    failFirst = true
    expect(await adapter.focus({ adapter: 'vibe', id })).toBe(true)
    expect(runs).toEqual([
      ['/usr/bin/open', ['-b', 'ai.mistral.lechat.desktop', `lechat://code/${id}`]],
      ['/usr/bin/open', ['-b', 'ai.mistral.lechat.desktop']],
    ])
    expect(logs).toContain('[device] open · vibe · fallback')
    expect(adapter.canShow({ adapter: 'vibe', id })).toBe(true)
    expect(await adapter.show({ adapter: 'vibe', id }, 'obs:vibe:1')).toBe('ok')

    // Cloud Vibe Desktop deep links (project session, managed agent session, external session fallback).
    runs.length = 0
    const cloudId = 'cloud:proj-1/01a27a0e-f724-753e-bcc9-f6c41c10b6ce'
    expect(adapter.paneOf({ app: 'vibe', host: 'vibe', hints: {}, engine: 'vibe', sessionId: cloudId })).toEqual({ adapter: 'vibe', id: cloudId })
    expect(await adapter.focus({ adapter: 'vibe', id: cloudId })).toBe(true)
    expect(runs).toEqual([['/usr/bin/open', ['-b', 'ai.mistral.lechat.desktop', 'lechat://app/code/proj-1/01a27a0e-f724-753e-bcc9-f6c41c10b6ce']]])

    runs.length = 0
    const agentCloudId = 'cloud:agent:vibe-bot/proj-1/01a27a0e-f724-753e-bcc9-f6c41c10b6ce'
    expect(await adapter.focus({ adapter: 'vibe', id: agentCloudId })).toBe(true)
    expect(runs).toEqual([['/usr/bin/open', ['-b', 'ai.mistral.lechat.desktop', 'lechat://app/managed-agents/vibe-bot/proj-1/01a27a0e-f724-753e-bcc9-f6c41c10b6ce']]])

    runs.length = 0
    const extCloudId = 'cloud:ext:01a27a0e-f3eb-7122-95fd-7493392731b5'
    expect(await adapter.focus({ adapter: 'vibe', id: extCloudId })).toBe(true)
    expect(runs).toEqual([['/usr/bin/open', ['-b', 'ai.mistral.lechat.desktop', 'lechat://app/code/sessions/01a27a0e-f3eb-7122-95fd-7493392731b5']]])

    expect(adapter.paneOf({ app: 'vibe', host: 'vibe', hints: {}, engine: 'vibe', sessionId: 'cloud:../bad/id' })).toBeUndefined()
  })
})

describe('createVibeCliActions', () => {
  it('focuses, shows, types through capable adapters, and resolves panes from hook hints', async () => {
    const open = vi.fn(async () => true)
    const selectTab = vi.fn(() => true)
    const noteMove = vi.fn()
    const type = vi.fn(async () => true as const)
    const paneAdapter = {
      id: 'rex',
      tap: 'before' as const,
      pins: true as const,
      paneOf: (place: { hints: Readonly<Record<string, string>>; pid?: number }) =>
        place.hints.REX_SESSION && place.hints.REX_BLOCK && place.pid
          ? { adapter: 'rex', id: `${place.hints.REX_SESSION}/${place.hints.REX_BLOCK}/${place.pid}` }
          : undefined,
      canFocus: () => true,
      focus: vi.fn(async () => true),
      canShow: () => true,
      show: vi.fn(async () => 'ok' as const),
      canType: () => true,
      type,
    }
    const actions = createVibeCliActions({
      open,
      adapters: [paneAdapter],
      tabsOpen: () => true,
      selectTab,
      noteMove,
    })

    const tabTarget = { pid: 100, app: 'ghostty', host: 'ghostty', tab: { app: 'ghostty' as const, tty: 'ttys001' } }
    expect(actions.canShowCli(tabTarget)).toBe(true)
    expect(actions.canTypeCli(tabTarget)).toBe(false)
    expect(await actions.focusCli(tabTarget, 'obs:vibe:1')).toBe(true)
    expect(selectTab).toHaveBeenCalledWith(tabTarget.tab, true)
    expect(await actions.showCli(tabTarget, 'obs:vibe:1')).toBe('ok')
    expect(selectTab).toHaveBeenCalledWith(tabTarget.tab, false)

    const rexTarget = { pid: 101, app: 'rex', host: 'rex', pane: { adapter: 'rex', id: 'session:a/block:b/101' } }
    expect(actions.canShowCli(rexTarget)).toBe(true)
    expect(actions.canTypeCli(rexTarget)).toBe(true)
    expect(actions.pinsCli(rexTarget)).toBe(true)
    expect(await actions.typeCli(rexTarget, 'run tests', () => true, 'sess-1')).toBe(true)
    expect(type).toHaveBeenCalledWith(rexTarget.pane, 'run tests', 'vibe', expect.any(Function), 'sess-1')
    expect(await actions.focusCli(rexTarget, 'obs:vibe:2')).toBe(true)
    expect(open).toHaveBeenCalledWith('obs:vibe:2', { bundle: APP_BUNDLES.rex, pane: rexTarget.pane })
    expect(await actions.showCli(rexTarget, 'obs:vibe:2')).toBe('ok')
    expect(paneAdapter.show).toHaveBeenCalledWith(rexTarget.pane, 'obs:vibe:2')
    expect(actions.paneFromHints({ REX_SESSION: 'session:a', REX_BLOCK: 'block:b' }, 101, 'rex', 'rex')).toEqual({
      adapter: 'rex',
      id: 'session:a/block:b/101',
    })
    expect(noteMove).toHaveBeenCalled()
  })
})
