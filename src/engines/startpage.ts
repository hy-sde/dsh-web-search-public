/**
 * Startpage engine: lifts the anonymous search form's hidden fields from the
 * homepage, then posts the query. Results are Google-indexed but the page is
 * parseable without JS (may be bot-challenged).
 * @module @hy-sde-org/dsh-web-search-public/engines/startpage
 */

import type { WebSearchSource } from '@deepseek-ai/dsh-web'
import { EngineSearchFailure, type PublicEngine, type PublicEngineId } from '../types.ts'
import { formatScraperQuery, GOOGLE_QUERY_SYNTAX, type PublicSearchRequest } from '../query.ts'
import {
  browserEscalate,
  BrowserUnavailableError,
  type LoadedHtmlPage,
  type PageScraper,
} from './browser-page.ts'
import { challengePageInput, classifyChallengeResponse, describeChallenge, type ChallengeVerdict } from './challenge.ts'
import { acceptSearchPage, anchors, cleanText, elementText, elementsByClass, isUsableUrl, scanTags, stripNoise } from './html.ts'
import { fetchHtml, isOkStatus } from './http.ts'

const HOME_URL = 'https://www.startpage.com/'
const SEARCH_URL = 'https://www.startpage.com/sp/search'
const RESULT_RENDER_TIMEOUT_MS = 10_000
const RECENCY_TO_WITH_DATE = { day: 'd', week: 'w', month: 'm', year: 'y' } as const

type ClassifiablePage = Pick<LoadedHtmlPage, 'html' | 'status' | 'cfMitigated' | 'contentType'>

/**
 * Detect challenge evidence (response-header, live-form, structural DOM) with
 * verdict detail, without rejecting query echoes.
 * @param page Loaded search response.
 * @returns The challenge verdict, or `undefined` when the page is usable.
 */
export function blockedVerdict(page: ClassifiablePage): ChallengeVerdict | undefined {
  const verdict = classifyChallengeResponse(challengePageInput(page))
  if (verdict === undefined || parseStartpage(page.html, 1).length > 0) return undefined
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

export class StartpageEngine implements PublicEngine {
  readonly id: PublicEngineId = 'startpage'
  readonly querySyntax = GOOGLE_QUERY_SYNTAX

  constructor(
    private readonly userAgent: string,
    private readonly scraper?: PageScraper,
    private readonly browserOnly = false,
  ) {}

  async search(request: PublicSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
    const query = formatScraperQuery(request.query, request.parsedQuery)
    const withDate = request.recency === undefined ? undefined : RECENCY_TO_WITH_DATE[request.recency]
    const fallbackUrl = new URL(SEARCH_URL)
    fallbackUrl.searchParams.set('query', query)
    fallbackUrl.searchParams.set('lang', 'english')
    if (withDate !== undefined) fallbackUrl.searchParams.set('with_date', withDate)

    let page: ClassifiablePage
    if (this.browserOnly) {
      if (this.scraper === undefined) {
        throw new BrowserUnavailableError('browser search unavailable: the browser service is not mounted')
      }
      page = await this.escalate(fallbackUrl.href, signal, this.scraper)
    } else {
      // Best effort: any failure on the homepage handshake (network, non-OK,
      // challenge shell, markup drift) falls back to a direct GET search.
      let hidden: Record<string, string> = {}
      try {
        const home = await fetchHtml({ url: HOME_URL, userAgent: this.userAgent, signal })
        if (isOkStatus(home.status)) hidden = collectHiddenInputs(home.html)
      } catch (error) {
        if (signal?.aborted) throw error
      }

      if (hidden.sc !== undefined) {
        const form = new URLSearchParams({
          ...hidden,
          query,
          lang: 'english',
        })
        if (withDate !== undefined) form.set('with_date', withDate)
        try {
          page = await fetchHtml({
            url: SEARCH_URL,
            method: 'POST',
            body: form.toString(),
            userAgent: this.userAgent,
            signal,
          })
        } catch (error) {
          if (signal?.aborted || this.scraper === undefined) throw error
          page = await this.escalateOrThrow(error, fallbackUrl.href, this.scraper, signal)
        }
      } else {
        try {
          page = await fetchHtml({ url: fallbackUrl.href, userAgent: this.userAgent, signal })
        } catch (error) {
          if (signal?.aborted || this.scraper === undefined) throw error
          page = await this.escalateOrThrow(error, fallbackUrl.href, this.scraper, signal)
        }
      }

      if (this.scraper !== undefined && (!isOkStatus(page.status) || isBlockedPage(page))) {
        try {
          page = await this.escalate(fallbackUrl.href, signal, this.scraper)
        } catch (error) {
          if (!(error instanceof BrowserUnavailableError)) throw error
        }
      }
    }

    const sources = parseStartpage(page.html, Number.POSITIVE_INFINITY)
    const verdict = blockedVerdict(page)
    if (verdict !== undefined) {
      throw new EngineSearchFailure('challenge', `startpage answered with a bot challenge page (${describeChallenge(verdict)})`)
    }
    if (!isOkStatus(page.status)) {
      throw new EngineSearchFailure('http', `HTTP ${page.status}`, page.status)
    }
    return acceptSearchPage(this.id, page.html, sources)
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
        ready: { selector: '.result', timeoutMs: RESULT_RENDER_TIMEOUT_MS },
        shouldFallback: isBlockedPage,
      },
    })
  }
}

/** Hidden fields Startpage's search form needs; the `query` field is supplied by callers. Exported for tests. */
export function collectHiddenInputs(html: string): Record<string, string> {
  const doc = stripNoise(html)
  const out: Record<string, string> = {}
  for (const open of scanTags(doc, tag => tag === 'input')) {
    const { type, name, value } = open.attrs
    if (name === undefined || name === '') continue
    if (name.toLowerCase() === 'query') continue
    if (type !== undefined && type !== '' && type !== 'hidden') continue
    out[name] = value ?? ''
  }
  return out
}

/** Parse Startpage's result page. Exported for contract tests. */
export function parseStartpage(html: string, limit: number): WebSearchSource[] {
  const doc = stripNoise(html)
  const rows = elementsByClass(doc, 'result', 'div')
  const sources: WebSearchSource[] = []
  for (let i = 0; i < rows.length && sources.length < limit; i += 1) {
    const row = rows[i]
    if (row === undefined) continue
    const end = rows[i + 1]?.start ?? doc.length
    const source = parseStartpageRow(doc.slice(row.end, end))
    if (source !== undefined) sources.push(source)
  }
  return sources
}

function isStartpageHost(href: string): boolean {
  try {
    const host = new URL(href).hostname
    return host === 'startpage.com' || host.endsWith('.startpage.com')
  } catch {
    return false
  }
}

function parseStartpageRow(slice: string): WebSearchSource | undefined {
  const link = anchors(slice).find(anchor => {
    if (!isUsableUrl(anchor.href) || anchor.text.length === 0 || isStartpageHost(anchor.href)) return false
    const classes = (anchor.attrs.class ?? '').split(/\s+/)
    return classes.includes('result-title') || classes.includes('result-link')
  })
  if (link === undefined) return undefined

  const heading = /<h[23]\b[^>]*>([\s\S]*?)<\/h[23]>/i.exec(slice)?.[1]
  const title = heading === undefined ? link.text : cleanText(heading)
  const snippetTag = elementsByClass(slice, 'description', 'p').at(0)
  const snippet = snippetTag === undefined ? undefined : elementText(slice, snippetTag)

  return {
    url: link.href,
    ...(title.length > 0 ? { title } : {}),
    ...(snippet !== undefined && snippet.length > 0 ? { snippet } : {}),
  }
}
