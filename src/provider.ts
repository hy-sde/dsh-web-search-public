/**
 * `PublicSearchProvider`: a `WebSearchProvider` that fans one query out to all
 * the credential-free public engines concurrently — Startpage → DuckDuckGo →
 * Ecosia → Google → Mojeek — and consolidates their answers. No API key or
 * credential is required. The fan-out races three exits and returns at the
 * earliest: every engine settled; the soft deadline elapsed with at least one
 * success in hand; the hard deadline elapsed regardless. Sources are
 * deduplicated across engines and ranked by cross-engine consensus (how many
 * engines returned a URL — one vote per engine per canonical URL), then by
 * best per-engine rank. Individual engine failures are tolerated; the call
 * fails only when no engine accepted the search.
 *
 * Engine outcomes are structured ({@link EngineSearchFailure} kinds), not
 * message-regexed: a challenge wall trips that engine's circuit breaker
 * immediately, HTTP 4xx is a hard block, HTTP 5xx/timeouts/network failures
 * are retryable, and an accepted empty page is a *success* — `[]` is reserved
 * for an accepted empty search, never for "everything failed". The hard
 * deadline is one overall budget across every retry attempt, and the provider
 * returns the full merged list (the web seam caps it to `request.maxResults`
 * and flags truncation there). Unloading drains: `dispose()` aborts in-flight
 * searches and waits for them to settle.
 * @module @hy-sde-org/dsh-web-search-public/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@deepseek-ai/dsh-web'
import { Cause, Data, Effect, Scheduler } from '@hy-sde-org/effect'
import { EngineSearchFailure } from './types.ts'
import type { PublicEngine, PublicEngineId } from './types.ts'
import {
  applyQueryConstraints,
  normalizePublicSearchRequest,
  unsupportedQueryConstraints,
  type NormalizedPublicSearchRequest,
  type StructuredQuery,
} from './query.ts'

/**
 * Error channel for one engine's failed search. Tagged so the effect error
 * stays typed; it is recovered into a structured attempt kind immediately
 * inside the attempt effect and never escapes.
 */
class EngineSearchError extends Data.TaggedError('EngineSearchError')<{ readonly cause: unknown }> { }

/**
 * Effect's default scheduler dispatches on `setImmediate`; the sync scheduler
 * dispatches on `queueMicrotask`, which vitest's fake timers do not mock. The
 * family's tests use fake timers heavily, so every plugin-side Effect runtime
 * must pin the sync scheduler or cancel-without-advancing tests deadlock.
 */
const syncScheduler = new Scheduler.MixedScheduler('sync')

/** Stable id this provider registers under in `ctx.web`. */
export const PUBLIC_PROVIDER_ID = 'public'

/**
 * Soft aggregate deadline (ms): past this point the fan-out returns as soon as
 * it has at least one engine's sources. Fast HTML engines answer well under
 * this; the deadline is the latency floor for stragglers the aggregate waits
 * on to enrich consensus.
 */
export const SOFT_DEADLINE_MS = 5_000

/**
 * Hard aggregate deadline (ms): the OVERALL budget for one `search` call —
 * shared across every retry attempt and its backoff — after which the fan-out
 * returns whatever it has, even nothing, so one pathologically slow engine can
 * never pin the call to the search-tool budget.
 */
export const HARD_DEADLINE_MS = 30_000

/**
 * Retries for the all-engines-failed aggregate when at least one engine died
 * from a *retryable* transport failure (HTTP 5xx, a timeout, or a network-level
 * fetch failure). A retry re-runs the whole fan-out after a backoff, so a short
 * engine throttle that strips the first attempt still yields results. Hard
 * blocks (HTTP 4xx — the anti-bot rate-limit signature) and challenge walls are
 * never retried: they open that engine's circuit breaker instead. 0 disables
 * retrying.
 */
export const DEFAULT_MAX_RETRIES = 1

/** Base delay before retry #1 (ms); doubles on each subsequent attempt. */
export const DEFAULT_RETRY_DELAY_MS = 2_000

/**
 * Fast-fail window (ms) after an all-engines-down failure (retry exhausted, or
 * every engine hard-blocked/tripped): searches in this window return a clear
 * "retry in about Ns" error instead of re-blasting engines that just throttled
 * us, which would deepen the block. 0 disables the window. Default: 5 minutes.
 */
export const DEFAULT_FAILURE_COOLDOWN_MS = 300_000

/**
 * Base per-engine circuit-breaker window (ms): an engine that hard-blocks
 * (HTTP 4xx), answers with a challenge wall, or hangs past the aggregate
 * deadline is skipped for this long instead of being re-blasted on every
 * search. The window doubles per consecutive trip up to
 * {@link DEFAULT_MAX_ENGINE_BACKOFF_MS} and resets after a successful probe.
 * 0 disables the per-engine breaker. Default: 5 minutes.
 */
export const DEFAULT_ENGINE_BACKOFF_MS = 300_000

/** Cap for the doubled per-engine circuit-breaker window. Default: 1 hour. */
export const DEFAULT_MAX_ENGINE_BACKOFF_MS = 3_600_000

/**
 * Default maximum length (characters, including the trailing `…`) of one
 * returned source snippet. Long scraped snippets otherwise reach the model
 * verbatim because `dsh-tool-web` caps only `summary`, not `snippet`.
 */
export const DEFAULT_SNIPPET_MAX_CHARS = 500

/** Resolved provider options (the plugin's `apply` supplies config defaults). */
export interface PublicSearchProviderOptions {
  /**
   * Engines the fan-out races concurrently. Order is the tiebreak for merged
   * ranking (earlier engines win equal consensus/rank).
   */
  readonly engines: readonly PublicEngine[]
  /** Per-engine transport timeout (ms); an engine stalls if it ignores abort. */
  readonly timeoutMs: number
  /** Soft aggregate deadline (ms). Default: {@link SOFT_DEADLINE_MS}. */
  readonly softDeadlineMs?: number
  /** Hard aggregate deadline (ms) — the overall budget across retries. Default: {@link HARD_DEADLINE_MS}. */
  readonly hardDeadlineMs?: number
  /**
   * Retries for the all-failed aggregate on the retryable transport signature.
   * Default: {@link DEFAULT_MAX_RETRIES}. 0 disables.
   */
  readonly maxRetries?: number
  /** Base retry delay (ms), doubled per attempt. Default: {@link DEFAULT_RETRY_DELAY_MS}. */
  readonly retryDelayMs?: number
  /**
   * Fast-fail window (ms) after an all-engines-down failure.
   * Default: {@link DEFAULT_FAILURE_COOLDOWN_MS}. 0 disables.
   */
  readonly failureCooldownMs?: number
  /**
   * Base per-engine circuit-breaker window (ms); doubles per consecutive trip
   * up to `maxEngineBackoffMs`. Default: {@link DEFAULT_ENGINE_BACKOFF_MS}.
   * 0 disables the per-engine breaker.
   */
  readonly engineBackoffMs?: number
  /**
   * Cap for the doubled per-engine circuit-breaker window.
   * Default: {@link DEFAULT_MAX_ENGINE_BACKOFF_MS}.
   */
  readonly maxEngineBackoffMs?: number
  /**
   * When a positive constraint would erase every remaining source, relax it
   * (reported in the result's `notices`) instead of returning an empty result.
   * Default: false — explicit intent is honored strictly. Negative filters
   * (exclusions) are never relaxed either way.
   */
  readonly relaxPositiveConstraints?: boolean
  /**
   * Max in-flight engine operations per engine, shared across ALL concurrent
   * searches; extra work queues for a slot, bounded by the aggregate hard
   * deadline. Default: 1. 0 disables the limiter.
   */
  readonly maxConcurrentPerEngine?: number
  /**
   * Maximum length (characters, including the trailing `…`) of each returned
   * source snippet. Longer snippets are cut without splitting a surrogate pair.
   * Default: {@link DEFAULT_SNIPPET_MAX_CHARS}. 0 disables truncation.
   */
  readonly snippetMaxChars?: number
}

/**
 * One engine's settled outcome for one fan-out pass. `ok` with an empty
 * `sources` array is an ACCEPTED empty page (the engine answered the query
 * legitimately with zero organic results) — a success, not a failure.
 */
type EngineAttempt =
  | { readonly kind: 'ok'; readonly sources: WebSearchSource[] }
  | { readonly kind: 'timedOut'; readonly timeoutMs: number }
  | { readonly kind: 'challenge'; readonly message: string }
  | { readonly kind: 'http'; readonly message: string; readonly status?: number }
  | { readonly kind: 'transport'; readonly message: string }
  | { readonly kind: 'invalidResponse'; readonly message: string }
  | { readonly kind: 'canceled'; readonly message?: string }
  | { readonly kind: 'failed'; readonly message: string }

/** Per-engine circuit-breaker state. */
interface EngineHealth {
  /** Epoch ms until which the engine is skipped; 0 = healthy. */
  brokenUntil: number
  /** Current backoff window (doubles per consecutive trip, resets on recovery). */
  backoffMs: number
  /** Why the breaker opened last, surfaced in the aggregate error. */
  reason: string
}

/**
 * Internal aggregate-failure signal. Carries the per-engine detail the
 * provider needs to decide retry vs. trip vs. cooldown; converted to a
 * `WEB_PROVIDER_ERROR` {@link WebError} only at the `search` boundary.
 */
class AllFailedError extends Error {
  readonly failures: readonly string[]
  readonly skipped: readonly string[]
  readonly hardFailed: readonly PublicEngineId[]
  readonly softFailed: readonly PublicEngineId[]
  /** Number of per-engine breaker trips recorded during this fan-out. */
  readonly trips: number

  constructor(
    failures: readonly string[],
    skipped: readonly string[],
    hardFailed: readonly PublicEngineId[],
    softFailed: readonly PublicEngineId[],
    trips: number,
    detail?: string,
  ) {
    const composed = failures.length > 0
      ? `all public search engines failed: ${[...failures, ...skipped].join('; ')}`
      : `all public search engines unavailable: ${skipped.join('; ')}`
    super(detail ?? composed)
    this.name = 'AllFailedError'
    this.failures = failures
    this.skipped = skipped
    this.hardFailed = hardFailed
    this.softFailed = softFailed
    this.trips = trips
  }
}

/** Accumulator for one deduplicated URL across engines. */
export interface MergedSource {
  source: WebSearchSource
  /** Number of engines that returned this URL — the primary ranking signal. */
  engines: number
  /** Best (lowest) per-engine rank observed. */
  bestRank: number
  /** First-seen insertion index; final tiebreak keeps ordering deterministic. */
  order: number
}

/**
 * Canonical dedup key for a result URL: case-normalized host without a leading
 * `www.`, path without a trailing slash, query preserved, fragment dropped.
 * Engines disagree on exactly these variations for the same page.
 */
export function dedupKey(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    const host = url.host.toLowerCase().replace(/^www\./, '')
    let path = url.pathname
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
    return `${host}${path}${url.search}`
  } catch {
    return rawUrl
  }
}

/**
 * Merge one engine's ranked sources into the accumulator map. One engine
 * answer casts ONE vote per canonical URL: several URL variants of the same
 * page within a single answer (www./trailing slash/…) count once, at the best
 * rank — cross-engine consensus stays meaningful. Exported for tests.
 */
export function mergeSources(merged: Map<string, MergedSource>, sources: readonly WebSearchSource[]): void {
  const votes = new Map<string, { source: WebSearchSource; rank: number }>()
  for (const [rank, source] of sources.entries()) {
    const key = dedupKey(source.url)
    // First occurrence wins: iteration follows rank order, so the first-seen
    // variant is the best-ranked one.
    if (!votes.has(key)) votes.set(key, { source, rank })
  }
  for (const { source, rank } of votes.values()) {
    const key = dedupKey(source.url)
    const existing = merged.get(key)
    if (existing === undefined) {
      merged.set(key, { source: { ...source }, engines: 1, bestRank: rank, order: merged.size })
      continue
    }
    existing.engines += 1
    if (rank < existing.bestRank) {
      existing.bestRank = rank
      existing.source = {
        ...existing.source,
        ...(source.title !== undefined ? { title: source.title } : {}),
        url: source.url,
      }
    }
    // Keep the most informative snippet regardless of which engine ranked it best.
    if (source.snippet !== undefined && source.snippet.length > (existing.source.snippet?.length ?? 0)) {
      existing.source = { ...existing.source, snippet: source.snippet }
    }
    if (existing.source.publishedAt === undefined && source.publishedAt !== undefined) {
      existing.source = { ...existing.source, publishedAt: source.publishedAt }
    }
  }
}

/** Cut a snippet to `maxChars` characters (ellipsis included) without splitting a surrogate pair. */
function truncateSnippet(snippet: string, maxChars: number): string {
  if (maxChars <= 0 || snippet.length <= maxChars) return snippet
  let cut = maxChars - 1
  const last = snippet.charCodeAt(cut - 1)
  if (last >= 0xD800 && last <= 0xDBFF) cut -= 1
  return `${snippet.slice(0, cut)}…`
}

/**
 * Resolve the full consensus list, then enforce observable query constraints.
 * The web seam remains the sole owner of `maxResults` truncation.
 */
function toResult(
  merged: Map<string, MergedSource>,
  query: StructuredQuery,
  options: { relaxPositive: boolean; engineOutcomes: readonly string[]; snippetMaxChars: number },
): WebSearchResult {
  const ranked = [...merged.values()]
    .sort((a, b) => b.engines - a.engines || a.bestRank - b.bestRank || a.order - b.order)
    .map(entry => entry.source)
  const filtered = applyQueryConstraints(ranked, query, { relaxPositive: options.relaxPositive })
  const notices: string[] = []
  for (const label of filtered.dropped) {
    notices.push(`no results matched \`${label}\`; the constraint was relaxed`)
  }
  if (filtered.emptiedBy !== undefined) {
    notices.push(`every returned result was filtered out by \`${filtered.emptiedBy}\``)
  }
  if (options.engineOutcomes.length > 0) {
    const detail = options.engineOutcomes.join('; ')
    notices.push(filtered.sources.length === 0 && filtered.emptiedBy === undefined
      ? `no engine returned results (${detail})`
      : `search coverage was degraded (${detail})`)
  }
  const sources = options.snippetMaxChars > 0
    ? filtered.sources.map(source => source.snippet === undefined
      ? source
      : { ...source, snippet: truncateSnippet(source.snippet, options.snippetMaxChars) })
    : filtered.sources
  return {
    sources,
    truncated: false,
    ...(notices.length > 0 ? { notices } : {}),
  }
}

/**
 * Hard block signature: HTTP 4xx (403, 429, …) — the anti-bot rate-limit
 * answer. Never retried; opens the engine's circuit breaker immediately.
 * Legacy fallback for engines that still throw plain `Error`s.
 */
const HARD_BLOCK_RE = /HTTP 4\d\d/

/**
 * Retryable transport signature: HTTP 5xx, a timeout, or a network-level fetch
 * failure. Retried once per budget; if it persists past the retry budget the
 * engine's circuit breaker opens. Legacy fallback for engines that still
 * throw plain `Error`s.
 */
const SOFT_TRANSPORT_RE = /HTTP 5\d\d|timed out|fetch failed/i

/** Whether one engine died on a hard anti-bot block. */
function isHardBlock(message: string): boolean {
  return HARD_BLOCK_RE.test(message)
}

/** Whether one engine died on a retryable transport problem. */
function isSoftTransport(message: string): boolean {
  return SOFT_TRANSPORT_RE.test(message)
}

/** The credential-free public web search provider. */
export class PublicSearchProvider implements WebSearchProvider {
  readonly id = PUBLIC_PROVIDER_ID

  /** Display name shown by DSH provider pickers and settings. */
  readonly title = 'Public web search'

  /** Picker description shown while this provider is selected. */
  readonly description: NonNullable<WebSearchProvider['description']> = {
    en: 'No API key or account is needed; results are consensus-merged from public search engines, and coverage can drop when an engine rate-limits or challenges requests.',
    zh: '无需 API Key 或账号；并发检索多个公共搜索引擎并按共识合并结果，个别引擎限流或要求验证时覆盖范围会缩小。',
  }

  /** Resolved retry count (see {@link PublicSearchProviderOptions.maxRetries}). */
  private readonly maxRetries: number
  /** Resolved base retry delay (see {@link PublicSearchProviderOptions.retryDelayMs}). */
  private readonly retryDelayMs: number
  /** Resolved fast-fail window (see {@link PublicSearchProviderOptions.failureCooldownMs}). */
  private readonly failureCooldownMs: number
  /** Resolved per-engine breaker base window (see {@link PublicSearchProviderOptions.engineBackoffMs}). */
  private readonly engineBackoffMs: number
  /** Resolved per-engine breaker cap (see {@link PublicSearchProviderOptions.maxEngineBackoffMs}). */
  private readonly maxEngineBackoffMs: number
  /** Resolved relax-positive-constraints flag (see {@link PublicSearchProviderOptions.relaxPositiveConstraints}). */
  private readonly relaxPositive: boolean
  /** Resolved per-engine concurrency cap (see {@link PublicSearchProviderOptions.maxConcurrentPerEngine}). */
  private readonly maxConcurrentPerEngine: number
  /** Resolved per-source snippet cap (see {@link PublicSearchProviderOptions.snippetMaxChars}). */
  private readonly snippetMaxChars: number
  /** Epoch ms of the last all-engines-down failure; 0 = none yet. */
  private lastAllFailureAt = 0
  /** Aggregate message of that last failure, surfaced by fast-fails. */
  private lastAllFailureMessage = ''
  /** Epoch ms of the last accepted engine response; cooldown recovery compares against it. */
  private lastSuccessAt = 0
  /** Per-engine circuit-breaker state, keyed by engine id. */
  private readonly health = new Map<PublicEngineId, EngineHealth>()
  /** Aborted when the provider is disposed; composed into every search signal. */
  private readonly lifetime = new AbortController()
  /** In-flight searches, tracked so {@link dispose} can drain them. */
  private readonly active = new Set<Promise<unknown>>()
  /**
   * Engine-level work promises: fan-out aggregates AND the raw engine
   * operations themselves. An early deadline return abandons the aggregate
   * while engines are still settling, and an aggregate settles when each
   * attempt's timeout expires even though an aborted engine may still be
   * running async cleanup — so the raw operations are tracked through FINAL
   * settlement. Dispose drains both, or unload leaves engine work (browser
   * navigations, transport timers) running.
   */
  private readonly inflight = new Set<Promise<unknown>>()
  /**
   * Per-engine concurrency slots shared across ALL concurrent searches: the
   * active count plus queued waiters (see
   * {@link PublicSearchProviderOptions.maxConcurrentPerEngine}).
   */
  private readonly engineSlots = new Map<PublicEngineId, { active: number; waiters: (() => void)[] }>()
  private disposed = false

  constructor(private readonly options: PublicSearchProviderOptions) {
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
    this.failureCooldownMs = options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS
    this.engineBackoffMs = options.engineBackoffMs ?? DEFAULT_ENGINE_BACKOFF_MS
    this.maxEngineBackoffMs = options.maxEngineBackoffMs ?? DEFAULT_MAX_ENGINE_BACKOFF_MS
    this.relaxPositive = options.relaxPositiveConstraints ?? false
    this.maxConcurrentPerEngine = options.maxConcurrentPerEngine ?? 1
    this.snippetMaxChars = options.snippetMaxChars ?? DEFAULT_SNIPPET_MAX_CHARS
  }

  /** Credential-free: usable whenever at least one engine is configured. */
  available(): boolean {
    return this.options.engines.length > 0
  }

  /**
   * Wait until every in-flight search and engine operation has settled
   * without aborting them. Used when a live config edit retires a provider
   * while searches are still running; new searches are routed elsewhere.
   */
  async whenIdle(): Promise<void> {
    while (this.active.size > 0 || this.inflight.size > 0) {
      await Promise.allSettled([...this.active, ...this.inflight])
    }
  }

  /**
   * Abort every in-flight search and wait for it to settle. The plugin
   * registers this as its unload disposer, so unloading drains in-flight work
   * (bounded by each engine's transport timeout) instead of abandoning it.
   * Idempotent; later searches throw `WEB_PROVIDER_UNAVAILABLE`.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    const pending = [...this.active, ...this.inflight]
    if (pending.length > 0) await Promise.allSettled(pending)
  }

  /**
   * Track a raw engine operation through its final settlement. The concurrency
   * slot belongs to this raw operation, not to its timeout facade.
   */
  private trackEngineOp(op: Promise<unknown>, releaseSlot: () => void): void {
    const tracked = op.finally(() => {
      this.inflight.delete(tracked)
      releaseSlot()
    })
    this.inflight.add(tracked)
    void tracked.catch(() => { })
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    return this.runSearch(request, signal)
  }

  /**
   * Run one search with an upper bound on the total budget (ms). Used by the
   * search-proxy orchestrator to fit the public and browser-fallback lanes
   * under one overall deadline without rebuilding the provider per request.
   */
  async searchWithin(
    request: WebSearchRequest,
    signal: AbortSignal | undefined,
    budgetMs: number,
  ): Promise<WebSearchResult> {
    return this.runSearch(request, signal, budgetMs)
  }

  private async runSearch(
    request: WebSearchRequest,
    signal?: AbortSignal,
    budgetMs?: number,
  ): Promise<WebSearchResult> {
    if (this.disposed) {
      throw new WebError('public web search provider disposed', 'WEB_PROVIDER_UNAVAILABLE')
    }
    if (signal?.aborted) throw aborted()
    if (this.options.engines.length === 0) {
      throw new WebError('no public search engines configured', 'WEB_PROVIDER_UNAVAILABLE')
    }
    // Fast-fail during the cooldown window after an all-engines-down failure:
    // re-blasting engines that just throttled us deepens the block, so surface
    // a clear "try again shortly" error instead of burning requests. The
    // failure only counts while it is more recent than the last accepted
    // engine response — a concurrent search that reached an engine clears the
    // aggregate cooldown (per-engine breakers still apply).
    if (this.failureCooldownMs > 0 && this.lastAllFailureAt > this.lastSuccessAt) {
      const elapsed = Date.now() - this.lastAllFailureAt
      if (elapsed < this.failureCooldownMs) {
        const seconds = Math.ceil((this.failureCooldownMs - elapsed) / 1000)
        throw new WebError(
          `public search engines are rate limited (${this.lastAllFailureMessage}); retry in about ${seconds}s`,
          'WEB_PROVIDER_ERROR',
        )
      }
    }
    // Parse once for the whole search, including retries. Every engine receives
    // the same canonical operator view and structured recency value.
    const normalized = normalizePublicSearchRequest(request)
    const searchSignal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    const run = this.searchAll(normalized, searchSignal, budgetMs)
    const tracked = run.finally(() => {
      this.active.delete(tracked)
    })
    this.active.add(tracked)
    // The caller owns rejection handling; keep the tracker rejection-safe.
    void tracked.catch(() => { })
    return tracked
  }

  /**
   * The retry loop over fan-out passes. The hard deadline is ONE overall
   * budget: `deadlineAt` is fixed once, every pass clamps into what remains,
   * and the backoff sleep is bounded by it — a slow first attempt leaves the
   * retry only what is left, and an exhausted budget skips the retry entirely.
   */
  private async searchAll(
    request: NormalizedPublicSearchRequest,
    signal: AbortSignal,
    budgetMs?: number,
  ): Promise<WebSearchResult> {
    const configuredHardMs = this.options.hardDeadlineMs ?? HARD_DEADLINE_MS
    const hardMs = budgetMs === undefined
      ? configuredHardMs
      : Math.min(configuredHardMs, Math.max(0, budgetMs))
    const deadlineAt = Date.now() + hardMs
    // Last substantive all-failed record (one with real engine evidence).
    // A bare deadline-exhaustion record must not erase its breaker/cooldown
    // state when the retry budget runs out.
    let lastFailure: AllFailedError | undefined
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.fanOut(request, signal, deadlineAt)
      } catch (error) {
        if (error instanceof AllFailedError) {
          const substantive = error.failures.length > 0 || error.skipped.length > 0
            || error.hardFailed.length > 0 || error.softFailed.length > 0
          if (substantive) lastFailure = error
          const remaining = Math.max(0, deadlineAt - Date.now())
          const delay = this.retryDelayMs * 2 ** attempt
          // Only sleep when the backoff fits inside the remaining budget. If
          // the delay would outlive the deadline, finalize the last
          // substantive attempt instead of racing a zero-budget retry.
          if (error.softFailed.length > 0 && attempt < this.maxRetries && remaining > delay) {
            await sleep(delay, signal)
            continue
          }
          // Retry budget exhausted (or no retryable cause): finalize the last
          // attempt that carried real evidence, so soft-failed engines still
          // open their breaker and the cooldown still arms.
          const final = substantive ? error : (lastFailure ?? error)
          const message = substantive || lastFailure === undefined
            ? final.message
            : `${final.message} (deadline exhausted before the retry could start)`
          for (const id of final.softFailed) this.trip(id, 'transport failure')
          if (final.skipped.length > 0 || final.trips > 0 || final.softFailed.length > 0) {
            this.lastAllFailureAt = Date.now()
            this.lastAllFailureMessage = message
          }
          throw new WebError(message, 'WEB_PROVIDER_ERROR')
        }
        throw error
      }
    }
  }

  /**
   * One fan-out pass over every engine (the pre-retry aggregate): races the
   * soft/hard deadlines (clamped into the overall budget), merges the
   * consensus result, and throws {@link AllFailedError} when NO engine
   * accepted the search — engines still pending at the hard deadline count as
   * failures ("did not settle"). When at least one engine accepted the search
   * (results or an accepted empty page) the pass succeeds.
   */
  private async fanOut(request: NormalizedPublicSearchRequest, signal: AbortSignal, deadlineAt: number): Promise<WebSearchResult> {
    const engines = this.options.engines
    const softConfigured = this.options.softDeadlineMs ?? SOFT_DEADLINE_MS
    const hardConfigured = this.options.hardDeadlineMs ?? HARD_DEADLINE_MS
    const hardMs = Math.min(hardConfigured, Math.max(0, deadlineAt - Date.now()))
    if (hardMs <= 0) {
      throw new AllFailedError([], [], [], [], 0, 'public search deadline exhausted before the attempt could start')
    }
    const softMs = Math.min(softConfigured, hardMs)

    // Fan out to every engine concurrently. Each engine composes its own
    // per-engine timeout on top of the shared race signal; the straggler
    // controller lets the aggregate cancel still-running engines once it
    // decides to return. Individual failures are tolerated — the call fails
    // only when no engine accepted the search. Engines whose circuit breaker
    // is open are skipped without a network request.
    const straggler = new AbortController()
    const raceSignal = AbortSignal.any([signal, straggler.signal])

    const responses = new Array<readonly WebSearchSource[] | undefined>(engines.length)
    const settled = new Array<boolean>(engines.length).fill(false)
    const failures: string[] = []
    const skipped: string[] = []
    const hardFailed: PublicEngineId[] = []
    const softFailed: PublicEngineId[] = []
    const tripCounter = { count: 0 }
    let okCount = 0
    let resolveFirstSuccess: () => void = () => { }
    const firstSuccess = new Promise<void>((resolve) => { resolveFirstSuccess = resolve })

    const all = Promise.all(engines.map(async (engine, index) => {
      try {
        const unsupported = unsupportedQueryConstraints(request.parsedQuery, engine.querySyntax)
        if (unsupported.length > 0) {
          failures.push(`${engine.id}: skipped (cannot enforce ${unsupported.join(', ')})`)
          return
        }
        const tripped = this.isTripped(engine.id)
        if (tripped.tripped) {
          skipped.push(`${engine.id}: skipped (recent failures: ${tripped.reason})`)
          return
        }
        // Acquire before starting transport work. Queue time consumes only the
        // aggregate budget; the attempt clamps its own timeout to what remains.
        const slot = await this.acquireEngineSlot(engine.id, raceSignal, deadlineAt)
        if (slot === 'timedOut') {
          failures.push(`${engine.id}: queued for a concurrency slot past the hard deadline`)
          return
        }
        if (slot === 'canceled') return
        const attempt = await this.attempt(engine, request, raceSignal, deadlineAt)
        if (attempt.kind === 'ok' && attempt.sources.length > 0) {
          responses[index] = attempt.sources
          okCount += 1
          this.recordSuccess(engine.id)
          resolveFirstSuccess()
        } else if (attempt.kind === 'ok') {
          // Accepted empty page: a legitimate zero-result answer. Not a
          // failure — a single obscure query must not penalize an engine;
          // structured challenge detection (status + block classifiers) is
          // the block signal now.
          okCount += 1
          this.recordSuccess(engine.id)
        } else if (attempt.kind === 'timedOut') {
          failures.push(`${engine.id}: timed out after ${attempt.timeoutMs}ms`)
          softFailed.push(engine.id)
        } else if (attempt.kind === 'challenge') {
          failures.push(`${engine.id}: ${attempt.message}`)
          hardFailed.push(engine.id)
          this.recordTrip(engine.id, attempt.message, tripCounter)
        } else if (attempt.kind === 'http') {
          failures.push(`${engine.id}: ${attempt.message}`)
          if (attempt.status === undefined || attempt.status >= 500) {
            softFailed.push(engine.id)
          } else {
            hardFailed.push(engine.id)
            this.recordTrip(engine.id, attempt.message, tripCounter)
          }
        } else if (attempt.kind === 'transport' || attempt.kind === 'invalidResponse') {
          failures.push(`${engine.id}: ${attempt.message}`)
          softFailed.push(engine.id)
        } else if (attempt.kind === 'failed') {
          // Legacy/unknown rejection: classify by message so third-party
          // engines keep the old signatures working.
          if (attempt.message === 'aborted by caller') return
          failures.push(`${engine.id}: ${attempt.message}`)
          if (isHardBlock(attempt.message)) {
            hardFailed.push(engine.id)
            this.recordTrip(engine.id, attempt.message, tripCounter)
          } else if (isSoftTransport(attempt.message)) {
            softFailed.push(engine.id)
          }
        }
        // kind === 'canceled': a caller/aggregate abort — not an engine failure.
      } finally {
        settled[index] = true
      }
    }))

    // Track the aggregate itself: an early return (soft deadline with a
    // success in hand) abandons engines that are still settling, and dispose()
    // must drain that engine work rather than leave it running after unload.
    const trackedAll = all.finally(() => {
      this.inflight.delete(trackedAll)
    })
    this.inflight.add(trackedAll)
    void trackedAll.catch(() => { })

    // Earliest exit wins: every engine settled, the soft deadline elapsed with
    // a success in hand, or (with no success yet and engines still in flight)
    // the first success, bounded by the hard deadline.
    const soft = cancellableSleep(softMs)
    try {
      await Promise.race([trackedAll, soft.promise])
      const hasSuccess = responses.some(response => response !== undefined)
      const settledCount = settled.reduce((count, done) => count + (done ? 1 : 0), 0)
      // Keep waiting for a first success while engines are still in flight; an
      // accepted-empty page does not end the wait — another engine may still
      // deliver. Everything settled with no success goes straight to the
      // aggregate below.
      if (!hasSuccess && settledCount < engines.length) {
        const hard = cancellableSleep(Math.max(0, deadlineAt - Date.now()))
        try {
          await Promise.race([trackedAll, firstSuccess, hard.promise])
        } finally {
          hard.cancel()
        }
      }
    } finally {
      soft.cancel()
    }
    straggler.abort()
    if (signal.aborted) throw aborted()

    const merged = new Map<string, MergedSource>()
    for (const response of responses) {
      if (response !== undefined) mergeSources(merged, response)
    }
    if (okCount === 0) {
      // No engine accepted the search. Engines still pending at the hard
      // deadline are hung transports: surface and treat them as such (breaker
      // + cooldown via the soft-failed path in `searchAll`).
      engines.forEach((engine, index) => {
        if (!settled[index]) {
          failures.push(`${engine.id}: did not settle before the hard deadline`)
          softFailed.push(engine.id)
        }
      })
      throw new AllFailedError(failures, skipped, hardFailed, softFailed, tripCounter.count)
    }
    const engineOutcomes = [...failures, ...skipped]
    return toResult(merged, request.parsedQuery, {
      relaxPositive: this.relaxPositive,
      engineOutcomes,
      snippetMaxChars: this.snippetMaxChars,
    })
  }

  /** Whether an engine's circuit breaker is open right now. */
  private isTripped(id: PublicEngineId): { tripped: boolean; reason: string } {
    if (this.engineBackoffMs <= 0) return { tripped: false, reason: '' }
    const h = this.healthOf(id)
    if (h.brokenUntil > Date.now()) return { tripped: true, reason: h.reason }
    return { tripped: false, reason: '' }
  }

  /** Open an engine's breaker and count the trip for the aggregate classifier. */
  private recordTrip(id: PublicEngineId, reason: string, counter: { count: number }): void {
    if (this.trip(id, reason)) counter.count += 1
  }

  /** Open an engine's circuit breaker; returns whether the breaker is armed. */
  private trip(id: PublicEngineId, reason: string): boolean {
    if (this.engineBackoffMs <= 0) return false
    const h = this.healthOf(id)
    const window = h.backoffMs === 0
      ? this.engineBackoffMs
      : Math.min(h.backoffMs * 2, this.maxEngineBackoffMs)
    h.backoffMs = window
    h.brokenUntil = Date.now() + window
    h.reason = reason
    return true
  }

  /**
   * An accepted search (results or an accepted empty page) resets the backoff
   * window AND the aggregate cooldown: the most recent accepted response wins
   * over an older all-failed record, so a concurrent success lets the next
   * search through instead of fast-failing for the whole cooldown window.
   */
  private recordSuccess(id: PublicEngineId): void {
    this.lastSuccessAt = Date.now()
    const h = this.healthOf(id)
    if (h.brokenUntil > 0) {
      h.brokenUntil = 0
      h.backoffMs = 0
    }
  }

  private healthOf(id: PublicEngineId): EngineHealth {
    let h = this.health.get(id)
    if (h === undefined) {
      h = { brokenUntil: 0, backoffMs: 0, reason: '' }
      this.health.set(id, h)
    }
    return h
  }

  private slotOf(id: PublicEngineId): { active: number; waiters: (() => void)[] } {
    let slots = this.engineSlots.get(id)
    if (slots === undefined) {
      slots = { active: 0, waiters: [] }
      this.engineSlots.set(id, slots)
    }
    return slots
  }

  /**
   * Acquire one of `maxConcurrentPerEngine` raw-operation slots, shared across
   * all concurrent searches. Queue time consumes the aggregate budget but does
   * not require a full per-engine timeout to remain; the attempt clamps that
   * timeout after admission. Losing the race removes the queue entry.
   */
  private acquireEngineSlot(
    id: PublicEngineId,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<'acquired' | 'canceled' | 'timedOut'> {
    if (this.maxConcurrentPerEngine <= 0) return Promise.resolve('acquired')
    const slots = this.slotOf(id)
    if (slots.active < this.maxConcurrentPerEngine) {
      slots.active += 1
      return Promise.resolve('acquired')
    }
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (outcome: 'acquired' | 'canceled' | 'timedOut'): void => {
        if (settled) return
        settled = true
        const at = slots.waiters.indexOf(entry)
        if (at >= 0) slots.waiters.splice(at, 1)
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const entry = (): void => {
        if (Date.now() >= deadlineAt) {
          finish('timedOut')
          this.releaseEngineSlot(id)
          return
        }
        finish('acquired')
      }
      const onAbort = (): void => finish('canceled')
      slots.waiters.push(entry)
      if (signal.aborted) {
        finish('canceled')
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => finish('timedOut'), Math.max(0, deadlineAt - Date.now()))
    })
  }

  /** Release an engine slot, handing it to the next queued waiter if any. */
  private releaseEngineSlot(id: PublicEngineId): void {
    const slots = this.engineSlots.get(id)
    if (slots === undefined) return
    const next = slots.waiters.shift()
    if (next !== undefined) {
      // Handoff: the active count stays at the limit until the admitted raw
      // operation reaches final settlement.
      next()
      return
    }
    slots.active -= 1
    if (slots.active <= 0 && slots.waiters.length === 0) this.engineSlots.delete(id)
  }
  /**
   * Run one engine with a per-engine transport deadline.
   *
   * The engine's own promise is never abandoned by management: the deadline
   * and the caller's aggregate signal both abort the engine's controller, and
   * on timeout the `Effect.timeout` interrupt still runs the Scope finalizer
   * (which signals the engine), so a signal-ignoring engine becomes a zombie
   * exactly like the old `Promise.race` — never a hang.
   *
   * `Effect.timeout` fails with `Cause.TimeoutError` on expiry; the facade
   * maps that back to the `timedOut` attempt kind the aggregate understands.
   * Deliberately not `Effect.timeoutOption`: the aggregate needs the timeout
   * distinguishable from a value-less success.
   *
   * {@link EngineSearchFailure} rejections map onto their structured attempt
   * kinds; plain `Error`s keep the legacy `failed` kind and its message
   * signatures.
   */
  private attempt(
    engine: PublicEngine,
    request: NormalizedPublicSearchRequest,
    signal: AbortSignal | undefined,
    deadlineAt: number,
  ): Promise<EngineAttempt> {
    const timeoutMs = Math.max(1, Math.min(this.options.timeoutMs, deadlineAt - Date.now()))
    let rawStarted = false
    let slotReleased = false
    const releaseSlot = (): void => {
      if (slotReleased) return
      slotReleased = true
      this.releaseEngineSlot(engine.id)
    }
    // `Effect.gen(function*() { … })` is a plain generator function — its own
    // `this` is not the provider instance, so bind the tracker lexically.
    const trackEngineOp = (op: Promise<unknown>): void => this.trackEngineOp(op, releaseSlot)
    const program = Effect.gen(function*() {
      if (signal?.aborted) return { kind: 'canceled' as const, message: 'aborted by caller' }
      const controller = new AbortController()
      // Scope-owned forwarder: its release finalizer detaches the listener and
      // aborts the engine controller on every exit path — success, classified
      // failure, deadline interrupt — replacing the hand-rolled try/finally.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const abortEngine = (): void => {
            controller.abort()
          }
          signal?.addEventListener('abort', abortEngine, { once: true })
          return abortEngine
        }),
        abortEngine =>
          Effect.sync(() => {
            signal?.removeEventListener('abort', abortEngine)
            controller.abort()
          }),
      )
      // The options form's `catch` maps to the error channel and receives the
      // original rejection. Keep the raw promise tracked after the timeout
      // facade settles so its slot cannot admit overlapping transport work.
      const outcome = yield* Effect.tryPromise({
        try: () => {
          const raw = engine.search(request, controller.signal)
          rawStarted = true
          trackEngineOp(raw)
          return raw.then(
            sources => ({ kind: 'ok' as const, sources }),
          )
        },
        catch: (error: unknown) => new EngineSearchError({ cause: error }),
      }).pipe(
        Effect.match({
          onSuccess: value => value,
          onFailure: (error: EngineSearchError) => {
            const cause = error.cause
            if (cause instanceof EngineSearchFailure) {
              if (cause.kind === 'canceled') return { kind: 'canceled' as const, message: cause.message }
              return cause.status === undefined
                ? { kind: cause.kind, message: cause.message }
                : { kind: cause.kind, message: cause.message, status: cause.status }
            }
            return { kind: 'failed' as const, message: cause instanceof Error ? cause.message : String(cause) }
          },
        }),
      )
      return signal?.aborted ? ({ kind: 'canceled' as const, message: 'aborted by caller' }) : outcome
    })
    const facade = Effect.runPromise(Effect.scoped(program.pipe(Effect.timeout(timeoutMs))), {
      scheduler: syncScheduler,
    }).catch((error: unknown) => {
      if (Cause.isTimeoutError(error)) return { kind: 'timedOut' as const, timeoutMs }
      throw error
    })
    return facade.finally(() => {
      if (!rawStarted) releaseSlot()
    })
  }
}

/** Abort-aware backoff sleep: resolves early when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Sleep whose losing timer is cancelled deterministically. The fan-out races
 * these deadlines against engine settlement; without the explicit `cancel()`
 * a fast success would leave the deadline `setTimeout` alive for the rest of
 * the window (keeping the event loop — and fake-timer tests — busy).
 */
function cancellableSleep(ms: number): { promise: Promise<void>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return {
    promise,
    cancel(): void {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    },
  }
}

function aborted(): WebError {
  return new WebError('public web search aborted', 'WEB_ABORTED')
}
