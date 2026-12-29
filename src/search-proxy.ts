/**
 * `search-proxy`: the single search orchestrator registered with `ctx.web`
 * (provider id `public`). It runs the credential-free public engine fan-out
 * first and, when that lane cannot produce an accepted result, falls back to a
 * browser-only lane that loads the same engine search pages through the host
 * `ctx.browser` service.
 *
 * The browser lane is opt-in-configurable and skipped when no browser service
 * is mounted, when the caller aborts, or when the overall deadline is already
 * exhausted. Both lanes share one overall budget; the public lane is capped by
 * `publicDeadlineMs` so a hung public fan-out leaves room for the fallback.
 * @module @hy-sde-org/dsh-web-search-public/search-proxy
 */

import { WebError } from '@deepseek-ai/dsh-web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from '@deepseek-ai/dsh-web'
import { PUBLIC_PROVIDER_ID, PublicSearchProvider } from './provider.ts'

/** Whether the browser fallback lane is enabled by default. */
export const DEFAULT_BROWSER_FALLBACK = true

/**
 * Default upper bound (ms) for the public-engine lane before the orchestrator
 * falls back to the browser. The overall `hardDeadlineMs` still wins when it
 * is smaller.
 */
export const DEFAULT_PUBLIC_DEADLINE_MS = 20_000

/**
 * Default cap (ms) for the browser-only fallback lane. The remaining overall
 * `hardDeadlineMs` budget still wins when it is smaller.
 */
export const DEFAULT_BROWSER_FALLBACK_TIMEOUT_MS = 20_000

/** Resolved options for one `SearchProxy` instance. */
export interface SearchProxyOptions {
  /** Public fan-out lane (plain fetch with per-engine browser escalation). */
  readonly publicLane: PublicSearchProvider
  /** Browser-only lane (engines forced through `ctx.browser`). */
  readonly browserLane: PublicSearchProvider
  /** Overall budget for the whole search across both lanes. */
  readonly hardDeadlineMs: number
  /** Upper bound for the public lane; the overall budget still caps it. */
  readonly publicDeadlineMs: number
  /** Whether the browser fallback lane may run after a public-lane failure. */
  readonly browserFallback: boolean
  /** Upper bound for the browser lane; the remaining overall budget caps it. */
  readonly browserFallbackTimeoutMs: number
  /** Cheap local check that the host browser scraper is usable right now. */
  readonly browserAvailable: () => boolean
}

/** Service face exposed on `ctx.get('search-proxy')`. */
export interface SearchProxyFace extends WebSearchProvider {
  /** Wait for in-flight work to settle without aborting it. */
  whenIdle(): Promise<void>
  /** Abort in-flight work and wait for it to settle. */
  dispose(): Promise<void>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function appendNotice(result: WebSearchResult, notice: string): WebSearchResult {
  const existing = 'notices' in result && Array.isArray(result.notices)
    ? result.notices.filter((item): item is string => typeof item === 'string')
    : []
  const notices = [...existing, notice]
  return { ...result, ...(notices.length > 0 ? { notices } : {}) }
}

/** The single `ctx.web` provider; owns public first, browser fallback second. */
export class SearchProxy implements SearchProxyFace {
  readonly id = PUBLIC_PROVIDER_ID

  constructor(private readonly options: SearchProxyOptions) {}

  get title(): string {
    return this.options.publicLane.title
  }

  get description(): NonNullable<WebSearchProvider['description']> {
    return this.options.publicLane.description
  }

  /** Usable whenever the public lane has configured engines. */
  available(): boolean {
    return this.options.publicLane.available()
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (signal?.aborted) throw new WebError('public web search aborted', 'WEB_ABORTED')
    const deadlineAt = Date.now() + this.options.hardDeadlineMs
    const publicBudget = Math.min(this.options.publicDeadlineMs, this.options.hardDeadlineMs)

    let publicError: unknown
    try {
      return await this.options.publicLane.searchWithin(request, signal, publicBudget)
    } catch (error) {
      publicError = error
      // Caller cancellation is terminal; a non-provider error is not a public
      // lane outage the browser lane should paper over.
      if (!this.options.browserFallback || signal?.aborted) throw error
      if (!(error instanceof WebError) || error.code !== 'WEB_PROVIDER_ERROR') throw error
    }

    if (!this.options.browserAvailable()) throw publicError
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) throw publicError
    const browserBudget = Math.min(this.options.browserFallbackTimeoutMs, remaining)

    try {
      const result = await this.options.browserLane.searchWithin(request, signal, browserBudget)
      return appendNotice(
        result,
        `public search failed (${errorMessage(publicError)}); used the browser fallback lane`,
      )
    } catch (fallbackError) {
      if (signal?.aborted || (fallbackError instanceof WebError && fallbackError.code === 'WEB_ABORTED')) {
        throw fallbackError
      }
      throw new WebError(
        `${errorMessage(publicError)}; browser fallback failed: ${errorMessage(fallbackError)}`,
        'WEB_PROVIDER_ERROR',
      )
    }
  }

  async whenIdle(): Promise<void> {
    await Promise.allSettled([
      this.options.publicLane.whenIdle(),
      this.options.browserLane.whenIdle(),
    ])
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([
      this.options.publicLane.dispose(),
      this.options.browserLane.dispose(),
    ])
  }
}
