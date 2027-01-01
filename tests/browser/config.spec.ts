/**
 * Live browser configuration: the volatile schema exposed to the Host
 * settings form, its normalization into the service shape, and the
 * loader/volatile-update path that reconfigures the running service.
 */

import { Context } from '@deepseek-ai/cordis'
import { mountFiber } from '../mount.ts'
import { describe, expect, it } from 'vitest'
import Browser, { readBrowserConfig, type Config } from '../../src/browser/index.ts'

function volatile<T>(get: () => T): { get(): T } {
  return { get }
}

describe('browser Config schema', () => {
  it('parses defaults into volatile references with nested viewport and patch fields', () => {
    const config = Browser.Config({})
    expect(config.browserPath.get()).toBe('')
    expect(config.usePatch.get()).toBe(false)
    expect(config.headless.get()).toBe(true)
    expect(config.patchOptions.proxy.get()).toBe('')
    expect(config.patchOptions.channel.get()).toBe('')
    expect(config.viewport.width.get()).toBe(1365)
    expect(config.viewport.height.get()).toBe(768)
    expect(config.viewport.deviceScaleFactor.get()).toBe(1.25)
    expect(config.relayUrl.get()).toBe('http://127.0.0.1:9224')
    expect(config.relayToken.get()).toBe('')
    expect(config.timeoutMs.get()).toBe(30_000)
  })

  it('reads normalized plain values and drops empty optional fields', () => {
    const config = Browser.Config({
      browserPath: '  /opt/chrome  ',
      usePatch: true,
      patchOptions: { proxy: '  http://proxy.test:8080  ', channel: '  chrome  ' },
      relayToken: 'secret',
      relayUrl: 'http://127.0.0.1:9333/',
      viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
    })
    const plain = readBrowserConfig(config)
    expect(plain).toMatchObject({
      browserPath: '/opt/chrome',
      usePatch: true,
      patchOptions: { proxy: 'http://proxy.test:8080', channel: 'chrome' },
      viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
      relayUrl: 'http://127.0.0.1:9333',
      relayToken: 'secret',
    })
    const empties = readBrowserConfig(Browser.Config({ browserPath: '  ', patchOptions: { proxy: ' ', channel: '' }, relayToken: '' }))
    expect(empties.browserPath).toBeUndefined()
    expect(empties.patchOptions).toEqual({})
    expect(empties.relayToken).toBeUndefined()
  })

  it('rejects invalid config values through the schema and read path', () => {
    expect(() => Browser.Config({ viewport: { width: 0 } })).toThrow()
    expect(() => Browser.Config({ timeoutMs: 999 })).toThrow()
    expect(() => readBrowserConfig(Browser.Config({ relayUrl: 'not-a-url' }))).toThrow(/relayUrl/)
  })
})

describe('browser apply live configuration', () => {
  it('reconfigures the running service on loader/volatile-update', async () => {
    const state = { usePatch: false, relayUrl: 'http://127.0.0.1:9224/' }
    const config: Config = {
      browserPath: volatile(() => ''),
      usePatch: volatile(() => state.usePatch),
      patchOptions: { proxy: volatile(() => ''), channel: volatile(() => '') },
      headless: volatile(() => true),
      viewport: { width: volatile(() => 1365), height: volatile(() => 768), deviceScaleFactor: volatile(() => 1.25) },
      relayUrl: volatile(() => state.relayUrl),
      relayToken: volatile(() => ''),
      timeoutMs: volatile(() => 30_000),
    }
    const ctx = new Context()
    const { fiber } = await mountFiber(ctx, { name: 'browser', apply: (pluginCtx) => Browser.apply(pluginCtx, config) })
    try {
      expect(ctx.browser.resolveKind({}).kind).toBe('launch')
      expect(ctx.browser.relayEndpoint()).toBe('http://127.0.0.1:9224')
      state.usePatch = true
      fiber.ctx.emit('loader/volatile-update', [['usePatch']])
      expect(ctx.browser.resolveKind({}).kind).toBe('patch')
      state.relayUrl = 'http://127.0.0.1:9333/'
      fiber.ctx.emit('loader/volatile-update', [['relayUrl']])
      expect(ctx.browser.relayEndpoint()).toBe('http://127.0.0.1:9333')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('ignores an invalid live update and keeps the running configuration', async () => {
    const state = { relayUrl: 'http://127.0.0.1:9224' }
    const config: Config = {
      browserPath: volatile(() => ''),
      usePatch: volatile(() => false),
      patchOptions: { proxy: volatile(() => ''), channel: volatile(() => '') },
      headless: volatile(() => true),
      viewport: { width: volatile(() => 1365), height: volatile(() => 768), deviceScaleFactor: volatile(() => 1.25) },
      relayUrl: volatile(() => state.relayUrl),
      relayToken: volatile(() => ''),
      timeoutMs: volatile(() => 30_000),
    }
    const ctx = new Context()
    const { fiber } = await mountFiber(ctx, { name: 'browser', apply: (pluginCtx) => Browser.apply(pluginCtx, config) })
    try {
      state.relayUrl = 'not-a-url'
      fiber.ctx.emit('loader/volatile-update', [['relayUrl']])
      expect(ctx.browser.relayEndpoint()).toBe('http://127.0.0.1:9224')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
