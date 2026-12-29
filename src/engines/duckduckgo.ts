/**
 * DuckDuckGo engine: static HTML endpoint, no credentials, parseable without JS.
 * @module @hy-sde-org/dsh-web-search-public/engines/duckduckgo
 */

import type { WebSearchSource } from '@deepseek-ai/dsh-web'
import { EngineSearchFailure, type PublicEngine, type PublicEngineId } from '../types.ts'
import { DUCKDUCKGO_QUERY_SYNTAX, formatScraperQuery, parseSearchQuery, type PublicSearchRequest } from '../query.ts'
import {
  browserEscalate,
  BrowserUnavailableError,
  type LoadedHtmlPage,
  type PageScraper,
} from './browser-page.ts'
import { challengePageInput, classifyChallengeResponse, describeChallenge, type ChallengeVerdict } from './challenge.ts'
import { acceptSearchPage, anchors, cleanText, elementText, elementsByClass, isUsableUrl, scanTags, stripNoise } from './html.ts'
import { fetchHtml, isOkStatus } from './http.ts'

const HTML_ENDPOINT = 'https://html.duckduckgo.com/html/'
const HOME_URL = 'https://html.duckduckgo.com/'
const RESULT_RENDER_TIMEOUT_MS = 10_000
const RECENCY_TO_DF = { day: 'd', week: 'w', month: 'm', year: 'y' } as const

type ClassifiablePage = Pick<LoadedHtmlPage, 'html' | 'status' | 'cfMitigated' | 'contentType'>

/**
 * Detect challenge evidence (response-header, live-form, structural DOM) with
 * verdict detail, without rejecting query echoes.
 * @param page Loaded search response.
 * @returns The challenge verdict, or `undefined` when the page is usable.
 */
export function blockedVerdict(page: ClassifiablePage): ChallengeVerdict | undefined {
  const verdict = classifyChallengeResponse(challengePageInput(page))
  if (verdict === undefined || parseDuckDuckGo(page.html, 1).length > 0) return undefined
  return verdict
}

/**
 * Detect blocking statuses and challenge markup.
 * @param page Loaded search response.
 * @returns Whether browser escalation or a challenge failure is required.
 */
export function isBlockedPage(page: ClassifiablePage): boolean {
  return page.status === 403 || page.status === 429 || blockedVerdict(page) !== undefined
}
/** DuckDuckGo's documented `kl` locale values. */
const DDG_KL_CODES: Readonly<Record<string, true>> = {
  'xa-ar': true, 'xa-en': true, 'ar-es': true, 'au-en': true, 'at-de': true,
  'be-fr': true, 'be-nl': true, 'br-pt': true, 'bg-bg': true, 'ca-en': true,
  'ca-fr': true, 'ct-ca': true, 'cl-es': true, 'cn-zh': true, 'co-es': true,
  'hr-hr': true, 'cz-cs': true, 'dk-da': true, 'ee-et': true, 'fi-fi': true,
  'fr-fr': true, 'de-de': true, 'gr-el': true, 'hk-tzh': true, 'hu-hu': true,
  'in-en': true, 'id-id': true, 'id-en': true, 'ie-en': true, 'il-he': true,
  'it-it': true, 'jp-jp': true, 'kr-kr': true, 'lv-lv': true, 'lt-lt': true,
  'xl-es': true, 'my-ms': true, 'my-en': true, 'mx-es': true, 'nl-nl': true,
  'nz-en': true, 'no-no': true, 'pe-es': true, 'ph-en': true, 'ph-tl': true,
  'pl-pl': true, 'pt-pt': true, 'ro-ro': true, 'ru-ru': true, 'sg-en': true,
  'sk-sk': true, 'sl-sl': true, 'za-en': true, 'es-es': true, 'se-sv': true,
  'ch-de': true, 'ch-fr': true, 'ch-it': true, 'tw-tzh': true, 'th-th': true,
  'tr-tr': true, 'ua-uk': true, 'uk-en': true, 'us-en': true, 'ue-es': true,
  've-es': true, 'vn-vi': true, 'wt-wt': true,
}

/** BCP 47 locales whose DuckDuckGo code is not a component swap. */
const DDG_LOCALE_ALIASES: Readonly<Record<string, string>> = {
  'ca-es': 'ct-ca',
  'en-gb': 'uk-en',
  'es-419': 'xl-es',
  'es-us': 'ue-es',
  'ja-jp': 'jp-jp',
  'ko-kr': 'kr-kr',
  'zh-hk': 'hk-tzh',
  'zh-tw': 'tw-tzh',
}

/** Map a parsed BCP 47 `lang:` value to DuckDuckGo's provider-specific `kl`. */
export function localeToKl(lang: string | undefined): string | undefined {
  if (lang === undefined) return undefined
  const locale = lang.toLowerCase().replaceAll('_', '-')
  const alias = DDG_LOCALE_ALIASES[locale]
  if (alias !== undefined) return alias
  const match = /^([a-z]{2})-([a-z]{2})$/.exec(locale)
  if (match === null) return undefined
  const candidate = `${match[2]}-${match[1]}`
  return DDG_KL_CODES[candidate] === true ? candidate : undefined
}


/** A `WebSearchSource` may use `title`/optional fields; built via guarded assignment. */
export class DuckDuckGoEngine implements PublicEngine {
  readonly id: PublicEngineId = 'duckduckgo'
  readonly querySyntax = DUCKDUCKGO_QUERY_SYNTAX

  constructor(
    private readonly userAgent: string,
    private readonly scraper?: PageScraper,
    private readonly browserOnly = false,
  ) {}

  async search(request: PublicSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
    const parsedQuery = request.parsedQuery ?? parseSearchQuery(request.query)
    const form = new URLSearchParams({
      q: formatScraperQuery(request.query, parsedQuery, DUCKDUCKGO_QUERY_SYNTAX),
      kl: localeToKl(parsedQuery.lang) ?? 'us-en',
    })
    if (request.recency !== undefined) form.set('df', RECENCY_TO_DF[request.recency])
    // Matches a real no-JS form submission; DDG's continuation POST carries it too.
    form.set('b', '')

    // The provider returns the full merged list; the web seam owns maxResults
    // truncation. Paginate only past the default page (10) up to the 20-result
    // ceiling oh-my-pi uses, so a small maxResults still enriches consensus.
    const target = Math.min(Math.max(request.maxResults ?? 10, 10), 20)
    const sources: WebSearchSource[] = []
    const seen = new Set<string>()
    let nextForm: URLSearchParams | undefined = form
    let lastHtml = ''

    while (nextForm !== undefined && sources.length < target) {
      const fallbackUrl = new URL(HTML_ENDPOINT)
      for (const [key, value] of nextForm) {
        if (key === 'b' && value === '') continue
        fallbackUrl.searchParams.append(key, value)
      }
      let page: ClassifiablePage
      if (this.browserOnly) {
        if (this.scraper === undefined) {
          throw new BrowserUnavailableError('browser search unavailable: the browser service is not mounted')
        }
        page = await this.escalate(fallbackUrl.href, signal, this.scraper)
      } else {
        try {
          page = await fetchHtml({
            url: HTML_ENDPOINT,
            method: 'POST',
            body: nextForm.toString(),
            userAgent: this.userAgent,
            signal,
          })
        } catch (error) {
          if (signal?.aborted || this.scraper === undefined) throw error
          page = await this.escalateOrThrow(error, fallbackUrl.href, this.scraper, signal)
        }
        if (this.scraper !== undefined && (!isOkStatus(page.status) || isBlockedPage(page))) {
          try {
            page = await this.escalate(fallbackUrl.href, signal, this.scraper)
          } catch (error) {
            if (!(error instanceof BrowserUnavailableError)) throw error
          }
        }
      }
      lastHtml = page.html
      const parsed = parseDuckDuckGo(page.html, Number.POSITIVE_INFINITY)
      const verdict = blockedVerdict(page)
      if (verdict !== undefined) {
        throw new EngineSearchFailure('challenge', `duckduckgo answered with a bot challenge page (${describeChallenge(verdict)})`)
      }
      if (!isOkStatus(page.status)) {
        throw new EngineSearchFailure('http', `HTTP ${page.status}`, page.status)
      }
      const before = sources.length
      for (const source of parsed) {
        if (seen.has(source.url)) continue
        seen.add(source.url)
        sources.push(source)
        if (sources.length >= target) break
      }
      if (sources.length === before) break
      nextForm = sources.length < target ? parseContinuationForm(page.html) : undefined
    }
    return acceptSearchPage(this.id, lastHtml, sources)
  }

  private async escalateOrThrow(
    error: unknown,
    url: string,
    scraper: PageScraper,
    signal?: AbortSignal,
  ): Promise<LoadedHtmlPage> {
    try {
      return await this.escalate(url, signal, scraper)
    } catch (fallbackError) {
      if (fallbackError instanceof BrowserUnavailableError) throw error
      throw fallbackError
    }
  }

  private escalate(url: string, signal: AbortSignal | undefined, scraper: PageScraper): Promise<LoadedHtmlPage> {
    return browserEscalate(url, {
      userAgent: this.userAgent,
      ...(signal !== undefined ? { signal } : {}),
      referer: HOME_URL,
      browser: {
        scrape: scraper,
        homeUrl: HOME_URL,
        ready: { selector: 'div.result', timeoutMs: RESULT_RENDER_TIMEOUT_MS },
        shouldFallback: isBlockedPage,
      },
    })
  }
}

/**
 * Extract the hidden fields from DuckDuckGo's next-page form.
 * Attribute order varies across responses, so each input tag is parsed
 * independently instead of matching one fixed HTML layout.
 */
export function parseContinuationForm(html: string): URLSearchParams | undefined {
  const doc = stripNoise(html)
  for (const formMatch of doc.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/gi)) {
    const form = new URLSearchParams()
    const inner = formMatch[1] ?? ''
    for (const input of scanTags(inner, tag => tag === 'input')) {
      const { name, value } = input.attrs
      if (name !== undefined && name !== '' && value !== undefined) form.append(name, value)
    }
    if (form.has('s') && form.has('vqd')) return form
  }
  return undefined
}

/** Unwrap DuckDuckGo's `uddg` redirect parameter; other http(s) hrefs pass through. */
export function unwrapDdgHref(href: string): string | undefined {
  if (href.startsWith('//duckduckgo.com/l/?uddg=')) {
    const target = new URL(href, 'https://duckduckgo.com').searchParams.get('uddg')
    if (target === null) return undefined
    return isUsableUrl(target) ? target : undefined
  }
  return isUsableUrl(href) ? href : undefined
}

/** Parse DuckDuckGo's static HTML results page into sources. Exported for contract tests. */
export function parseDuckDuckGo(html: string, limit: number): WebSearchSource[] {
  const doc = stripNoise(html)
  const rows = elementsByClass(doc, 'result', 'div')
  const sources: WebSearchSource[] = []
  for (let i = 0; i < rows.length && sources.length < limit; i += 1) {
    const row = rows[i]
    if (row === undefined) continue
    const end = rows[i + 1]?.start ?? doc.length
    const source = parseDuckDuckGoRow(doc.slice(row.end, end))
    if (source !== undefined) sources.push(source)
  }
  return sources
}

function parseDuckDuckGoRow(slice: string): WebSearchSource | undefined {
  const titleAnchor = anchors(slice).find(anchor => (anchor.attrs.class ?? '').split(/\s+/).includes('result__a'))
  if (titleAnchor === undefined) return undefined
  // Paid results arrive as `//duckduckgo.com/y.js?...` ad redirects carrying
  // `ad_provider`/`ad_domain` query params; skip them, keeping only organic rows.
  if (/^\/\/duckduckgo\.com\/y\.js\?/.test(titleAnchor.href)
    || /[?&](ad_provider|ad_domain)=/.test(titleAnchor.href)) return undefined
  const url = unwrapDdgHref(titleAnchor.href)
  if (url === undefined) return undefined

  const title = cleanText(titleAnchor.text)
  const snippetTag = elementsByClass(slice, 'result__snippet').find(tag => tag.tag === 'a' || tag.tag === 'div')
  const snippet = snippetTag === undefined ? undefined : elementText(slice, snippetTag)
  const date = extractPublishedDate(slice)
  const iso = date === undefined ? undefined : /^\d{4}-\d{2}-\d{2}/.exec(date)?.[0]

  return {
    url,
    ...(title.length > 0 ? { title } : {}),
    ...(snippet !== undefined && snippet.length > 0 ? { snippet } : {}),
    ...(iso !== undefined ? { publishedAt: iso } : {}),
  }
}

/**
 * Lift a result row's publication timestamp from DDG markup. Recent HTML
 * renders it as a bare `<span>&nbsp; &nbsp; 2026-07-30T20:19:00.0000000</span>`
 * inside `result__extras__url`; the legacy `result__timestamp` class is kept
 * as a fallback. The scan is restricted to the metadata container so a
 * date-shaped value in a snippet is never attributed as publication metadata.
 */
function extractPublishedDate(slice: string): string | undefined {
  const extras = /<div\b[^>]*\bclass="[^"]*\bresult__extras__url\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(slice)?.[1]
  if (extras !== undefined) {
    for (const span of scanTags(extras, tag => tag === 'span')) {
      const text = elementText(extras, span)
      if (text !== undefined && /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|$)/.test(text)) return text
    }
  }
  const dateTag = elementsByClass(slice, 'result__timestamp').at(0)
  const legacy = dateTag === undefined ? undefined : elementText(slice, dateTag)
  return legacy !== undefined && /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|$)/.test(legacy) ? legacy : undefined
}
