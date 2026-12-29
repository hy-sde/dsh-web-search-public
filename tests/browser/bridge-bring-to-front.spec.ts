/**
 * `Page.bringToFront` is sent raw by CDP clients and would focus the tab's
 * window (on macOS taking the front from the user's app). The bridge maps it
 * to a tab selection RPC instead (oh-my-pi 0c95f11a47).
 */

import { describe, expect, it } from 'vitest'
import { RelayBridge, type RelaySocket } from '../../src/browser/relay/bridge.ts'
import type { TabSnapshot } from '../../src/browser/relay/protocol.ts'

class FakeSocket implements RelaySocket {
  readonly frames: Array<Record<string, unknown>> = []

  send(text: string): void {
    this.frames.push(JSON.parse(text) as Record<string, unknown>)
  }

  close(): void {}

  replies(): Array<{ id: number; error?: { message: string }; result?: unknown }> {
    return this.frames.filter(f => typeof f.id === 'number' && f.method === undefined) as Array<{
      id: number
      error?: { message: string }
      result?: unknown
    }>
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

const snap: TabSnapshot = {
  tabId: 1,
  url: 'https://example.com/1',
  title: 't1',
  active: false,
  windowId: 1,
  pinned: false,
  groupId: -1,
}

describe('relay bridge — Page.bringToFront', () => {
  it('selects the tab through activateTab instead of forwarding a raw bringToFront', async () => {
    const bridge = new RelayBridge({ group: { title: 'dsh', color: 'cyan' } })
    const ext = new FakeSocket()
    bridge.extConnected(ext)
    bridge.extMessage(ext, JSON.stringify({
      t: 'hello',
      userAgent: 'ua',
      browserVersion: 'Chrome/1',
      discardedTabsProtocol: 1,
      tabs: [snap],
      attachedTabIds: [],
    }))
    await flush()

    const cdp = new FakeSocket()
    const conn = bridge.cdpConnected(cdp)
    bridge.cdpMessage(conn, JSON.stringify({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'PAGE1' } }))
    for (const frame of ext.frames) {
      if (frame.t === 'rpc' && frame.op === 'attach') {
        bridge.extMessage(ext, JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: {} }))
      }
    }
    await flush()
    const attachResult = cdp.replies().find(r => r.id === 1)?.result
    if (typeof attachResult !== 'object' || attachResult === null || !('sessionId' in attachResult) || typeof attachResult.sessionId !== 'string') {
      throw new Error('attach did not return a session id')
    }
    const session = attachResult.sessionId

    bridge.cdpMessage(conn, JSON.stringify({ id: 2, sessionId: session, method: 'Page.bringToFront', params: {} }))
    await flush()
    const activate = ext.frames.find(frame => frame.t === 'rpc' && frame.op === 'activateTab')
    expect(activate).toBeDefined()
    if (activate === undefined) return
    expect(activate.tabId).toBe(1)
    const rawForward = ext.frames.find(frame => frame.t === 'rpc' && frame.op === 'send' && frame.method === 'Page.bringToFront')
    expect(rawForward).toBeUndefined()
    bridge.extMessage(ext, JSON.stringify({ t: 'rpcResult', id: activate.id, ok: true, result: {} }))
    await flush()
    expect(cdp.replies().find(r => r.id === 2)?.result).toEqual({})
  })
})
