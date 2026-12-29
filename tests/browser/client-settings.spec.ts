/**
 * Pure helpers for the browser management page: draft validation, nested
 * ConfigForm path operations, and override reset paths.
 */

import { describe, expect, it } from 'vitest'
import {
  BROWSER_DEFAULT_CONFIG,
  buildBrowserOps,
  overriddenBrowserPaths,
  toBrowserDraft,
  validateBrowserDraft,
} from '../../src/client/browser-settings-page.tsx'
import { apply as applyClient, inject as clientInject } from '../../src/client/index.ts'
import { fetchPatchrightSetupStatus, runPatchrightSetup } from '../../src/client/browser-patchright-setup.ts'

describe('browser settings page helpers', () => {
  it('round-trips defaults through the editable draft', () => {
    const draft = toBrowserDraft(BROWSER_DEFAULT_CONFIG)
    expect(validateBrowserDraft(draft)).toEqual({ errors: {}, values: BROWSER_DEFAULT_CONFIG })
  })

  it('validates nested numeric, proxy, relay, and timeout fields', () => {
    const draft = toBrowserDraft({
      ...BROWSER_DEFAULT_CONFIG,
      viewport: { width: 0, height: 768, deviceScaleFactor: 0 },
      patchOptions: { proxy: 'not-a-proxy', channel: '' },
      relayUrl: 'ftp://relay.test',
      timeoutMs: 999,
    })
    const result = validateBrowserDraft(draft)
    expect(result.values).toBeUndefined()
    expect(result.errors).toMatchObject({
      width: expect.any(String),
      deviceScaleFactor: expect.any(String),
      proxy: expect.any(String),
      relayUrl: expect.any(String),
      timeoutMs: expect.any(String),
    })
    expect(validateBrowserDraft(toBrowserDraft({
      ...BROWSER_DEFAULT_CONFIG,
      relayUrl: '',
    })).errors.relayUrl).toBeDefined()
  })

  it('builds path ops only for changed fields, including nested config paths', () => {
    const current = toBrowserDraft(BROWSER_DEFAULT_CONFIG)
    const values = {
      ...BROWSER_DEFAULT_CONFIG,
      usePatch: true,
      viewport: { ...BROWSER_DEFAULT_CONFIG.viewport, width: 1440 },
      patchOptions: { proxy: 'http://proxy.test:8080', channel: 'chrome' },
    }
    const parsed = validateBrowserDraft({
      ...current,
      usePatch: true,
      width: '1440',
      proxy: 'http://proxy.test:8080',
      channel: 'chrome',
    })
    expect(parsed.errors).toEqual({})
    expect(parsed.values).toEqual(values)
    expect(buildBrowserOps(parsed.values!, BROWSER_DEFAULT_CONFIG)).toEqual([
      { op: 'set', path: ['usePatch'], value: true },
      { op: 'set', path: ['patchOptions', 'proxy'], value: 'http://proxy.test:8080' },
      { op: 'set', path: ['patchOptions', 'channel'], value: 'chrome' },
      { op: 'set', path: ['viewport', 'width'], value: 1440 },
    ])
  })

  it('collects nested user override paths for reset', () => {
    expect(overriddenBrowserPaths({
      viewport: { width: 1440 },
      patchOptions: { proxy: 'http://proxy.test:8080' },
      relayToken: 'secret',
    })).toEqual([
      ['patchOptions', 'proxy'],
      ['viewport', 'width'],
      ['relayToken'],
    ])
    expect(overriddenBrowserPaths(undefined)).toEqual([])
  })

  it('registers the settings section against the browser config form', () => {
    expect(clientInject).toEqual(['slots', 'configForms'])
    const calls: string[] = []
    const form = {
      getSnapshot: () => ({ status: 'loading' as const, value: undefined, base: undefined, user: undefined, revision: undefined, writable: false }),
      subscribe: () => () => undefined,
      mutate: async () => true,
    }
    applyClient({
      configForms: {
        get: (entryId: string) => {
          calls.push(`form:${entryId}`)
          return form as never
        },
      },
      slots: {
        inject: (name, callback) => {
          calls.push(`inject:${name}`)
          return callback()
        },
        register: (options) => {
          calls.push(`register:${options.name}:${options.id}`)
          return () => undefined
        },
      },
      effect: (fn) => fn(),
    })
    expect(calls).toEqual([
      'form:search-proxy',
      'inject:settings.section',
      'register:settings.section:search-proxy',
      'form:browser',
      'inject:settings.section',
      'register:settings.section:browser',
    ])
  })
})

describe('patchright setup client helpers', () => {
  it('calls the page-relative setup route for status and install', async () => {
    const target = globalThis as unknown as {
      fetch: typeof fetch
      document?: { baseURI: string }
    }
    const originalFetch = target.fetch
    const originalDocument = target.document
    const calls: Array<{ url: string; method: string | undefined; body: string | undefined }> = []
    try {
      target.document = { baseURI: 'http://localhost/ui/' }
      target.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined })
        return new Response(JSON.stringify({ ok: true, status: { installed: false, browser: { kind: 'chromium', ready: false }, canInstall: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch
      const status = await fetchPatchrightSetupStatus()
      expect(status).toMatchObject({ ok: true, status: { installed: false, canInstall: true } })
      await runPatchrightSetup()
      await runPatchrightSetup('1.67.0')
      expect(calls).toEqual([
        { url: 'http://localhost/ui/api/dsh-browser/patchright', method: 'GET', body: undefined },
        { url: 'http://localhost/ui/api/dsh-browser/patchright', method: 'POST', body: '{}' },
        { url: 'http://localhost/ui/api/dsh-browser/patchright', method: 'POST', body: JSON.stringify({ version: '1.67.0' }) },
      ])
    } finally {
      target.fetch = originalFetch
      if (originalDocument === undefined) delete target.document
      else target.document = originalDocument
    }
  })
})
