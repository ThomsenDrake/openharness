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
  })
})

describe('createVibeCliActions', () => {
  it('focuses and shows terminal tabs and multiplexer panes', async () => {
    const open = vi.fn(async () => true)
    const selectTab = vi.fn(() => true)
    const noteMove = vi.fn()
    const paneAdapter = {
      id: 'tmux',
      tap: 'before' as const,
      paneOf: () => undefined,
      canFocus: () => true,
      focus: vi.fn(async () => true),
      canShow: () => true,
      show: vi.fn(async () => 'ok' as const),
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
    expect(await actions.focusCli(tabTarget, 'obs:vibe:1')).toBe(true)
    expect(selectTab).toHaveBeenCalledWith(tabTarget.tab, true)
    expect(await actions.showCli(tabTarget, 'obs:vibe:1')).toBe('ok')
    expect(selectTab).toHaveBeenCalledWith(tabTarget.tab, false)

    const muxTarget = { pid: 101, app: 'ghostty', host: 'tmux', pane: { adapter: 'tmux', id: '%1' } }
    expect(actions.canShowCli(muxTarget)).toBe(true)
    expect(await actions.focusCli(muxTarget, 'obs:vibe:2')).toBe(true)
    expect(open).toHaveBeenCalledWith('obs:vibe:2', { bundle: APP_BUNDLES.ghostty, pane: muxTarget.pane })
    expect(await actions.showCli(muxTarget, 'obs:vibe:2')).toBe('ok')
    expect(paneAdapter.show).toHaveBeenCalledWith(muxTarget.pane, 'obs:vibe:2')
    expect(noteMove).toHaveBeenCalled()
  })
})
