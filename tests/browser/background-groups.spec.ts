/**
 * The sideloaded relay extension groups only tabs in normal windows. Sign-in
 * and checkout popups close themselves, and a saved relay group would remain
 * in Chrome's bookmarks bar. Executes the shipped background asset against a
 * minimal Chrome mock so the extension and relay asset stay exercised together.
 */

import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

interface GroupCall {
  tabIds: number[]
  groupId?: number
}

interface GroupResult {
  grouped: Record<string, number>
}

type RunRpc = (message: Record<string, unknown>, socket: unknown) => Promise<GroupResult>

interface BackgroundSandbox extends Record<string, unknown> {
  __runRpc?: RunRpc
}

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 3
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | undefined
  onmessage: ((event: { data: string }) => void) | undefined
  onclose: (() => void) | undefined
  onerror: (() => void) | undefined

  constructor(readonly url: string) {}

  send(): void {
    // Nothing listens to outgoing frames in this test.
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED
  }
}

function createChromeMock(): {
  chrome: Record<string, unknown>
  groupCalls: GroupCall[]
  updateCalls: Array<{ id: number; props: Record<string, unknown> }>
} {
  const tabs = new Map<number, { id: number; windowId: number; pinned: boolean }>([
    [1, { id: 1, windowId: 1, pinned: false }],
    [2, { id: 2, windowId: 2, pinned: false }],
    [3, { id: 3, windowId: 1, pinned: false }],
  ])
  const windows = new Map<number, { id: number; type: 'normal' | 'popup' }>([
    [1, { id: 1, type: 'normal' }],
    [2, { id: 2, type: 'popup' }],
  ])
  const groupCalls: GroupCall[] = []
  const updateCalls: Array<{ id: number; props: Record<string, unknown> }> = []
  const noop = (): void => {}
  const chrome: Record<string, unknown> = {
    storage: {
      local: { get: async () => ({}), set: async () => undefined },
      session: { get: async () => ({}), set: async () => undefined },
      onChanged: { addListener: noop },
    },
    tabs: {
      get: async (tabId: number) => {
        const tab = tabs.get(tabId)
        if (tab === undefined) throw new Error(`tab ${tabId} is gone`)
        return tab
      },
      query: async () => [],
      group: async (options: GroupCall) => {
        groupCalls.push(options)
        return 42
      },
      ungroup: async () => undefined,
      remove: async () => undefined,
      create: async () => ({ ...tabs.get(1) }),
      update: async () => undefined,
      onCreated: { addListener: noop },
      onUpdated: { addListener: noop },
      onActivated: { addListener: noop },
      onRemoved: { addListener: noop },
    },
    windows: {
      get: async (windowId: number) => {
        const window = windows.get(windowId)
        if (window === undefined) throw new Error(`window ${windowId} is gone`)
        return window
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async () => [],
      get: async () => null,
      update: async (id: number, props: Record<string, unknown>) => {
        updateCalls.push({ id, props })
      },
    },
    debugger: {
      getTargets: async () => [],
      attach: async () => undefined,
      detach: async () => undefined,
      sendCommand: async () => ({}),
      onEvent: { addListener: noop },
      onDetach: { addListener: noop },
    },
    scripting: { executeScript: async () => [] },
    alarms: { create: noop, onAlarm: { addListener: noop } },
    action: {
      onClicked: { addListener: noop },
      setBadgeText: async () => undefined,
      setBadgeBackgroundColor: async () => undefined,
    },
    runtime: {
      id: 'dsh-test-extension',
      getURL: (path: string) => `chrome-extension://dsh-test-extension/${path}`,
      openOptionsPage: async () => undefined,
      onInstalled: { addListener: noop },
      onStartup: { addListener: noop },
    },
  }
  return { chrome, groupCalls, updateCalls }
}

async function loadRunRpc(): Promise<{ runRpc: RunRpc; groupCalls: GroupCall[]; updateCalls: Array<{ id: number; props: Record<string, unknown> }> }> {
  const source = await readFile(new URL('../../src/browser/assets/background.js.txt', import.meta.url), 'utf8')
  const { chrome, groupCalls, updateCalls } = createChromeMock()
  const sandbox: BackgroundSandbox = {
    chrome,
    WebSocket: FakeWebSocket,
    crypto: { randomUUID: () => 'test-browser-session' },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  runInNewContext(`${source}\n;globalThis.__runRpc = runRpc;`, sandbox)
  const runRpc = sandbox.__runRpc
  if (typeof runRpc !== 'function') throw new Error('background asset did not expose runRpc')
  return { runRpc, groupCalls, updateCalls }
}

describe('relay extension tab grouping', () => {
  it('skips popup-window tabs while grouping normal-window tabs', async () => {
    const { runRpc, groupCalls, updateCalls } = await loadRunRpc()
    const result = await runRpc(
      { op: 'group', tabIds: [2, 1, 3], title: 'DSH Browser', color: 'cyan' },
      new FakeWebSocket('ws://127.0.0.1:9224/ext'),
    )

    expect(groupCalls).toEqual([{ tabIds: [1, 3] }])
    expect(result.grouped).toEqual({ '1': 42, '3': 42 })
    expect(updateCalls).toEqual([{ id: 42, props: { title: 'DSH Browser', color: 'cyan' } }])
  })
})
