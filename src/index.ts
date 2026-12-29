/**
 * `@hy-sde-org/dsh-web-search-public`: registers the `search-proxy` service
 * and a credential-free `WebSearchProvider` (provider id `public`) with
 * `ctx.web`. The provider fans one query out to all anonymous engines
 * concurrently (Startpage → DuckDuckGo → Ecosia → Google → Mojeek) and
 * consolidates the answers by cross-engine consensus, bounding the call with a
 * soft/hard deadline pair, so no API key or credential is required. When the
 * public lane fails or is cooling down, `search-proxy` can fall back to a
 * browser-only lane driving the bundled `ctx.browser` service. The same row
 * also registers a browser-backed `WebFetchProvider` (provider id `public`)
 * so `web_fetch` follows redirects, renders JavaScript, and avoids the
 * built-in direct fetcher's 403/redirect failures.
 * @module @hy-sde-org/dsh-web-search-public
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
// Type-only: the Loader's `loader/volatile-update` event for live Config edits.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import type { } from '@deepseek-ai/dsh-web'
import { createEngines } from './engines/index.ts'
import {
  BrowserUnavailableError,
  type LoadedHtmlPage,
  type PageScraper,
  type PageScraperOptions,
} from './engines/browser-page.ts'
import {
  DEFAULT_ENGINE_BACKOFF_MS,
  DEFAULT_FAILURE_COOLDOWN_MS,
  DEFAULT_MAX_ENGINE_BACKOFF_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_SNIPPET_MAX_CHARS,
  HARD_DEADLINE_MS,
  PUBLIC_PROVIDER_ID,
  PublicSearchProvider,
  SOFT_DEADLINE_MS,
} from './provider.ts'
import {
  DEFAULT_BROWSER_FALLBACK,
  DEFAULT_BROWSER_FALLBACK_TIMEOUT_MS,
  DEFAULT_PUBLIC_DEADLINE_MS,
  SearchProxy,
  type SearchProxyFace,
} from './search-proxy.ts'
import {
  BrowserFetchProvider,
  DEFAULT_FETCH_TIMEOUT_MS,
  MAX_FETCH_HTML_CHARS,
} from './fetch-provider.ts'
import { registerUpdateRoute } from './self-update.ts'
import { EngineSearchFailure, type PublicEngineId } from './types.ts'
import {
  DEFAULT_ENGINE_ORDER,
  DEFAULT_ENGINE_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  PUBLIC_ENGINE_IDS,
} from './types.ts'

export { PUBLIC_PROVIDER_ID, dedupKey, mergeSources, PublicSearchProvider } from './provider.ts'
export type { PublicSearchProviderOptions, MergedSource } from './provider.ts'
export {
  DEFAULT_ENGINE_BACKOFF_MS,
  DEFAULT_FAILURE_COOLDOWN_MS,
  DEFAULT_MAX_ENGINE_BACKOFF_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_SNIPPET_MAX_CHARS,
  HARD_DEADLINE_MS,
  SOFT_DEADLINE_MS,
} from './provider.ts'
export {
  DEFAULT_BROWSER_FALLBACK,
  DEFAULT_BROWSER_FALLBACK_TIMEOUT_MS,
  DEFAULT_PUBLIC_DEADLINE_MS,
  SearchProxy,
} from './search-proxy.ts'
export type { SearchProxyOptions, SearchProxyFace } from './search-proxy.ts'
export { createEngines } from './engines/index.ts'
export type { EngineFactoryOptions } from './engines/index.ts'
export { chromeUserAgent, latestMajor } from './engines/browser-headers.ts'
export type { CadenceBrowser, OperatingSystem } from './engines/browser-headers.ts'
export {
  BrowserFetchProvider,
  DEFAULT_FETCH_LOAD_WAIT_MS,
  DEFAULT_FETCH_TIMEOUT_MS,
  MAX_FETCH_HTML_CHARS,
  PUBLIC_FETCH_PROVIDER_ID,
  WEB_FETCH_MAX_URL_LENGTH,
} from './fetch-provider.ts'
export type { BrowserFetchProviderOptions } from './fetch-provider.ts'
export {
  DEFAULT_ENGINE_ORDER,
  DEFAULT_ENGINE_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  PUBLIC_ENGINE_IDS,
} from './types.ts'
export type { PublicEngine, PublicEngineId } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The single search orchestrator: public lane first, browser fallback second. */
    'search-proxy': SearchProxyFace
  }
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'search-proxy'

/** The web seam this provider registers into. */
export const inject = ['web']

/**
 * Plugin config. Every field is a live `Volatile` reference so the Host
 * settings form can edit it without restarting the plugin; `apply` builds a
 * fresh orchestrator on `loader/volatile-update`.
 */
export interface Config {
  /** Per-engine transport timeout (ms). Default: 30000. Each engine also dies here even if it ignores aggregate cancellation. */
  readonly timeoutMs: Volatile<number>
  /** Engine ids the fan-out races in this order (the tiebreak for consensus ties);
   * unlisted engines stay disabled. Default: startpage, duckduckgo, ecosia, google, mojeek.
   * An explicit empty array is rejected at activation and ignored on live edit. */
  readonly engines: Volatile<PublicEngineId[]>
  /** User-Agent sent to the engines. Defaults to a browser-shaped constant. */
  readonly userAgent: Volatile<string>
  /** Soft aggregate deadline (ms): return as soon as all engines settled or this passes with ≥1 success. Default: 5000. */
  readonly softDeadlineMs: Volatile<number>
  /** Hard aggregate deadline (ms): the overall budget across both lanes, retries,
   * and their backoff — past it the call returns whatever it has, even nothing. Default: 30000. */
  readonly hardDeadlineMs: Volatile<number>
  /** Upper bound (ms) for the public-engine lane before the browser fallback can
   * run. The overall hardDeadlineMs still caps it. Default: 20000. */
  readonly publicDeadlineMs: Volatile<number>
  /** Whether to fall back to a browser-only lane when the public lane fails.
   * Requires the mounted ctx.browser service. Default: true. */
  readonly browserFallback: Volatile<boolean>
  /** Maximum budget (ms) for the browser fallback lane. The remaining overall
   * hardDeadlineMs budget still caps it. Default: 20000. */
  readonly browserFallbackTimeoutMs: Volatile<number>
  /**
   * Retries for the all-engines-failed aggregate when at least one engine died
   * from a retryable transport failure (HTTP 5xx, timeout, network failure).
   * Each retry re-runs the whole fan-out after a backoff, so a short engine
   * throttle that strips the first attempt still yields results. Hard blocks
   * (HTTP 4xx) are never retried — they open the per-engine breaker instead.
   * Default: 1. 0 disables.
   */
  readonly maxRetries: Volatile<number>
  /** Base delay before retry #1 (ms), doubled per attempt. Default: 2000. */
  readonly retryDelayMs: Volatile<number>
  /**
   * Fast-fail window (ms) after a retry-exhausted / all-engines-down failure:
   * searches in this window return a "retry in about Ns" error instead of
   * re-blasting engines that just throttled us. Default: 300000 (5 min).
   * 0 disables.
   */
  readonly failureCooldownMs: Volatile<number>
  /**
   * Base per-engine circuit-breaker window (ms): an engine that hard-blocks
   * (HTTP 4xx), answers with a challenge wall, or hangs past the aggregate
   * deadline is skipped for this long instead of being re-blasted on every
   * search. Doubles per consecutive trip
   * up to maxEngineBackoffMs; resets after a successful probe. Default: 300000
   * (5 min). 0 disables the per-engine breaker.
   */
  readonly engineBackoffMs: Volatile<number>
  /** Cap for the doubled per-engine circuit-breaker window. Default: 3600000 (1h). */
  readonly maxEngineBackoffMs: Volatile<number>
  /**
   * When a positive query constraint (site/inurl/intitle/intext/filetype) would
   * erase every remaining source, relax it (reported via the result's
   * `notices`) instead of returning an empty result. Negative filters are
   * never relaxed. Default: false (explicit intent is honored strictly).
   */
  readonly relaxPositiveConstraints: Volatile<boolean>
  /**
   * Maximum in-flight engine operations per engine, shared across all
   * concurrent searches; extra operations queue for a slot, bounded by the
   * aggregate hard deadline. Default: 1; 0 disables the limiter.
   */
  readonly maxConcurrentPerEngine: Volatile<number>
  /**
   * Maximum length (characters, including the trailing `…`) of each returned
   * source snippet. Longer snippets are cut without splitting a surrogate pair.
   * Default: 500; 0 disables truncation.
   */
  readonly snippetMaxChars: Volatile<number>
}

export const Config = z.object({
  timeoutMs: z.number().step(1).min(1000).default(DEFAULT_ENGINE_TIMEOUT_MS).volatile(),
  engines: z.array(z.union(PUBLIC_ENGINE_IDS)).default([...DEFAULT_ENGINE_ORDER]).volatile(),
  userAgent: z.string().default(DEFAULT_USER_AGENT).volatile(),
  softDeadlineMs: z.number().step(1).min(1).default(SOFT_DEADLINE_MS).volatile(),
  hardDeadlineMs: z.number().step(1).min(1).default(HARD_DEADLINE_MS).volatile(),
  publicDeadlineMs: z.number().step(1).min(1).default(DEFAULT_PUBLIC_DEADLINE_MS).volatile(),
  browserFallback: z.boolean().default(DEFAULT_BROWSER_FALLBACK).volatile(),
  browserFallbackTimeoutMs: z.number().step(1).min(1).default(DEFAULT_BROWSER_FALLBACK_TIMEOUT_MS).volatile(),
  maxRetries: z.number().step(1).min(0).default(DEFAULT_MAX_RETRIES).volatile(),
  retryDelayMs: z.number().step(1).min(1).default(DEFAULT_RETRY_DELAY_MS).volatile(),
  failureCooldownMs: z.number().step(1).min(0).default(DEFAULT_FAILURE_COOLDOWN_MS).volatile(),
  engineBackoffMs: z.number().step(1).min(0).default(DEFAULT_ENGINE_BACKOFF_MS).volatile(),
  maxEngineBackoffMs: z.number().step(1).min(0).default(DEFAULT_MAX_ENGINE_BACKOFF_MS).volatile(),
  relaxPositiveConstraints: z.boolean().default(false).volatile(),
  maxConcurrentPerEngine: z.number().step(1).min(0).default(1).volatile(),
  snippetMaxChars: z.number().step(1).min(0).default(DEFAULT_SNIPPET_MAX_CHARS).volatile(),
})

/** Configured timeout and deadlines must be positive integers; hard must not precede soft. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`web-search-public: ${name} must be a positive integer`)
  }
}

/** Configured retry/cooldown values must be non-negative integers. */
function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`web-search-public: ${name} must be a non-negative integer`)
  }
}

/** Whether a value exposes the optional host browser scraper method. */
function hasPageScraper(value: unknown): value is {
  fetchPageHtml(url: string, options: PageScraperOptions): Promise<unknown>
} {
  return typeof value === 'object'
    && value !== null
    && 'fetchPageHtml' in value
    && typeof value.fetchPageHtml === 'function'
}

/** Validate the actual host response before an engine trusts it as rendered HTML. */
function isLoadedHtmlPage(value: unknown): value is LoadedHtmlPage {
  return typeof value === 'object'
    && value !== null
    && 'html' in value
    && typeof value.html === 'string'
    && 'status' in value
    && typeof value.status === 'number'
    && 'url' in value
    && typeof value.url === 'string'
}

/** Read the mounted `ctx.browser` service without throwing when it is absent. */
function mountedBrowser(ctx: Context): unknown {
  try {
    return ctx.get('browser')
  } catch {
    return undefined
  }
}

/**
 * Browser escalation resolves and validates the live host service lazily. A
 * missing service remains an expected optional-capability failure; a method or
 * response mismatch is an invalid engine response instead of unchecked data.
 */
function resolveBrowserScraper(ctx: Context): PageScraper {
  return async (url, options) => {
    const browser = mountedBrowser(ctx)
    if (!hasPageScraper(browser)) throw new BrowserUnavailableError()
    const page = await browser.fetchPageHtml(url, options)
    if (!isLoadedHtmlPage(page)) {
      throw new EngineSearchFailure(
        'invalidResponse',
        'browser escalation returned an invalid page; expected string html/url and numeric status',
      )
    }
    return page
  }
}

/**
 * Resolve the live `ctx.browser` page loader for the `web_fetch` provider.
 * A missing browser service is reported as its own failure so the provider can
 * emit a clear "enable the browser row" error; invalid host responses are
 * rejected before page HTML reaches `ctx.web`.
 */
function resolveFetchScraper(ctx: Context): PageScraper {
  return async (url, options) => {
    const browser = mountedBrowser(ctx)
    if (!hasPageScraper(browser)) throw new BrowserUnavailableError()
    const page = await browser.fetchPageHtml(url, options)
    if (!isLoadedHtmlPage(page)) {
      throw new Error('browser fetch returned an invalid page; expected string html/url and numeric status')
    }
    return page
  }
}

/** Resolved, validated values for one orchestrator instance. */
interface ResolvedConfig {
  engines: PublicEngineId[]
  userAgent: string
  timeoutMs: number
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

/** Read and validate the current value of every volatile config reference. */
function readConfig(config: Config): ResolvedConfig {
  const engines = [...config.engines.get()]
  if (engines.length === 0) {
    throw new Error(
      'web-search-public: engines must include at least one engine id; omit engines for the default set',
    )
  }
  const rawUserAgent = config.userAgent.get()
  const userAgent = rawUserAgent.length > 0 ? rawUserAgent : DEFAULT_USER_AGENT
  const timeoutMs = config.timeoutMs.get()
  const softDeadlineMs = config.softDeadlineMs.get()
  const hardDeadlineMs = config.hardDeadlineMs.get()
  const publicDeadlineMs = config.publicDeadlineMs.get()
  const browserFallback = config.browserFallback.get()
  const browserFallbackTimeoutMs = config.browserFallbackTimeoutMs.get()
  const maxRetries = config.maxRetries.get()
  const retryDelayMs = config.retryDelayMs.get()
  const failureCooldownMs = config.failureCooldownMs.get()
  const engineBackoffMs = config.engineBackoffMs.get()
  const maxEngineBackoffMs = config.maxEngineBackoffMs.get()
  const relaxPositiveConstraints = config.relaxPositiveConstraints.get()
  const maxConcurrentPerEngine = config.maxConcurrentPerEngine.get()
  const snippetMaxChars = config.snippetMaxChars.get()
  assertPositiveInteger('timeoutMs', timeoutMs)
  assertPositiveInteger('softDeadlineMs', softDeadlineMs)
  assertPositiveInteger('hardDeadlineMs', hardDeadlineMs)
  assertPositiveInteger('publicDeadlineMs', publicDeadlineMs)
  assertPositiveInteger('browserFallbackTimeoutMs', browserFallbackTimeoutMs)
  assertNonNegativeInteger('maxRetries', maxRetries)
  assertPositiveInteger('retryDelayMs', retryDelayMs)
  assertNonNegativeInteger('failureCooldownMs', failureCooldownMs)
  assertNonNegativeInteger('engineBackoffMs', engineBackoffMs)
  assertNonNegativeInteger('maxEngineBackoffMs', maxEngineBackoffMs)
  assertNonNegativeInteger('maxConcurrentPerEngine', maxConcurrentPerEngine)
  assertNonNegativeInteger('snippetMaxChars', snippetMaxChars)
  if (hardDeadlineMs < softDeadlineMs) {
    throw new Error('web-search-public: hardDeadlineMs must be >= softDeadlineMs')
  }
  if (maxEngineBackoffMs < engineBackoffMs) {
    throw new Error('web-search-public: maxEngineBackoffMs must be >= engineBackoffMs')
  }
  return {
    engines,
    userAgent,
    timeoutMs,
    softDeadlineMs,
    hardDeadlineMs,
    publicDeadlineMs,
    browserFallback,
    browserFallbackTimeoutMs,
    maxRetries,
    retryDelayMs,
    failureCooldownMs,
    engineBackoffMs,
    maxEngineBackoffMs,
    relaxPositiveConstraints,
    maxConcurrentPerEngine,
    snippetMaxChars,
  }
}

/** Build one orchestrator instance from the current config snapshot. */
function buildSearchProxy(ctx: Context, config: Config): SearchProxy {
  const values = readConfig(config)
  const scraper = resolveBrowserScraper(ctx)
  const common = {
    timeoutMs: values.timeoutMs,
    softDeadlineMs: values.softDeadlineMs,
    maxRetries: values.maxRetries,
    retryDelayMs: values.retryDelayMs,
    failureCooldownMs: values.failureCooldownMs,
    engineBackoffMs: values.engineBackoffMs,
    maxEngineBackoffMs: values.maxEngineBackoffMs,
    relaxPositiveConstraints: values.relaxPositiveConstraints,
    maxConcurrentPerEngine: values.maxConcurrentPerEngine,
    snippetMaxChars: values.snippetMaxChars,
  }
  const publicLane = new PublicSearchProvider({
    engines: createEngines(values.engines, values.userAgent, scraper),
    ...common,
    hardDeadlineMs: values.publicDeadlineMs,
  })
  const browserLane = new PublicSearchProvider({
    engines: createEngines(values.engines, values.userAgent, scraper, { browserOnly: true }),
    ...common,
    hardDeadlineMs: values.browserFallbackTimeoutMs,
  })
  return new SearchProxy({
    publicLane,
    browserLane,
    hardDeadlineMs: values.hardDeadlineMs,
    publicDeadlineMs: values.publicDeadlineMs,
    browserFallback: values.browserFallback,
    browserFallbackTimeoutMs: values.browserFallbackTimeoutMs,
    browserAvailable: () => hasPageScraper(mountedBrowser(ctx)),
  })
}

interface ConfigurableSettings {
  configure(presentation: { auto?: boolean }, owner: unknown): () => void
}

/** Whether a service exposes the Host settings presentation hook. */
function isConfigurableSettings(value: unknown): value is ConfigurableSettings {
  return typeof value === 'object'
    && value !== null
    && 'configure' in value
    && typeof value.configure === 'function'
}

/** Tell the Host a dedicated configuration page renders this plugin's volatile fields. */
function configureSettingsPresentation(ctx: Context): void {
  ctx.inject(['settings'], (scope) => {
    const settings = scope.get('settings')
    if (!isConfigurableSettings(settings)) return
    scope.effect(() => settings.configure({ auto: false }, ctx.fiber), 'web-search-public: settings presentation')
  })
}

/** Register the `search-proxy` service and the public search provider with `ctx.web`. */
export function apply(ctx: Context, config: Config): void {
  configureSettingsPresentation(ctx)
  let current = buildSearchProxy(ctx, config)
  const retiring = new Set<SearchProxy>()

  const service: SearchProxyFace = {
    id: PUBLIC_PROVIDER_ID,
    get title() {
      return current.title
    },
    get description() {
      return current.description
    },
    available: () => current.available(),
    search: (request, signal) => current.search(request, signal),
    whenIdle: () => current.whenIdle(),
    dispose: async () => {
      const proxies = [current, ...retiring]
      retiring.clear()
      await Promise.allSettled(proxies.map(proxy => proxy.dispose()))
    },
  }
  ctx.provide('search-proxy', service)

  // The registered descriptor delegates to the current instance so a live
  // config edit can swap orchestrators without unregistering the public id.
  ctx.web.registerSearchProvider({
    id: PUBLIC_PROVIDER_ID,
    title: current.title,
    description: current.description,
    available: () => current.available(),
    search: (request, signal) => current.search(request, signal),
  })

  // Fetch has its own provider map in ctx.web; the same id serves the browser
  // fetch provider so a profile can select `public` for both web capabilities.
  ctx.web.registerFetchProvider(new BrowserFetchProvider({
    scrape: resolveFetchScraper(ctx),
    timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
    maxHtmlChars: MAX_FETCH_HTML_CHARS,
  }))

  registerUpdateRoute(ctx)

  ctx.on('loader/volatile-update', () => {
    let next: SearchProxy
    try {
      next = buildSearchProxy(ctx, config)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`web-search-public: ignored invalid live configuration: ${message}`)
      return
    }
    const previous = current
    current = next
    retiring.add(previous)
    // In-flight searches finish against the previous snapshot; new searches
    // use the updated one immediately.
    void previous.whenIdle()
      .then(() => previous.dispose())
      .catch(() => previous.dispose())
      .finally(() => { retiring.delete(previous) })
  })

  // Unloading aborts in-flight searches and drains every instance (async
  // disposers are awaited by the loader) instead of abandoning requests.
  ctx.effect(() => async () => {
    const proxies = [current, ...retiring]
    retiring.clear()
    await Promise.allSettled(proxies.map(proxy => proxy.dispose()))
  }, 'search-proxy: drain in-flight searches')
}
