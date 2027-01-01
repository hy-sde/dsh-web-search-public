/**
 * `BrowserFetchProvider` contract tests: URL validation, rendered HTML
 * result shape, page-fetch options, truncation, abort handling, navigation
 * error classification, and boot/unload registration with `ctx.web` (search
 * and fetch providers coexist under id `public`).
 * @module @hy-sde-org/dsh-web-search-public/tests/fetch-provider
 */

import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountFiber } from './mount.ts'
import WebRuntime from '@deepseek-ai/dsh-web'
import type {} from '@deepseek-ai/dsh-web'
import * as publicPlugin from '../src/index.ts'
import type { LoadedHtmlPage, PageScraper, PageScraperOptions } from '../src/engines/browser-page.ts'
import { BrowserUnavailableError } from '../src/engines/browser-page.ts'
import {
  BrowserFetchProvider,
  MAX_FETCH_HTML_CHARS,
  PUBLIC_FETCH_PROVIDER_ID,
  WEB_FETCH_MAX_URL_LENGTH,
} from '../src/fetch-provider.ts'
import { PUBLIC_PROVIDER_ID } from '../src/provider.ts'

const PAGE: LoadedHtmlPage = {
  html: '<!DOCTYPE html>\n<html><body><main><h1>Article</h1><p>Rendered body</p></main></body></html>',
  status: 200,
  url: 'https://example.test/final',
}

function providerWith(scrape: PageScraper, options: { timeoutMs?: number; maxHtmlChars?: number } = {}): BrowserFetchProvider {
  return new BrowserFetchProvider({ scrape, ...options })
}

describe('BrowserFetchProvider', () => {
  it('returns the rendered HTML, final URL, and status from the browser', async () => {
    const scrape = vi.fn(async (_url: string, _options: PageScraperOptions) => PAGE)
    const signals: Array<AbortSignal | undefined> = []
    const provider = new BrowserFetchProvider({
      scrape: async (url, options) => {
        signals.push(options.signal)
        return await scrape(url, options)
      },
    })
    const controller = new AbortController()
    const result = await provider.fetch({ url: 'https://example.test/start' }, controller.signal)
    expect(result).toEqual({
      url: PAGE.url,
      statusCode: 200,
      body: { kind: 'html', content: PAGE.html },
      truncated: false,
    })
    expect(scrape).toHaveBeenCalledWith('https://example.test/start', {
      timeoutMs: 30_000,
      waitUntil: 'domcontentloaded',
      waitForLoadMs: 5_000,
      clean: true,
      signal: controller.signal,
    })
    expect(signals).toEqual([controller.signal])
  })

  it.each([
    ['file:///etc/passwd', 'WEB_INVALID_URL', 'unsupported URL scheme'],
    ['data:text/html,hi', 'WEB_INVALID_URL', 'unsupported URL scheme'],
    ['not a url', 'WEB_INVALID_URL', 'invalid URL'],
    ['https://user:pass@example.test/', 'WEB_BLOCKED_URL', 'credentials in URLs'],
  ] as const)('rejects invalid URL %s before touching the browser', async (url, code, message) => {
    const scrape = vi.fn()
    const provider = providerWith(scrape)
    await expect(provider.fetch({ url })).rejects.toMatchObject({ code, message: expect.stringContaining(message) })
    expect(scrape).not.toHaveBeenCalled()
  })

  it('rejects an over-long URL before touching the browser', async () => {
    const scrape = vi.fn()
    const provider = providerWith(scrape)
    const url = `https://example.test/${'a'.repeat(WEB_FETCH_MAX_URL_LENGTH)}`
    await expect(provider.fetch({ url })).rejects.toMatchObject({ code: 'WEB_INVALID_URL' })
    expect(scrape).not.toHaveBeenCalled()
  })

  it('honors a pre-aborted signal without calling the browser', async () => {
    const scrape = vi.fn()
    const provider = providerWith(scrape)
    const controller = new AbortController()
    controller.abort()
    await expect(provider.fetch({ url: 'https://example.test/' }, controller.signal))
      .rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(scrape).not.toHaveBeenCalled()
  })

  it('reports an aborted navigation as WEB_ABORTED', async () => {
    const provider = providerWith(async () => {
      throw new Error('Target page, context or browser has been closed')
    })
    const controller = new AbortController()
    controller.abort()
    await expect(provider.fetch({ url: 'https://example.test/' }, controller.signal))
      .rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })

  it('reports a missing browser service clearly', async () => {
    const provider = providerWith(async () => {
      throw new BrowserUnavailableError()
    })
    await expect(provider.fetch({ url: 'https://example.test/' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: expect.stringContaining('enable the browser row'),
    })
  })

  it.each([
    ['page.goto: net::ERR_NAME_NOT_RESOLVED at https://example.test/', 'WEB_FETCH_DNS_FAILED', 'browser fetch'],
    ['page.goto: net::ERR_CONNECTION_REFUSED at https://example.test/', 'WEB_FETCH_CONNECTION_REFUSED', 'browser fetch'],
    ['page.goto: net::ERR_CONNECTION_RESET at https://example.test/', 'WEB_FETCH_CONNECTION_INTERRUPTED', 'browser fetch'],
    ['page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://example.test/', 'WEB_FETCH_CERTIFICATE_INVALID', 'browser fetch'],
    ['page.goto: net::ERR_INTERNET_DISCONNECTED at https://example.test/', 'WEB_FETCH_NETWORK_UNREACHABLE', 'browser fetch'],
    ['page.goto: net::ERR_TOO_MANY_REDIRECTS at https://example.test/', 'WEB_REDIRECT_BLOCKED', 'browser fetch'],
    ['page.goto: Timeout 30000ms exceeded.', 'WEB_FETCH_TIMEOUT', 'timed out'],
    ['page.goto: some unexpected failure', 'WEB_FETCH_NETWORK_ERROR', 'browser fetch'],
  ] as const)('maps browser navigation failure %s to %s', async (message, code, fragment) => {
    const error = new Error(message)
    if (message.includes('Timeout')) error.name = 'TimeoutError'
    const provider = providerWith(async () => {
      throw error
    })
    await expect(provider.fetch({ url: 'https://example.test/' })).rejects.toMatchObject({
      code,
      message: expect.stringContaining(fragment),
    })
  })

  it('truncates oversized rendered HTML and marks the result truncated', async () => {
    const provider = providerWith(async () => ({ ...PAGE, html: 'abcdefghij' }), { maxHtmlChars: 4 })
    const result = await provider.fetch({ url: 'https://example.test/' })
    expect(result).toEqual({
      url: PAGE.url,
      statusCode: 200,
      body: { kind: 'html', content: 'abcd' },
      truncated: true,
    })
  })

  it('rejects an invalid page returned by the browser adapter', async () => {
    const provider = providerWith(async () => ({ html: 123, status: '200', url: null }) as unknown as LoadedHtmlPage)
    await expect(provider.fetch({ url: 'https://example.test/' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: expect.stringContaining('invalid page'),
    })
  })

  it('uses the documented defaults and validates constructor limits', () => {
    const provider = providerWith(async () => PAGE)
    expect(provider.id).toBe(PUBLIC_FETCH_PROVIDER_ID)
    expect(provider.title).toBe('Browser fetch')
    expect(provider.available()).toBe(true)
    expect(MAX_FETCH_HTML_CHARS).toBe(2 * 1024 * 1024)
    expect(() => providerWith(async () => PAGE, { timeoutMs: 0 })).toThrow('fetch timeoutMs')
    expect(() => providerWith(async () => PAGE, { maxHtmlChars: Number.NaN })).toThrow('fetch maxHtmlChars')
  })
})

describe('plugin browser fetch registration', () => {
  it('registers the fetch provider alongside the search provider and serves ctx.web.fetch', async () => {
    const calls: Array<{ url: string; options: PageScraperOptions | undefined }> = []
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string, options?: PageScraperOptions): Promise<LoadedHtmlPage> {
        calls.push({ url, options })
        return { ...PAGE, url }
      }
    }

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, {
      searchProvider: PUBLIC_PROVIDER_ID,
      fetchProvider: PUBLIC_FETCH_PROVIDER_ID,
    })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['duckduckgo'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
    })
    try {
      expect(ctx.web.listProviders().fetch).toContainEqual({
        id: PUBLIC_FETCH_PROVIDER_ID,
        title: 'Browser fetch',
        description: expect.objectContaining({ en: expect.stringContaining('stealth browser') }),
      })
      const result = await ctx.web.fetch({ url: 'https://example.test/article' })
      expect(result).toEqual({
        url: 'https://example.test/article',
        statusCode: 200,
        body: { kind: 'html', content: PAGE.html },
        truncated: false,
      })
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe('https://example.test/article')
      expect(calls[0]?.options).toMatchObject({
        waitUntil: 'domcontentloaded',
        waitForLoadMs: 5_000,
        clean: true,
        timeoutMs: 30_000,
      })
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
    expect(ctx.web.listProviders().fetch.map(provider => provider.id)).not.toContain(PUBLIC_FETCH_PROVIDER_ID)
  })

  it('fails clearly at call time when the browser row is not mounted', async () => {
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID, fetchProvider: PUBLIC_FETCH_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['duckduckgo'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
    })
    try {
      await expect(ctx.web.fetch({ url: 'https://example.test/' })).rejects.toMatchObject({
        code: 'WEB_PROVIDER_ERROR',
        message: expect.stringContaining('browser service is not mounted'),
      })
    } finally {
      await fiber.dispose()
    }
  })
})
