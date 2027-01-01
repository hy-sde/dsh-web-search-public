/**
 * Provider-level tests: fan-out semantics (all engines queried concurrently,
 * consensus merge with engine-order tiebreak and one vote per canonical URL
 * per engine), deadline behavior (return at the soft deadline with success,
 * wait past soft for the first success, hard cap with zero successes, an
 * overall deadline shared across retries), straggler abort, structured engine
 * outcomes (accepted empties vs HTTP/challenge/transport failures), aggregate
 * failure, per-engine circuit breaker (hard blocks and challenge walls trip,
 * backoff doubling and recovery), retry/cooldown policy, abort and disposal
 * draining, availability, and a full plugin boot against a stubbed fetch.
 * @module @hy-sde-org/dsh-web-search-public/tests/public
 */

import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountFiber } from './mount.ts'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import WebRuntime from '@deepseek-ai/dsh-web'
import type { WebSearchRequest, WebSearchSource } from '@deepseek-ai/dsh-web'
import * as publicPlugin from '../src/index.ts'
import type { SearchProxyFace } from '../src/search-proxy.ts'
import { PUBLIC_PROVIDER_ID, PublicSearchProvider } from '../src/provider.ts'
import { EngineSearchFailure, type PublicEngine, type PublicEngineId } from '../src/types.ts'
import { createEngines } from '../src/engines/index.ts'
import { GOOGLE_QUERY_SYNTAX, MOJEEK_QUERY_SYNTAX } from '../src/query.ts'
import { enginePages, queryEchoPage, SEARCH_SOURCE } from './search-pages.ts'

const startpageHome = [
  '<form>',
  '<input type="hidden" name="sc" value="tok">',
  '<input name="lifetime" value="x">',
  '</form>',
].join('')

const startpageResults = [
  '<div class="result">',
  '  <a class="result-title result-link" href="https://startpage.test/a">Startpage A</a>',
  '  <p class="description">First description here.</p>',
  '</div>',
  '<div class="result">',
  '  <a class="result-title result-link" href="https://startpage.test/b">Startpage B</a>',
  '  <p class="description">Second description.</p>',
  '</div>',
].join('')

const ddgPage = [
  '<div class="result">',
  '  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdocs&amp;rut=1">Example Docs</a>',
  '  <div class="result__snippet">Everything about <b>examples</b>.</div>',
  '</div>',
  '<div class="result">',
  '  <a rel="nofollow" class="result__a" href="https://plain.test/page">Plain Result</a>',
  '  <a rel="nofollow" class="result__snippet">A plain snippet.</a>',
  '</div>',
].join('')

interface StubOptions {
  sources?: WebSearchSource[]
  error?: Error
  delayMs?: number
}

function stubEngine(id: PublicEngineId, options: StubOptions = {}): { engine: PublicEngine; calls: number[] } {
  const calls: number[] = []
  const engine: PublicEngine = {
    id,
    async search(_request: WebSearchRequest, _signal?: AbortSignal): Promise<WebSearchSource[]> {
      calls.push(1)
      if (options.delayMs !== undefined) await new Promise(resolve => setTimeout(resolve, options.delayMs))
      if (options.error !== undefined) throw options.error
      return options.sources ?? []
    },
  }
  return { engine, calls }
}

type ProviderOverrides = Partial<{
  timeoutMs: number
  softDeadlineMs: number
  hardDeadlineMs: number
  maxRetries: number
  retryDelayMs: number
  failureCooldownMs: number
  engineBackoffMs: number
  maxEngineBackoffMs: number
  relaxPositiveConstraints: boolean
  maxConcurrentPerEngine: number
  snippetMaxChars: number
}>

function provider(engines: PublicEngine[], overrides: ProviderOverrides = {}): PublicSearchProvider {
  return new PublicSearchProvider({
    engines,
    timeoutMs: 10_000,
    softDeadlineMs: 5_000,
    hardDeadlineMs: 30_000,
    // Retries/cooldown are opt-in per test so the pre-existing aggregate-failure
    // expectations keep their single-attempt timing. The per-engine breaker is
    // on with a short base window so breaker tests stay fast.
    maxRetries: 0,
    retryDelayMs: 2_000,
    failureCooldownMs: 30_000,
    engineBackoffMs: 5_000,
    maxEngineBackoffMs: 20_000,
    ...overrides,
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(enginePages)('$id classification and provider health', ({ id, query, resultHtml, wallHtml }) => {
  it('accepts an echoed no-results query without blocking the next search', async () => {
    let html = queryEchoPage(query, '<p>No results found.</p>')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(html, { status: 200 })))
    const subject = provider(createEngines([id], 'test-agent'))
    try {
      await expect(subject.search({ query })).resolves.toEqual({ sources: [], truncated: false })
      html = queryEchoPage('ordinary follow-up query', resultHtml)
      await expect(subject.search({ query: 'ordinary follow-up query' }))
        .resolves.toEqual({ sources: [SEARCH_SOURCE], truncated: false })
    } finally {
      await subject.dispose()
    }
  })

  it('still opens the cooldown for a genuine challenge', async () => {
    let html = wallHtml
    vi.stubGlobal('fetch', vi.fn(async () => new Response(html, { status: 200 })))
    const subject = provider(createEngines([id], 'test-agent'))
    try {
      await expect(subject.search({ query })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
      html = queryEchoPage('ordinary follow-up query', resultHtml)
      await expect(subject.search({ query: 'ordinary follow-up query' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    } finally {
      await subject.dispose()
    }
  })
})

describe('PublicSearchProvider', () => {
  it('is available when engines exist and unavailable otherwise', () => {
    const one = stubEngine('duckduckgo', { sources: [] })
    expect(provider([one.engine]).available()).toBe(true)
    expect(provider([]).available()).toBe(false)
  })

  it('fans out to every engine and returns the consensus merge', async () => {
    const startpage = stubEngine('startpage', {
      sources: [
        { url: 'https://example.com/shared', title: 'Shared (startpage)', snippet: 'short' },
        { url: 'https://a.example/one', title: 'Alpha', snippet: 'alpha snippet' },
      ],
    })
    const ddg = stubEngine('duckduckgo', {
      sources: [
        { url: 'https://www.example.com/shared/', title: 'Shared (ddg)', snippet: 'a much longer consolidated snippet' },
        { url: 'https://c.example/three', title: 'Gamma', snippet: 'gamma snippet' },
      ],
    })
    const result = await provider([startpage.engine, ddg.engine]).search({ query: 'q', maxResults: 3 })

    // Both engines were queried concurrently.
    expect(startpage.calls).toHaveLength(1)
    expect(ddg.calls).toHaveLength(1)
    expect(result).toEqual({
      sources: [
        // Two-engine consensus outranks single-engine results; the
        // www/trailing-slash variant merges. Startpage is earlier in the order,
        // so it wins the equal-rank title/url tie; the longer snippet wins.
        { url: 'https://example.com/shared', title: 'Shared (startpage)', snippet: 'a much longer consolidated snippet' },
        // Rank-1 single-engine results tie; the earlier engine's insertion
        // order wins.
        { url: 'https://a.example/one', title: 'Alpha', snippet: 'alpha snippet' },
        { url: 'https://c.example/three', title: 'Gamma', snippet: 'gamma snippet' },
      ],
      truncated: false,
    })
  })

  it('applies observable query constraints after the consensus merge', async () => {
    const startpage = stubEngine('startpage', {
      sources: [
        { url: 'https://example.com/api.pdf', title: 'API Guide', publishedAt: '2026-02-01' },
        { url: 'https://other.test/api.pdf', title: 'API Guide', publishedAt: '2026-02-01' },
      ],
    })
    const ddg = stubEngine('duckduckgo', {
      sources: [
        { url: 'https://example.com/api.pdf', title: 'API Guide', publishedAt: '2026-02-01' },
      ],
    })

    const result = await provider([startpage.engine, ddg.engine]).search({
      query: 'site:example.com intitle:API filetype:pdf after:2026-01-01',
    })

    expect(result).toEqual({
      sources: [{ url: 'https://example.com/api.pdf', title: 'API Guide', publishedAt: '2026-02-01' }],
      truncated: false,
    })
  })

  it('reports a constraint relaxed only when relaxation is opted in', async () => {
    const engine = stubEngine('startpage', {
      sources: [{ url: 'https://available.test/guide', title: 'Guide' }],
    })

    const result = await provider([engine.engine], { relaxPositiveConstraints: true })
      .search({ query: 'guide site:missing.test' })

    expect(result).toEqual({
      notices: ['no results matched `site:missing.test`; the constraint was relaxed'],
      sources: [{ url: 'https://available.test/guide', title: 'Guide' }],
      truncated: false,
    })
  })

  it('preserves original ranks when duplicate URL variants cast one vote', async () => {
    const first = stubEngine('startpage', {
      sources: [
        { url: 'https://rank.test/a' },
        { url: 'https://www.rank.test/a/' },
        { url: 'https://rank.test/b' },
      ],
    })
    const second = stubEngine('duckduckgo', {
      sources: [
        { url: 'https://rank.test/c' },
        { url: 'https://rank.test/d' },
      ],
    })
    const result = await provider([first.engine, second.engine]).search({ query: 'q' })
    expect(result.sources.map(source => source.url)).toEqual([
      'https://rank.test/a',
      'https://rank.test/c',
      'https://rank.test/d',
      'https://rank.test/b',
    ])
  })

  it('keeps distinct non-default ports as distinct sources', async () => {
    const engine = stubEngine('startpage', {
      sources: [
        { url: 'https://ports.test:8443/docs' },
        { url: 'https://ports.test:9443/docs' },
      ],
    })
    const result = await provider([engine.engine]).search({ query: 'q' })
    expect(result.sources).toHaveLength(2)
  })

  it('returns the full merged list and leaves truncation to the web seam', async () => {
    const first = stubEngine('startpage', { sources: [{ url: 'https://s.test/1', title: 'S One' }] })
    const second = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/2', title: 'D Two' }] })
    const result = await provider([first.engine, second.engine]).search({ query: 'q', maxResults: 1 })
    // No consensus anywhere: ties break on best rank then engine order. The
    // provider returns the full merged list truncated:false — the web seam
    // caps it to the request's maxResults and sets truncated:true itself.
    expect(result).toEqual({
      sources: [
        { url: 'https://s.test/1', title: 'S One' },
        { url: 'https://d.test/2', title: 'D Two' },
      ],
      truncated: false,
    })
  })

  it('truncates long snippets to snippetMaxChars including the ellipsis', async () => {
    const long = 'x'.repeat(500)
    const subject = provider([
      stubEngine('startpage', {
        sources: [{ url: 'https://a.test/1', title: 'A', snippet: long }],
      }).engine,
    ], { snippetMaxChars: 20 })
    const result = await subject.search({ query: 'q' })
    expect(result.sources[0]?.snippet).toBe(`${'x'.repeat(19)}…`)
    expect(result.sources[0]?.snippet).toHaveLength(20)
  })

  it('keeps short snippets intact and disables truncation with snippetMaxChars: 0', async () => {
    const long = 'y'.repeat(400)
    const shortSubject = provider([
      stubEngine('startpage', {
        sources: [
          { url: 'https://a.test/1', title: 'A', snippet: 'short snippet' },
          { url: 'https://a.test/2', title: 'B' },
        ],
      }).engine,
    ], { snippetMaxChars: 50 })
    const shortResult = await shortSubject.search({ query: 'q' })
    expect(shortResult.sources).toEqual([
      { url: 'https://a.test/1', title: 'A', snippet: 'short snippet' },
      { url: 'https://a.test/2', title: 'B' },
    ])

    const unlimitedSubject = provider([
      stubEngine('startpage', {
        sources: [{ url: 'https://a.test/3', title: 'C', snippet: long }],
      }).engine,
    ], { snippetMaxChars: 0 })
    const unlimitedResult = await unlimitedSubject.search({ query: 'q' })
    expect(unlimitedResult.sources[0]?.snippet).toBe(long)
  })

  it('uses the default snippet cap and never splits a surrogate pair', async () => {
    const long = 'z'.repeat(700)
    const defaultSubject = provider([
      stubEngine('startpage', {
        sources: [{ url: 'https://a.test/1', title: 'A', snippet: long }],
      }).engine,
    ])
    const defaultResult = await defaultSubject.search({ query: 'q' })
    expect(defaultResult.sources[0]?.snippet).toBe(`${'z'.repeat(499)}…`)

    const emojiSubject = provider([
      stubEngine('startpage', {
        sources: [{ url: 'https://a.test/2', title: 'B', snippet: `${'a'.repeat(18)}😀tail` }],
      }).engine,
    ], { snippetMaxChars: 20 })
    const emojiResult = await emojiSubject.search({ query: 'q' })
    expect(emojiResult.sources[0]?.snippet).toBe(`${'a'.repeat(18)}…`)
  })

  it('reports individual engine failures alongside surviving results', async () => {
    const blocked = stubEngine('startpage', { error: new Error('HTTP 403') })
    const healthy = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/3', title: 'Alpha' }] })
    const result = await provider([blocked.engine, healthy.engine]).search({ query: 'q' })
    expect(result).toEqual({
      notices: ['search coverage was degraded (startpage: HTTP 403)'],
      sources: [{ url: 'https://d.test/3', title: 'Alpha' }],
      truncated: false,
    })
  })

  it('waits past the soft deadline for the first success instead of returning empty', async () => {
    const slow = stubEngine('startpage', { sources: [{ url: 'https://s.test/1' }], delayMs: 60 })
    const empty = stubEngine('duckduckgo', { sources: [] })
    const result = await provider([slow.engine, empty.engine], { softDeadlineMs: 10, hardDeadlineMs: 200 }).search({ query: 'q' })
    expect(result.sources).toEqual([{ url: 'https://s.test/1' }])
  })

  it('returns at the soft deadline with delivered results and aborts stragglers', async () => {
    const quick = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/4' }] })
    let stragglerAborted = false
    const hanging: PublicEngine = {
      id: 'startpage',
      async search(_request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { resolve() }, 1000)
          signal?.addEventListener('abort', () => { stragglerAborted = true; clearTimeout(timer); resolve() }, { once: true })
        })
        return []
      },
    }
    const start = Date.now()
    const result = await provider([hanging, quick.engine], { softDeadlineMs: 50, hardDeadlineMs: 1000 }).search({ query: 'q' })
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(500)
    expect(result.sources).toEqual([{ url: 'https://d.test/4' }])
    expect(stragglerAborted).toBe(true)
  })

  it('returns whatever it has at the hard deadline even with zero successes', async () => {
    const empty = stubEngine('duckduckgo', { sources: [] })
    const hanging: PublicEngine = {
      id: 'startpage',
      async search(): Promise<WebSearchSource[]> {
        return new Promise(() => {}) // never settles, ignores abort
      },
    }
    const result = await provider([hanging, empty.engine], { softDeadlineMs: 10, hardDeadlineMs: 40 }).search({ query: 'q' })
    // `empty` accepted the search and legitimately found nothing — an accepted
    // empty page, not a failure — while the other engine never settled, so the
    // aggregate returns what it has rather than throwing.
    expect(result.sources).toEqual([])
  })

  it('does not grant an event-loop stall again after the absolute hard deadline', async () => {
    const hanging: PublicEngine = {
      id: 'startpage',
      async search(_request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
        return await new Promise(resolve => {
          signal?.addEventListener('abort', () => { resolve([]) }, { once: true })
        })
      },
    }
    const startedAt = performance.now()
    const pending = provider([hanging], {
      timeoutMs: 1_000,
      softDeadlineMs: 20,
      hardDeadlineMs: 100,
    }).search({ query: 'q' })
    // Delay dispatch of the soft timer until near the absolute deadline. The
    // hard phase must use only the remaining budget, not hard minus soft again.
    while (performance.now() - startedAt < 80) {}
    await expect(pending).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(performance.now() - startedAt).toBeLessThan(130)
  })

  it('aggregates failures into a WEB_PROVIDER_ERROR when every engine fails', async () => {
    const first = stubEngine('startpage', { error: new Error('HTTP 403') })
    const second = stubEngine('mojeek', { error: new Error('HTTP 502') })
    const result = provider([first.engine, second.engine]).search({ query: 'q' })
    await expect(result).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    await expect(result.catch((error: unknown) => error)).resolves.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: 'all public search engines failed: startpage: HTTP 403; mojeek: HTTP 502',
    })
  })

  it('throws WEB_PROVIDER_UNAVAILABLE when no engines are configured', async () => {
    await expect(provider([]).search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })
  })

  it('throws WEB_ABORTED when the caller abort signal already fired', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(provider([stubEngine('mojeek', { sources: [{ url: 'https://m.test/5' }] }).engine]).search(
      { query: 'q' },
      controller.signal,
    )).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })

  it('propagates WEB_ABORTED when the caller aborts mid-flight', async () => {
    const slow = stubEngine('startpage', { sources: [{ url: 'https://s.test/1' }], delayMs: 100 })
    const controller = new AbortController()
    const pending = provider([slow.engine, stubEngine('mojeek', { sources: [{ url: 'https://m.test/6' }] }).engine])
      .search({ query: 'q' }, controller.signal)
    setTimeout(() => { controller.abort() }, 10)
    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    await vi.waitFor(() => { expect(slow.calls.length).toBe(1) })
  })

  it('retries the fan-out after an all-failed HTTP 5xx burst and recovers', async () => {
    let calls = 0
    const flaky: PublicEngine = {
      id: 'mojeek',
      async search(): Promise<WebSearchSource[]> {
        calls += 1
        if (calls === 1) throw new Error('HTTP 502')
        return [{ url: 'https://m.test/7', title: 'Recovered' }]
      },
    }
    const result = await provider([flaky], { maxRetries: 1, retryDelayMs: 5 }).search({ query: 'q' })
    expect(calls).toBe(2)
    expect(result.sources).toEqual([{ url: 'https://m.test/7', title: 'Recovered' }])
  })

  it('retries when every engine dies on a network-level fetch failure', async () => {
    let calls = 0
    const flaky: PublicEngine = {
      id: 'duckduckgo',
      async search(): Promise<WebSearchSource[]> {
        calls += 1
        if (calls === 1) throw new Error('fetch failed')
        return [{ url: 'https://d.test/8', title: 'Back online' }]
      },
    }
    const result = await provider([flaky], { maxRetries: 1, retryDelayMs: 5 }).search({ query: 'q' })
    expect(calls).toBe(2)
    expect(result.sources).toEqual([{ url: 'https://d.test/8', title: 'Back online' }])
  })

  it('does not retry an HTTP 4xx hard block and fast-fails inside the cooldown window', async () => {
    const blocked = stubEngine('mojeek', { error: new Error('HTTP 403') })
    const subject = provider([blocked.engine], {
      maxRetries: 3,
      retryDelayMs: 2,
      failureCooldownMs: 100,
      engineBackoffMs: 50,
    })
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: 'all public search engines failed: mojeek: HTTP 403',
    })
    expect(blocked.calls).toHaveLength(1) // 4xx is never retried
    // The second call sits inside the aggregate cooldown: it fails fast with a
    // clear rate-limit message and does not touch the engines again.
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: /rate limited/,
    })
    expect(blocked.calls).toHaveLength(1)
    // Past the cooldown and the breaker window a normal search resumes (and
    // hard-blocks again).
    await new Promise(resolve => setTimeout(resolve, 150))
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(blocked.calls).toHaveLength(2)
  })

  it('returns [] without retrying when every engine accepts the search with zero results', async () => {
    const empty = stubEngine('mojeek', { sources: [] })
    const subject = provider([empty.engine], { maxRetries: 3, retryDelayMs: 2, failureCooldownMs: 100 })
    const result = await subject.search({ query: 'gibberish' })
    // An accepted page with zero organic results is a legitimate empty answer,
    // not an engine failure — no retry, no breaker trip, no cooldown.
    expect(result).toEqual({ sources: [], truncated: false })
    expect(empty.calls).toHaveLength(1)
    const again = await subject.search({ query: 'other' })
    expect(again.sources).toEqual([])
    expect(empty.calls).toHaveLength(2)
  })

  it('aborts promptly while sleeping through the retry backoff', async () => {
    const flaky = stubEngine('mojeek', { error: new Error('fetch failed') })
    const controller = new AbortController()
    const pending = provider([flaky.engine], { maxRetries: 1, retryDelayMs: 10_000 })
      .search({ query: 'q' }, controller.signal)
    setTimeout(() => { controller.abort() }, 5)
    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(flaky.calls).toHaveLength(1)
  })

  it('skips a hard-blocked engine on later searches instead of re-blasting it', async () => {
    const blocked = stubEngine('ecosia', { error: new Error('HTTP 403') })
    const healthy = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/9', title: 'Healthy' }] })
    const subject = provider([blocked.engine, healthy.engine], { engineBackoffMs: 5_000 })
    const first = await subject.search({ query: 'q' })
    expect(first.sources).toEqual([{ url: 'https://d.test/9', title: 'Healthy' }])
    expect(blocked.calls).toHaveLength(1)
    const second = await subject.search({ query: 'q' })
    expect(second.sources).toEqual([{ url: 'https://d.test/9', title: 'Healthy' }])
    // The breaker is open: the engine was skipped without a network request.
    expect(blocked.calls).toHaveLength(1)
    expect(healthy.calls).toHaveLength(2)
  })

  it('trips a challenge-walled engine and stops querying it', async () => {
    const walled = stubEngine('duckduckgo', {
      error: new EngineSearchFailure('challenge', 'bot challenge (HTTP 403) and no browser service mounted to escalate'),
    })
    const healthy = stubEngine('startpage', { sources: [{ url: 'https://s.test/10', title: 'Alive' }] })
    const subject = provider([walled.engine, healthy.engine], { engineBackoffMs: 5_000 })
    const first = await subject.search({ query: 'q' })
    expect(first.sources).toEqual([{ url: 'https://s.test/10', title: 'Alive' }])
    expect(walled.calls).toHaveLength(1)
    const second = await subject.search({ query: 'q' })
    expect(second.sources).toEqual([{ url: 'https://s.test/10', title: 'Alive' }])
    // The challenge classified as a hard block: the breaker is open, the
    // engine is skipped without another request.
    expect(walled.calls).toHaveLength(1)
    expect(healthy.calls).toHaveLength(2)
  })

  it('probes a tripped engine after the backoff and resets the window on success', async () => {
    let calls = 0
    const flaky: PublicEngine = {
      id: 'mojeek',
      async search(): Promise<WebSearchSource[]> {
        calls += 1
        if (calls === 1 || calls === 3) throw new Error('HTTP 403')
        return [{ url: 'https://m.test/11', title: 'Recovered' }]
      },
    }
    const subject = provider([flaky], { failureCooldownMs: 0, engineBackoffMs: 50, maxEngineBackoffMs: 200 })
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(calls).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 60)) // past the 50ms breaker
    const result = await subject.search({ query: 'q' }) // probe succeeds
    expect(calls).toBe(2)
    expect(result.sources).toEqual([{ url: 'https://m.test/11', title: 'Recovered' }])
    // A later failure after recovery starts at the BASE window again (50ms,
    // not the doubled 100ms), so this probe is not skipped.
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(calls).toBe(3)
    await new Promise(resolve => setTimeout(resolve, 60))
    const again = await subject.search({ query: 'q' })
    expect(again.sources).toEqual([{ url: 'https://m.test/11', title: 'Recovered' }])
    expect(calls).toBe(4)
  })

  it('doubles the per-engine backoff on consecutive trips', async () => {
    const blocked = stubEngine('mojeek', { error: new Error('HTTP 403') })
    const subject = provider([blocked.engine], { failureCooldownMs: 0, engineBackoffMs: 50, maxEngineBackoffMs: 200 })
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(blocked.calls).toHaveLength(1) // trip 1: open 50ms
    await new Promise(resolve => setTimeout(resolve, 80))
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(blocked.calls).toHaveLength(2) // probed, re-tripped: now open for 100ms
    await new Promise(resolve => setTimeout(resolve, 80))
    // Still inside the doubled 100ms window: skipped, no request goes out.
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: /skipped \(recent failures: HTTP 403\)/,
    })
    expect(blocked.calls).toHaveLength(2)
  })

  it('engineBackoffMs: 0 disables the per-engine breaker', async () => {
    const blocked = stubEngine('ecosia', { error: new Error('HTTP 403') })
    const healthy = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/12', title: 'OK' }] })
    const subject = provider([blocked.engine, healthy.engine], { engineBackoffMs: 0 })
    await subject.search({ query: 'q' })
    await subject.search({ query: 'q' })
    // Breaker disabled: the 403 engine is still queried on every search.
    expect(blocked.calls).toHaveLength(2)
  })

  it('clamps engine timeouts to the aggregate hard deadline', async () => {
    const first: PublicEngine = {
      id: 'startpage',
      async search(): Promise<WebSearchSource[]> {
        return new Promise(() => {}) // never settles, ignores abort
      },
    }
    const second: PublicEngine = {
      id: 'duckduckgo',
      async search(): Promise<WebSearchSource[]> {
        return new Promise(() => {})
      },
    }
    const error = await provider([first, second], { softDeadlineMs: 10, hardDeadlineMs: 40 })
      .search({ query: 'q' })
      .catch((cause: unknown) => cause) as { code?: string; message?: string }
    expect(error.code).toBe('WEB_PROVIDER_ERROR')
    expect(error.message).toContain('startpage:')
    expect(error.message).toContain('duckduckgo:')
    expect(error.message).toMatch(/timed out after|did not settle before the hard deadline/)
  })

  it('spends the aggregate deadline across retries instead of restarting it', async () => {
    const slow = stubEngine('mojeek', { error: new Error('HTTP 502'), delayMs: 25 })
    const subject = provider([slow.engine], { maxRetries: 1, retryDelayMs: 5, softDeadlineMs: 5, hardDeadlineMs: 15 })
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: /did not settle before the hard deadline/,
    })
    // The retry guard saw the deadline spent: no second attempt went out.
    expect(slow.calls).toHaveLength(1)
  })

  it('returns [] when one engine fails and another accepts the search with zero results', async () => {
    const blocked = stubEngine('startpage', { error: new Error('HTTP 403') })
    const empty = stubEngine('duckduckgo', { sources: [] })
    const result = await provider([blocked.engine, empty.engine]).search({ query: 'q' })
    // The accepted empty page is a legitimate answer, not an aggregate failure —
    // but the failed engine must be reported as degraded coverage, not silence.
    expect(result).toEqual({
      notices: ['no engine returned results (startpage: HTTP 403)'],
      sources: [],
      truncated: false,
    })
  })

  it('keeps positive constraints strict unless relaxation is opted in', async () => {
    const engine = stubEngine('startpage', {
      sources: [{ url: 'https://available.test/guide', title: 'Guide' }],
    })

    const strict = await provider([engine.engine]).search({ query: 'guide site:missing.test' })
    expect(strict).toEqual({
      notices: ['every returned result was filtered out by `site:missing.test`'],
      sources: [],
      truncated: false,
    })

    const relaxed = await provider([engine.engine], { relaxPositiveConstraints: true })
      .search({ query: 'guide site:missing.test' })
    expect(relaxed).toEqual({
      notices: ['no results matched `site:missing.test`; the constraint was relaxed'],
      sources: [{ url: 'https://available.test/guide', title: 'Guide' }],
      truncated: false,
    })
  })

  it('never relaxes explicit negative filters', async () => {
    const engine = stubEngine('startpage', {
      sources: [{ url: 'https://blocked.test/guide', title: 'Guide' }],
    })

    const result = await provider([engine.engine], { relaxPositiveConstraints: true })
      .search({ query: 'guide -site:blocked.test' })

    expect(result).toEqual({
      notices: ['every returned result was filtered out by `-site:blocked.test`'],
      sources: [],
      truncated: false,
    })
  })

  it('keeps a sign-prefixed token after an empty directive from strict-emptying the merge', async () => {
    const engine = stubEngine('startpage', {
      sources: [{ url: 'https://available.test/guide', title: 'Guide' }],
    })

    // `docs site: -example.com` parses without a site scope — the sign-prefixed
    // token stays an exclusion term, so the merge is not strict-emptied.
    const result = await provider([engine.engine]).search({ query: 'docs site: -example.com' })

    expect(result).toEqual({ sources: [{ url: 'https://available.test/guide', title: 'Guide' }], truncated: false })
  })

  it('explains degraded coverage when accepted empties mix with engine failures', async () => {
    const walled = stubEngine('startpage', { error: new EngineSearchFailure('challenge', 'challenge wall') })
    const empty = stubEngine('duckduckgo', { sources: [] })

    const result = await provider([walled.engine, empty.engine]).search({ query: 'q' })

    // Accepted-empty is still not an aggregate failure, but the result must
    // say why it is empty rather than look like an ordinary no-hits page.
    expect(result).toEqual({
      notices: ['no engine returned results (startpage: challenge wall)'],
      sources: [],
      truncated: false,
    })
  })

  it('clears the aggregate cooldown when a concurrent search reaches an engine', async () => {
    const gates: Array<(ok: boolean) => void> = []
    let calls = 0
    const engine: PublicEngine = {
      id: 'mojeek',
      async search(): Promise<WebSearchSource[]> {
        calls += 1
        const ok = await new Promise<boolean>(resolve => gates.push(resolve))
        if (!ok) throw new Error('HTTP 403')
        return [{ url: 'https://ok.test/1', title: 'OK' }]
      },
    }
    const subject = provider([engine], {
      failureCooldownMs: 60_000,
      engineBackoffMs: 0,
      maxConcurrentPerEngine: 0,
    })
    try {
      // Two overlapping searches against one engine: the first attempt parks
      // on its gate, the second is released to succeed after the failure.
      const failing = subject.search({ query: 'q' }).catch((error: unknown) => error)
      const succeeding = subject.search({ query: 'q' })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(gates).toHaveLength(2)

      gates[0]!(false)
      const failure = await failing as { code?: string }
      expect(failure.code).toBe('WEB_PROVIDER_ERROR')
      gates[1]!(true)
      expect(await succeeding).toMatchObject({ sources: [{ url: 'https://ok.test/1' }] })

      // The success is more recent than the aggregate failure: the next search
      // reaches the engine instead of fast-failing through the cooldown.
      const third = subject.search({ query: 'q' })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(calls).toBe(3)
      gates[2]!(true)
      expect(await third).toMatchObject({ sources: [{ url: 'https://ok.test/1' }] })
    } finally {
      await subject.dispose()
    }
  })

  it('bounds concurrent engine operations across overlapping searches', async () => {
    const gates: Array<() => void> = []
    let active = 0
    let maxActive = 0
    const engine: PublicEngine = {
      id: 'mojeek',
      async search(): Promise<WebSearchSource[]> {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise<void>(resolve => gates.push(resolve))
        active -= 1
        return [{ url: 'https://ok.test/1', title: 'OK' }]
      },
    }
    const subject = provider([engine])
    try {
      const searches = [
        subject.search({ query: 'q1' }),
        subject.search({ query: 'q2' }),
        subject.search({ query: 'q3' }),
      ]
      await new Promise(resolve => setTimeout(resolve, 10))
      // Default maxConcurrentPerEngine is 1: the three searches serialize.
      expect(maxActive).toBe(1)
      expect(gates).toHaveLength(1)
      while (gates.length > 0) {
        gates.shift()!()
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const results = await Promise.all(searches)
      expect(results).toHaveLength(3)
      expect(results.every(result => result.sources.length === 1)).toBe(true)
    } finally {
      await subject.dispose()
    }
  })

  it('uses the remaining aggregate budget after a queue wait', async () => {
    const gates: Array<() => void> = []
    let calls = 0
    const engine: PublicEngine = {
      id: 'mojeek',
      async search(): Promise<WebSearchSource[]> {
        calls += 1
        await new Promise<void>(resolve => gates.push(resolve))
        return [{ url: `https://ok.test/${calls}` }]
      },
    }
    const subject = provider([engine], {
      timeoutMs: 200,
      softDeadlineMs: 100,
      hardDeadlineMs: 200,
      failureCooldownMs: 0,
      engineBackoffMs: 0,
    })
    try {
      const first = subject.search({ query: 'q1' })
      const second = subject.search({ query: 'q2' })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(calls).toBe(1)
      gates.shift()!()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(calls).toBe(2)
      gates.shift()!()
      await expect(Promise.all([first, second])).resolves.toHaveLength(2)
    } finally {
      for (const release of gates) release()
      await subject.dispose()
    }
  })

  it('holds a concurrency slot until the timed-out raw operation settles', async () => {
    const gates: Array<() => void> = []
    let calls = 0
    const engine: PublicEngine = {
      id: 'mojeek',
      async search(): Promise<WebSearchSource[]> {
        calls += 1
        await new Promise<void>(resolve => gates.push(resolve))
        return [{ url: `https://ok.test/${calls}` }]
      },
    }
    const subject = provider([engine], {
      timeoutMs: 20,
      softDeadlineMs: 10,
      hardDeadlineMs: 200,
      failureCooldownMs: 0,
      engineBackoffMs: 0,
    })
    try {
      await expect(subject.search({ query: 'q1' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
      const second = subject.search({ query: 'q2' })
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(calls).toBe(1)
      gates.shift()!()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(calls).toBe(2)
      gates.shift()!()
      await expect(second).resolves.toMatchObject({ sources: [{ url: 'https://ok.test/2' }] })
    } finally {
      for (const release of gates) release()
      await subject.dispose()
    }
  })

  it('skips engines that cannot enforce strict body or date constraints', async () => {
    let incapableCalls = 0
    const incapable: PublicEngine = {
      id: 'mojeek',
      querySyntax: MOJEEK_QUERY_SYNTAX,
      async search(): Promise<WebSearchSource[]> {
        incapableCalls += 1
        return [{ url: 'https://wrong.test/' }]
      },
    }
    const capable: PublicEngine = {
      id: 'google',
      querySyntax: GOOGLE_QUERY_SYNTAX,
      async search(): Promise<WebSearchSource[]> {
        return [{ url: 'https://ok.test/', title: 'Current guide', publishedAt: '2026-02-01' }]
      },
    }
    const result = await provider([incapable, capable]).search({
      query: 'guide -intext:deprecated after:2026-01-01',
    })
    expect(incapableCalls).toBe(0)
    expect(result).toEqual({
      notices: [
        'search coverage was degraded (mojeek: skipped (cannot enforce -intext:deprecated, after:2026-01-01))',
      ],
      sources: [{ url: 'https://ok.test/', title: 'Current guide', publishedAt: '2026-02-01' }],
      truncated: false,
    })
  })

  it('keeps date-incapable engines running when an impossible date degrades to a term', async () => {
    let incapableCalls = 0
    const incapable: PublicEngine = {
      id: 'mojeek',
      querySyntax: MOJEEK_QUERY_SYNTAX,
      async search(): Promise<WebSearchSource[]> {
        incapableCalls += 1
        return [{ url: 'https://mojeek.test/', title: 'Guide' }]
      },
    }

    const result = await provider([incapable]).search({ query: 'guide before:2023-02-29' })

    // The typo'd date degrades to a plain term instead of a bound, so the
    // engine without dateRange support is not skipped.
    expect(incapableCalls).toBe(1)
    expect(result).toEqual({ sources: [{ url: 'https://mojeek.test/', title: 'Guide' }], truncated: false })
  })

  it('cancels a queued search when its request aborts', async () => {
    const gates: Array<() => void> = []
    let calls = 0
    const engine: PublicEngine = {
      id: 'mojeek',
      async search(_request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
        calls += 1
        await new Promise<void>((resolve, reject) => {
          gates.push(resolve)
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        return [{ url: 'https://ok.test/1', title: 'OK' }]
      },
    }
    const subject = provider([engine])
    const controller = new AbortController()
    try {
      const first = subject.search({ query: 'q1' })
      await new Promise(resolve => setTimeout(resolve, 10))
      const queued = subject.search({ query: 'q2' }, controller.signal)
        .catch((error: unknown) => error)
      await new Promise(resolve => setTimeout(resolve, 10))
      controller.abort()
      const queuedError = await queued as { code?: string }
      expect(queuedError.code).toBe('WEB_ABORTED')
      // The queued request never reached the engine.
      expect(calls).toBe(1)
      gates.shift()!()
      expect(await first).toMatchObject({ sources: [{ url: 'https://ok.test/1' }] })
    } finally {
      await subject.dispose()
    }
  })

  it('counts one vote per canonical URL within a single engine answer', async () => {
    const variants = stubEngine('startpage', { sources: [
      { url: 'https://example.com/shared', title: 'Shared', snippet: 'best-ranked snippet' },
      { url: 'https://www.example.com/shared/', title: 'Shared (www variant)', snippet: 'later variant snippet' },
    ] })
    const other = stubEngine('duckduckgo', { sources: [{ url: 'https://example.com/shared', title: 'Shared (ddg)' }] })
    const result = await provider([variants.engine, other.engine]).search({ query: 'q' })
    // URL variants inside ONE engine answer collapse to a single consensus
    // vote (the best-ranked variant wins); the cross-engine vote still merges.
    expect(result.sources).toEqual([
      { url: 'https://example.com/shared', title: 'Shared', snippet: 'best-ranked snippet' },
    ])
  })

  it('retries a structured HTTP 5xx failure but not a structured 4xx', async () => {
    let calls = 0
    const flaky: PublicEngine = {
      id: 'mojeek',
      async search(): Promise<WebSearchSource[]> {
        calls += 1
        if (calls === 1) throw new EngineSearchFailure('http', 'HTTP 503', 503)
        return [{ url: 'https://m.test/15', title: 'Recovered' }]
      },
    }
    const result = await provider([flaky], { maxRetries: 1, retryDelayMs: 5 }).search({ query: 'q' })
    expect(calls).toBe(2)
    expect(result.sources).toEqual([{ url: 'https://m.test/15', title: 'Recovered' }])
  })

  it('trips the breaker on a structured HTTP 4xx without retrying', async () => {
    const blocked = stubEngine('mojeek', { error: new EngineSearchFailure('http', 'HTTP 403', 403) })
    const subject = provider([blocked.engine], {
      maxRetries: 3,
      retryDelayMs: 2,
      failureCooldownMs: 0,
      engineBackoffMs: 5_000,
    })
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: 'all public search engines failed: mojeek: HTTP 403',
    })
    expect(blocked.calls).toHaveLength(1)
    // The breaker is open on the next search: the engine is skipped outright.
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: /skipped \(recent failures: HTTP 403\)/,
    })
    expect(blocked.calls).toHaveLength(1)
  })

  it('preserves breaker state from the last substantive attempt when the retry sleeps into the deadline', async () => {
    // Attempt 1 fails fast with a soft (retryable) 503; the retry backoff
    // outlives the remaining deadline, so attempt 2 short-circuits. The
    // final error must still carry attempt 1's evidence: the engine breaker
    // opens and the cooldown arms instead of the next search re-blasting.
    const failing = stubEngine('startpage', { error: new EngineSearchFailure('http', 'HTTP 503', 503) })
    const subject = provider([failing.engine], {
      softDeadlineMs: 10,
      hardDeadlineMs: 40,
      maxRetries: 3,
      retryDelayMs: 50,
      engineBackoffMs: 5_000,
      failureCooldownMs: 0,
    })
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: /all public search engines failed: startpage: HTTP 503/,
    })
    expect(failing.calls).toHaveLength(1)
    // Next search: the breaker opened from the substantive attempt, so the
    // engine is skipped instead of contacted again.
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: /skipped \(recent failures: transport failure\)/,
    })
    expect(failing.calls).toHaveLength(1)
  })

  it('aborts in-flight searches, drains them, and refuses new work once disposed', async () => {
    let observedAbort = false
    let slowCalls = 0
    const slow: PublicEngine = {
      id: 'startpage',
      async search(_request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
        slowCalls += 1
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000)
          signal?.addEventListener('abort', () => { observedAbort = true; clearTimeout(timer); resolve() }, { once: true })
        })
        return [{ url: 'https://s.test/16', title: 'Late' }]
      },
    }
    const healthy = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/17', title: 'Quick' }] })
    const subject = provider([slow, healthy.engine])
    const pending = subject.search({ query: 'q' })
    await vi.waitFor(() => { expect(slowCalls).toBe(1) })
    const draining = subject.dispose()
    // The in-flight search is aborted and settles as WEB_ABORTED…
    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    // …and dispose() only resolves once the drained searches settled.
    await draining
    expect(observedAbort).toBe(true)
    await expect(subject.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_UNAVAILABLE',
      message: /disposed/,
    })
  })

  it('drains engine work orphaned by an early soft-deadline return when disposing', async () => {
    let settledSlow = false
    let releaseSlow: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseSlow = resolve })
    const slow: PublicEngine = {
      id: 'startpage',
      async search(_request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
        // Register before the gate: the search signal may already be aborted
        // (disposed) by the time the gate releases, and an aborted signal
        // never retroactively dispatches to later listeners.
        signal?.addEventListener('abort', () => { settledSlow = true }, { once: true })
        await gate
        return []
      },
    }
    const fast = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/18', title: 'Quick' }] })
    const subject = provider([slow, fast.engine], { softDeadlineMs: 10, hardDeadlineMs: 5_000 })

    // The fast engine wins the soft-deadline race; the slow engine's attempt
    // stays pending inside the fan-out aggregate after search() has returned.
    const result = await subject.search({ query: 'q' })
    expect(result.sources).toHaveLength(1)

    // dispose() must not resolve until the orphaned engine work settles.
    let disposeResolved = false
    const drained = subject.dispose().then(() => { disposeResolved = true })
    // Even though dispose() aborted the lifetime signal, the gated engine has
    // not settled — the drain must still be pending.
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(disposeResolved).toBe(false)
    releaseSlow?.()
    await vi.waitFor(() => { expect(disposeResolved).toBe(true) })
    await drained
    expect(settledSlow).toBe(true)
  })

  it('drains engine cleanup that outlives the engine timeout when disposing', async () => {
    let settledSlow = false
    let releaseCleanup: (() => void) | undefined
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve })
    let resolveHold: () => void
    const hold = new Promise<void>((resolve) => { resolveHold = resolve })
    const slow: PublicEngine = {
      id: 'startpage',
      async search(_request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
        // Register before awaiting: an aborted signal never retroactively
        // dispatches to listeners added afterwards.
        signal?.addEventListener('abort', () => { setTimeout(resolveHold, 0) }, { once: true })
        await hold
        // The engine op now performs its (gated) cleanup. Its attempt() has
        // already settled at the engine timeout — the drain must still track
        // the raw operation through FINAL settlement.
        await cleanupGate
        settledSlow = true
        return []
      },
    }
    const fast = stubEngine('duckduckgo', { sources: [{ url: 'https://d.test/19', title: 'Quick' }] })
    const subject = provider([slow, fast.engine], { timeoutMs: 20, softDeadlineMs: 10, hardDeadlineMs: 5_000 })

    // The fast engine wins the soft-deadline race; the slow engine's attempt
    // settles at its 20ms timeout while its cleanup stays gated.
    const result = await subject.search({ query: 'q' })
    expect(result.sources).toHaveLength(1)
    await new Promise(resolve => setTimeout(resolve, 60))

    // The engine timeout has long fired, yet disposal must still wait for the
    // gated cleanup to finish — the raw op is tracked independently of the
    // timeout outcome.
    let disposeResolved = false
    const drained = subject.dispose().then(() => { disposeResolved = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(disposeResolved).toBe(false)
    releaseCleanup?.()
    await vi.waitFor(() => { expect(disposeResolved).toBe(true) })
    await drained
    expect(settledSlow).toBe(true)
  })
})

describe('plugin boot', () => {
  // Per-URL routing: Startpage's homepage/serp and DuckDuckGo's html endpoint
  // each answer with their own fixture; anything else fails the test loudly.
  // The fan-out queries every engine, so non-startpage hosts must still answer
  // predictably or be tolerated as engine failures.
  function routerFixture(): ReturnType<typeof vi.fn> {
    return vi.fn(async (input: unknown) => {
      const url = String((input as { url?: string }).url ?? input)
      let body: string
      if (url.includes('startpage.com/sp/search')) {
        body = startpageResults
      } else if (url.includes('startpage.com')) {
        body = startpageHome
      } else if (url.includes('html.duckduckgo.com')) {
        body = ddgPage
      } else if (url.includes('ecosia.org') || url.includes('google.com') || url.includes('mojeek.com')) {
        // Pages without challenge markers parse to zero organic results —
        // accepted as legitimate empties by the fan-out.
        body = '<html><body>empty</body></html>'
      } else {
        throw new Error(`unexpected fetch: ${url}`)
      }
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    })
  }

  it('has no default export (namespace plugin export shape)', () => {
    expect('default' in publicPlugin).toBe(false)
  })

  it('registers the public provider and searches through ctx.web via the fan-out', async () => {
    const fetchMock = routerFixture()
    vi.stubGlobal('fetch', fetchMock)

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, { softDeadlineMs: 500 })
    const result = await ctx.web.search({ query: 'example', maxResults: 5 })

    expect(result.truncated).toBe(false)
    // The fan-out merged Startpage's 2 results with DuckDuckGo's 2 (no URL
    // overlap, so all tie at rank 0 and engine order wins).
    expect(result.sources).toHaveLength(4)
    // Startpage answered (homepage handshake + POST search). DuckDuckGo was
    // queried too — every engine is fanned out in parallel.
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('startpage.com/sp/search'))).toBe(true)
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('html.duckduckgo.com'))).toBe(true)
    expect(result.sources[0]).toMatchObject({
      url: 'https://startpage.test/a',
      title: 'Startpage A',
      snippet: 'First description here.',
    })
    await fiber.dispose()
  })

  it('swaps the provider on loader/volatile-update and keeps in-flight searches alive', async () => {
    interface LiveState {
      engines: PublicEngineId[]
      timeoutMs: number
      userAgent: string
      softDeadlineMs: number
      hardDeadlineMs: number
      publicDeadlineMs: number
      browserFallback: boolean
      browserFallbackTimeoutMs: number
      maxRetries: number
      retryDelayMs: number
      failureCooldownMs: number
      engineBackoffMs: number
      maxEngineBackoffMs: number
      relaxPositiveConstraints: boolean
      maxConcurrentPerEngine: number
      snippetMaxChars: number
    }
    const state: LiveState = {
      engines: ['duckduckgo'],
      timeoutMs: 1000,
      userAgent: 'test-agent',
      softDeadlineMs: 500,
      hardDeadlineMs: 1000,
      publicDeadlineMs: 1000,
      browserFallback: false,
      browserFallbackTimeoutMs: 1000,
      maxRetries: 0,
      retryDelayMs: 10,
      failureCooldownMs: 0,
      engineBackoffMs: 0,
      maxEngineBackoffMs: 0,
      relaxPositiveConstraints: false,
      maxConcurrentPerEngine: 1,
      snippetMaxChars: 500,
    }
    const config: publicPlugin.Config = {
      engines: { get: () => state.engines },
      timeoutMs: { get: () => state.timeoutMs },
      userAgent: { get: () => state.userAgent },
      softDeadlineMs: { get: () => state.softDeadlineMs },
      hardDeadlineMs: { get: () => state.hardDeadlineMs },
      publicDeadlineMs: { get: () => state.publicDeadlineMs },
      browserFallback: { get: () => state.browserFallback },
      browserFallbackTimeoutMs: { get: () => state.browserFallbackTimeoutMs },
      maxRetries: { get: () => state.maxRetries },
      retryDelayMs: { get: () => state.retryDelayMs },
      failureCooldownMs: { get: () => state.failureCooldownMs },
      engineBackoffMs: { get: () => state.engineBackoffMs },
      maxEngineBackoffMs: { get: () => state.maxEngineBackoffMs },
      relaxPositiveConstraints: { get: () => state.relaxPositiveConstraints },
      maxConcurrentPerEngine: { get: () => state.maxConcurrentPerEngine },
      snippetMaxChars: { get: () => state.snippetMaxChars },
    }
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
      calls.push(url)
      if (url.includes('duckduckgo.com') || url.includes('mojeek.com')) await delay(150)
      return new Response('<html><body>No results found.</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }))

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, {
      inject: publicPlugin.inject,
      apply: (pluginCtx) => { publicPlugin.apply(pluginCtx, config) },
    })
    try {
      const first = ctx.web.search({ query: 'first' })
      await delay(20)
      state.engines = ['startpage']
      fiber.ctx.emit('loader/volatile-update', [['engines']])
      const second = ctx.web.search({ query: 'second' })
      const [firstResult, secondResult] = await Promise.allSettled([first, second])
      expect(firstResult.status).toBe('fulfilled')
      expect(secondResult.status).toBe('fulfilled')
      expect(calls.some(url => url.includes('duckduckgo.com'))).toBe(true)
      expect(calls.some(url => url.includes('startpage.com'))).toBe(true)
    } finally {
      await fiber.dispose()
    }
  })

  it('preserves the browser service receiver during challenge escalation', async () => {
    class BrowserProbe extends Service {
      readonly mode = 'receiver-preserved'

      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        return {
          html: `<div id="search"><a href="https://browser.test/result"><h3>${this.mode}</h3></a></div>`,
          status: 200,
          url,
        }
      }
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response('blocked', { status: 403 })))
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
    })
    try {
      await expect(ctx.web.search({ query: 'example' })).resolves.toMatchObject({
        sources: [{ url: 'https://browser.test/result', title: 'receiver-preserved' }],
      })
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it.each([
    {
      id: 'startpage' as const,
      html: '<div class="result"><a class="result-title result-link" href="https://browser.test/startpage">Startpage via browser</a></div>',
      title: 'Startpage via browser',
    },
    {
      id: 'duckduckgo' as const,
      html: '<div class="result"><a class="result__a" href="https://browser.test/duckduckgo">DuckDuckGo via browser</a></div>',
      title: 'DuckDuckGo via browser',
    },
  ])('routes a blocked $id search through the mounted browser service', async ({ id, html, title }) => {
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        return { html, status: 200, url }
      }
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response('blocked', { status: 403 })))
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: [id],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
    })
    try {
      await expect(ctx.web.search({ query: 'example' })).resolves.toMatchObject({
        sources: [{ url: `https://browser.test/${id}`, title }],
      })
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it('lets the web seam report locally discarded results as truncated', async () => {
    vi.stubGlobal('fetch', routerFixture())
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['duckduckgo'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
    })
    try {
      await expect(ctx.web.search({ query: 'example', maxResults: 1 })).resolves.toMatchObject({
        sources: [{ url: 'https://example.org/docs' }],
        truncated: true,
      })
    } finally {
      await fiber.dispose()
    }
  })

  it('prefers the configured provider over the deepseek default', async () => {
    const fetchMock = routerFixture()
    vi.stubGlobal('fetch', fetchMock)
    process.env.DSH_WEB_SEARCH_PROVIDER = 'deepseek-official'

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, { softDeadlineMs: 500 })
    const result = await ctx.web.search({ query: 'example', maxResults: 2 })
    expect(result.sources.length).toBeGreaterThan(0)
    // The public provider was selected, so Startpage was contacted.
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('startpage.com'))).toBe(true)
    await fiber.dispose()
    delete process.env.DSH_WEB_SEARCH_PROVIDER
  })
  it('plumbs relaxation and concurrency options through the plugin config', async () => {
    vi.stubGlobal('fetch', routerFixture())
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['duckduckgo'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
      relaxPositiveConstraints: true,
      maxConcurrentPerEngine: 2,
    })
    try {
      // Relaxation is opt-in end to end: the config flag flips the default.
      const relaxed = await ctx.web.search({ query: 'example site:missing.test' })
      expect(relaxed.sources).toHaveLength(2)
      // The seam forwards provider notices at runtime; the 0.2.2-rc.1
      // WebSearchResult type does not declare them yet.
      expect((relaxed as { notices?: readonly string[] }).notices)
        .toContain('no results matched `site:missing.test`; the constraint was relaxed')
    } finally {
      await fiber.dispose()
    }

    const strictCtx = new Context()
    await mountFiber(strictCtx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber: strictFiber } = await mountFiber(strictCtx, publicPlugin, {
      engines: ['duckduckgo'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
      maxConcurrentPerEngine: 2,
    })
    try {
      // Without the flag the same query empties with an explanation instead
      // of silently relaxing the user's constraint.
      const strict = await strictCtx.web.search({ query: 'example site:missing.test' })
      expect(strict.sources).toHaveLength(0)
      expect((strict as { notices?: readonly string[] }).notices)
        .toContain('every returned result was filtered out by `site:missing.test`')
    } finally {
      await strictFiber.dispose()
    }
  })

  it('plumbs snippetMaxChars through the plugin config and rejects invalid values', async () => {
    vi.stubGlobal('fetch', routerFixture())
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['startpage'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
      snippetMaxChars: 10,
    })
    try {
      const result = await ctx.web.search({ query: 'example' })
      expect(result.sources[0]?.snippet).toBe('First des…')
    } finally {
      await fiber.dispose()
    }
    expect(() => publicPlugin.Config({ snippetMaxChars: -1 })).toThrow()
  })

  it('resolves the browser bridge when the browser service mounts after the provider', async () => {
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        return {
          html: '<div id="search"><a href="https://browser.test/late"><h3>Mounted Late</h3></a></div>',
          status: 200,
          url,
        }
      }
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response('blocked', { status: 403 })))
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
    })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    try {
      await expect(ctx.web.search({ query: 'example' })).resolves.toMatchObject({
        sources: [{ url: 'https://browser.test/late', title: 'Mounted Late' }],
      })
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it('rejects an incompatible browser scraper response at the live service boundary', async () => {
    class InvalidBrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(): Promise<{ html: number; status: string; url: null }> {
        return { html: 42, status: 'ok', url: null }
      }
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response('blocked', { status: 403 })))
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      maxRetries: 0,
    })
    const { fiber: browserFiber } = await mountFiber(ctx, InvalidBrowserProbe)
    try {
      await expect(ctx.web.search({ query: 'example' })).rejects.toMatchObject({
        code: 'WEB_PROVIDER_ERROR',
        message: expect.stringContaining('browser escalation returned an invalid page'),
      })
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it('unloads cleanly and remounts with the browser bridge in a fresh context', async () => {
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        return {
          html: '<div id="search"><a href="https://browser.test/again"><h3>Remounted</h3></a></div>',
          status: 200,
          url,
        }
      }
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response('blocked', { status: 403 })))
    const mount = async () => {
      const ctx = new Context()
      await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
      const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
      const { fiber } = await mountFiber(ctx, publicPlugin, {
        engines: ['google'],
        softDeadlineMs: 50,
        hardDeadlineMs: 500,
        maxRetries: 0,
      })
      return { ctx, fiber, browserFiber }
    }

    const first = await mount()
    await expect(first.ctx.web.search({ query: 'example' })).resolves.toMatchObject({
      sources: [{ url: 'https://browser.test/again' }],
    })
    await first.fiber.dispose()
    await first.browserFiber.dispose()

    const second = await mount()
    try {
      await expect(second.ctx.web.search({ query: 'example' })).resolves.toMatchObject({
        sources: [{ url: 'https://browser.test/again' }],
      })
    } finally {
      await second.fiber.dispose()
      await second.browserFiber.dispose()
    }
  })

  it('exposes the search-proxy service and falls back to the browser lane after a public-lane failure', async () => {
    const googlePage = enginePages.find(page => page.id === 'google')!
    const fetchMock = vi.fn(async () => new Response('<html><body>unrecognized page</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const scrape = vi.fn(async (url: string) => ({ html: googlePage.resultHtml, status: 200, url }))
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        return scrape(url)
      }
    }

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 1000,
      publicDeadlineMs: 500,
      browserFallback: true,
      browserFallbackTimeoutMs: 500,
      maxRetries: 0,
      failureCooldownMs: 0,
      engineBackoffMs: 0,
    })
    try {
      const service: SearchProxyFace | undefined = ctx.get('search-proxy')
      expect(service?.id).toBe(PUBLIC_PROVIDER_ID)
      expect(service?.available()).toBe(true)
      expect(typeof service?.search).toBe('function')
      const result = await ctx.web.search({ query: googlePage.query })
      expect(result.sources).toEqual([SEARCH_SOURCE])
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(scrape).toHaveBeenCalledTimes(1)
      expect(scrape.mock.calls[0]?.[0]).toContain('google.com/search')
      expect((result as { notices?: readonly string[] }).notices)
        .toEqual([expect.stringContaining('used the browser fallback lane')])
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it('uses the browser lane when the public lane is inside its all-failed cooldown', async () => {
    const googlePage = enginePages.find(page => page.id === 'google')!
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html><body>unrecognized page</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })))
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        return { html: googlePage.resultHtml, status: 200, url }
      }
    }

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 2000,
      publicDeadlineMs: 500,
      browserFallback: true,
      browserFallbackTimeoutMs: 500,
      maxRetries: 0,
      failureCooldownMs: 60_000,
      engineBackoffMs: 60_000,
    })
    try {
      // No browser service yet: the public lane fails with an invalid response
      // and arms both its engine breaker and the aggregate cooldown.
      await expect(ctx.web.search({ query: googlePage.query })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
      const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
      try {
        // Second search fast-fails inside the public cooldown; the browser lane
        // has fresh health and returns results instead of surfacing the cooldown.
        const result = await ctx.web.search({ query: googlePage.query })
        expect(result.sources).toEqual([SEARCH_SOURCE])
        expect((result as { notices?: readonly string[] }).notices)
          .toEqual([expect.stringContaining('rate limited')])
      } finally {
        await browserFiber.dispose()
      }
    } finally {
      await fiber.dispose()
    }
  })

  it('does not fall back to the browser for an accepted no-results page', async () => {
    const ddgPage = enginePages.find(page => page.id === 'duckduckgo')!
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      queryEchoPage(ddgPage.query, '<p>No results found.</p>'),
      { status: 200, headers: { 'content-type': 'text/html' } },
    )))
    const scrape = vi.fn()
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        scrape(url)
        return { html: ddgPage.resultHtml, status: 200, url }
      }
    }

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['duckduckgo'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      publicDeadlineMs: 400,
      browserFallback: true,
      maxRetries: 0,
    })
    try {
      await expect(ctx.web.search({ query: ddgPage.query })).resolves.toEqual({ sources: [], truncated: false })
      expect(scrape).not.toHaveBeenCalled()
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it('keeps the public failure when browser fallback is disabled', async () => {
    const googlePage = enginePages.find(page => page.id === 'google')!
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html><body>unrecognized page</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })))
    const scrape = vi.fn()
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        scrape(url)
        return { html: googlePage.resultHtml, status: 200, url }
      }
    }

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      browserFallback: false,
      maxRetries: 0,
    })
    try {
      await expect(ctx.web.search({ query: googlePage.query })).rejects.toMatchObject({
        code: 'WEB_PROVIDER_ERROR',
        message: expect.stringContaining('unrecognized search HTML'),
      })
      expect(scrape).not.toHaveBeenCalled()
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it('does not run the browser fallback after the caller aborts', async () => {
    const googlePage = enginePages.find(page => page.id === 'google')!
    vi.stubGlobal('fetch', vi.fn())
    const scrape = vi.fn()
    class BrowserProbe extends Service {
      constructor(ctx: Context) {
        super(ctx, 'browser')
      }

      async fetchPageHtml(url: string): Promise<{ html: string; status: number; url: string }> {
        scrape(url)
        return { html: googlePage.resultHtml, status: 200, url }
      }
    }

    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber: browserFiber } = await mountFiber(ctx, BrowserProbe)
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      browserFallback: true,
      maxRetries: 0,
    })
    try {
      const controller = new AbortController()
      controller.abort()
      await expect(ctx.web.search({ query: googlePage.query }, controller.signal))
        .rejects.toMatchObject({ code: 'WEB_ABORTED' })
      expect(scrape).not.toHaveBeenCalled()
    } finally {
      await fiber.dispose()
      await browserFiber.dispose()
    }
  })

  it('keeps the original public failure when no browser service is mounted', async () => {
    const googlePage = enginePages.find(page => page.id === 'google')!
    vi.stubGlobal('fetch', vi.fn(async () => new Response('blocked', { status: 403 })))
    const ctx = new Context()
    await mountFiber(ctx, WebRuntime, { searchProvider: PUBLIC_PROVIDER_ID })
    const { fiber } = await mountFiber(ctx, publicPlugin, {
      engines: ['google'],
      softDeadlineMs: 50,
      hardDeadlineMs: 500,
      browserFallback: true,
      maxRetries: 0,
    })
    try {
      await expect(ctx.web.search({ query: googlePage.query })).rejects.toMatchObject({
        code: 'WEB_PROVIDER_ERROR',
        message: expect.stringContaining('no browser service mounted'),
      })
    } finally {
      await fiber.dispose()
    }
  })
})
