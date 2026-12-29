/**
 * Credential-free browser fetch provider for `ctx.web` (`web_fetch`).
 *
 * The built-in `http` fetch provider uses undici with a product user-agent,
 * follows only same-origin redirects up to five hops, and does not run
 * JavaScript. That is fast and safe for plain documents, but ordinary web
 * pages frequently answer 403, redirect across origins, or need a script to
 * render. This provider routes the request through the bundled `ctx.browser`
 * service instead: a stealth/patchright Chromium follows redirects, carries a
 * browser identity, and runs page JavaScript, returning the rendered page as
 * HTML for `dsh-tool-web` to convert to Markdown.
 *
 * Registered under provider id `public` alongside the public search provider
 * (search and fetch have separate provider maps in `ctx.web`). Select it with
 * `web.fetchProvider: public` or the Web search and fetch settings page.
 * @module @hy-sde-org/dsh-web-search-public/fetch-provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@deepseek-ai/dsh-web'
import { BrowserUnavailableError, type LoadedHtmlPage, type PageScraper } from './engines/browser-page.ts'

/** Stable id this provider registers under in `ctx.web`'s fetch provider map. */
export const PUBLIC_FETCH_PROVIDER_ID = 'public'

/** Default navigation budget (ms) for one browser fetch. */
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000

/** Best-effort wait (ms) for the `load` state after `domcontentloaded`. */
export const DEFAULT_FETCH_LOAD_WAIT_MS = 5_000

/** Maximum accepted request URL length, matching the built-in HTTP provider. */
export const WEB_FETCH_MAX_URL_LENGTH = 2048

/** Maximum rendered HTML characters returned to `ctx.web`. */
export const MAX_FETCH_HTML_CHARS = 2 * 1024 * 1024

/** Resolved options for one {@link BrowserFetchProvider}. */
export interface BrowserFetchProviderOptions {
  /** Lazy browser page loader (`ctx.browser.fetchPageHtml` via the host adapter). */
  readonly scrape: PageScraper
  /** Navigation timeout (ms). Default: {@link DEFAULT_FETCH_TIMEOUT_MS}. */
  readonly timeoutMs?: number
  /** Maximum HTML characters returned before marking the result truncated. */
  readonly maxHtmlChars?: number
}

/** Chrome/Chromium network error code -> stable `WebError` code and model-visible summary. */
const CHROME_NET_ERRORS: Readonly<Record<string, { readonly code: string; readonly summary: string }>> = {
  ERR_NAME_NOT_RESOLVED: { code: 'WEB_FETCH_DNS_FAILED', summary: 'could not resolve the host name' },
  ERR_NAME_RESOLUTION_FAILED: { code: 'WEB_FETCH_DNS_FAILED', summary: 'could not resolve the host name' },
  ERR_CONNECTION_REFUSED: { code: 'WEB_FETCH_CONNECTION_REFUSED', summary: 'the server refused the connection' },
  ERR_CONNECTION_TIMED_OUT: { code: 'WEB_FETCH_CONNECTION_TIMEOUT', summary: 'the connection timed out' },
  ERR_TIMED_OUT: { code: 'WEB_FETCH_CONNECTION_TIMEOUT', summary: 'the connection timed out' },
  ERR_CERT_AUTHORITY_INVALID: { code: 'WEB_FETCH_CERTIFICATE_INVALID', summary: 'the server certificate could not be verified' },
  ERR_CERT_COMMON_NAME_INVALID: { code: 'WEB_FETCH_CERTIFICATE_INVALID', summary: 'the server certificate could not be verified' },
  ERR_CERT_DATE_INVALID: { code: 'WEB_FETCH_CERTIFICATE_INVALID', summary: 'the server certificate could not be verified' },
  ERR_CERT_INVALID: { code: 'WEB_FETCH_CERTIFICATE_INVALID', summary: 'the server certificate could not be verified' },
  ERR_CERT_REVOKED: { code: 'WEB_FETCH_CERTIFICATE_INVALID', summary: 'the server certificate could not be verified' },
  ERR_SSL_PROTOCOL_ERROR: { code: 'WEB_FETCH_CERTIFICATE_INVALID', summary: 'the server certificate could not be verified' },
  ERR_CONNECTION_RESET: { code: 'WEB_FETCH_CONNECTION_INTERRUPTED', summary: 'the connection was interrupted' },
  ERR_CONNECTION_CLOSED: { code: 'WEB_FETCH_CONNECTION_INTERRUPTED', summary: 'the connection was interrupted' },
  ERR_CONNECTION_ABORTED: { code: 'WEB_FETCH_CONNECTION_INTERRUPTED', summary: 'the connection was interrupted' },
  ERR_EMPTY_RESPONSE: { code: 'WEB_FETCH_CONNECTION_INTERRUPTED', summary: 'the connection was interrupted' },
  ERR_SOCKET_NOT_CONNECTED: { code: 'WEB_FETCH_CONNECTION_INTERRUPTED', summary: 'the connection was interrupted' },
  ERR_INTERNET_DISCONNECTED: { code: 'WEB_FETCH_NETWORK_UNREACHABLE', summary: 'the network or host is unreachable' },
  ERR_NETWORK_ACCESS_DENIED: { code: 'WEB_FETCH_NETWORK_UNREACHABLE', summary: 'the network or host is unreachable' },
  ERR_NETWORK_CHANGED: { code: 'WEB_FETCH_NETWORK_UNREACHABLE', summary: 'the network or host is unreachable' },
  ERR_ADDRESS_UNREACHABLE: { code: 'WEB_FETCH_NETWORK_UNREACHABLE', summary: 'the network or host is unreachable' },
  ERR_TOO_MANY_REDIRECTS: { code: 'WEB_REDIRECT_BLOCKED', summary: 'the site redirected too many times' },
}

/** Validate the request URL with the same pre-network hygiene as the HTTP fetch provider. */
function validateBrowserFetchUrl(input: string): URL {
  if (input.length > WEB_FETCH_MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum length of ${WEB_FETCH_MAX_URL_LENGTH}`, 'WEB_INVALID_URL')
  }
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}" (only http and https are allowed)`, 'WEB_INVALID_URL')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL')
  }
  return url
}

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

/** Translate a browser navigation failure into the structured fetch error vocabulary. */
function translateBrowserFetchError(error: unknown, signal: AbortSignal | undefined): WebError {
  if (signal?.aborted) return new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
  if (error instanceof WebError) return error
  if (error instanceof BrowserUnavailableError) {
    return new WebError(
      'browser fetch unavailable: the browser service is not mounted; enable the browser row or choose another web fetch provider',
      'WEB_PROVIDER_ERROR',
      { cause: error },
    )
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('browser fetch returned an invalid page')) {
    return new WebError(message, 'WEB_PROVIDER_ERROR', { cause: error })
  }
  const netCode = /net::(ERR_[A-Z0-9_]+)/.exec(message)?.[1]
  if (netCode !== undefined) {
    const mapped = CHROME_NET_ERRORS[netCode]
    const code = mapped?.code ?? 'WEB_FETCH_NETWORK_ERROR'
    const summary = mapped?.summary ?? 'the browser navigation failed'
    const detail = message.length > 500 ? `${message.slice(0, 500)}…` : message
    return new WebError(`browser fetch failed: ${summary} (${netCode}): ${detail}`, code, { cause: error })
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || /Timeout \d+ms exceeded/.test(message))) {
    return new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
  }
  const detail = message.length > 500 ? `${message.slice(0, 500)}…` : message
  return new WebError(`browser fetch failed: ${detail}`, 'WEB_FETCH_NETWORK_ERROR', { cause: error })
}

/** Browser-backed `web_fetch` provider. */
export class BrowserFetchProvider implements WebFetchProvider {
  readonly id = PUBLIC_FETCH_PROVIDER_ID

  /** Display name shown by DSH provider pickers and settings. */
  readonly title = 'Browser fetch'

  /** Picker description shown while this provider is selected. */
  readonly description: NonNullable<WebFetchProvider['description']> = {
    en: 'Uses the bundled stealth browser: follows redirects, renders JavaScript, and carries a browser identity. Slower on the first fetch; pages open in the shared scraper browser.',
    zh: '使用内置隐身浏览器：自动跟随重定向、渲染 JavaScript 并使用浏览器身份。首次获取较慢；页面在共享的抓取浏览器中打开。',
  }

  private readonly timeoutMs: number
  private readonly maxHtmlChars: number

  constructor(private readonly options: BrowserFetchProviderOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    this.maxHtmlChars = options.maxHtmlChars ?? MAX_FETCH_HTML_CHARS
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('web-search-public: fetch timeoutMs must be a positive finite number')
    }
    if (!Number.isFinite(this.maxHtmlChars) || this.maxHtmlChars <= 0) {
      throw new Error('web-search-public: fetch maxHtmlChars must be a positive finite number')
    }
  }

  /** No credentials or network check: the provider is usable when selected. */
  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    const url = validateBrowserFetchUrl(request.url)
    let page: LoadedHtmlPage
    try {
      page = await this.options.scrape(url.toString(), {
        timeoutMs: this.timeoutMs,
        waitUntil: 'domcontentloaded',
        waitForLoadMs: DEFAULT_FETCH_LOAD_WAIT_MS,
        clean: true,
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (error) {
      throw translateBrowserFetchError(error, signal)
    }
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    if (!isLoadedHtmlPage(page)) {
      throw new WebError(
        'browser fetch returned an invalid page; expected string html/url and numeric status',
        'WEB_PROVIDER_ERROR',
      )
    }
    const truncated = page.html.length > this.maxHtmlChars
    const html = truncated ? page.html.slice(0, this.maxHtmlChars) : page.html
    return {
      url: page.url,
      statusCode: page.status,
      body: { kind: 'html', content: html },
      truncated,
    }
  }
}
