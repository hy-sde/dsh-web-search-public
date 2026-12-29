/**
 * Mojeek engine: independent index, credential-free and the most no-JS friendly
 * engine in the chain. It escalates through the optional host browser service
 * when the plain fetch is answered with the ALTCHA proof-of-work wall or an
 * automated-query refusal. The escalation asks the browser service to handle
 * ALTCHA, waits for the results list, and retries once.
 * @module @hy-sde-org/dsh-web-search-public/engines/mojeek
 */

import type { WebSearchSource } from '@deepseek-ai/dsh-web'
import { EngineSearchFailure, type PublicEngine, type PublicEngineId } from '../types.ts'
import { formatScraperQuery, MOJEEK_QUERY_SYNTAX, type PublicSearchRequest } from '../query.ts'
import { browserFetch, type LoadedHtmlPage, type PageScraper } from './browser-page.ts'
import { challengePageInput, classifyChallengeResponse, describeChallenge, type ChallengeVerdict } from './challenge.ts'
import { acceptSearchPage, cleanText, elementText, elementsByClass, isUsableUrl, scanTags, stripNoise } from './html.ts'

const SEARCH_URL = 'https://www.mojeek.com/search'
const MOJEEK_HOME_URL = 'https://www.mojeek.com/?arc=none&lang=en&lb=en&theme=dark'
const CAPTCHA_SOLVE_TIMEOUT_MS = 45_000

/**
 * Detect challenge markup (response-header, live-form or structural DOM
 * evidence) only when no organic results are available.
 * @param page Loaded search response.
 * @returns The challenge verdict, or `undefined` when the page is a usable result page.
 */
export function robotVerdict(page: LoadedHtmlPage): ChallengeVerdict | undefined {
  const verdict = classifyChallengeResponse(challengePageInput(page))
  if (verdict === undefined || parseMojeek(page.html, 1).length > 0) return undefined
  return verdict
}

/**
 * Detect challenge markup only when no organic results are available.
 * @param page Loaded search response.
 * @returns Whether browser escalation or a challenge failure is required.
 */
export function isRobotPage(page: LoadedHtmlPage): boolean {
  return robotVerdict(page) !== undefined
}

export class MojeekEngine implements PublicEngine {
  readonly id: PublicEngineId = 'mojeek'
  readonly querySyntax = MOJEEK_QUERY_SYNTAX

  constructor(
    private readonly userAgent: string,
    private readonly scraper?: PageScraper,
    private readonly browserOnly = false,
  ) { }

  async search(request: PublicSearchRequest, signal?: AbortSignal): Promise<WebSearchSource[]> {
    const count = Math.min(Math.max((request.maxResults ?? 9) + 1, 1), 20)
    const params = new URLSearchParams({
      q: formatScraperQuery(request.query, request.parsedQuery, MOJEEK_QUERY_SYNTAX),
      s: 'NS',
      t: String(count),
      l: 'en',
    })
    if (request.recency !== undefined) params.set('since', request.recency)
    const url = `${SEARCH_URL}?${params}`
    const page = await browserFetch(url, {
      userAgent: this.userAgent,
      ...(signal !== undefined ? { signal } : {}),
      ...(this.browserOnly ? { browserOnly: true } : {}),
      referer: MOJEEK_HOME_URL,
      ...(this.scraper !== undefined
        ? {
          browser: {
            scrape: this.scraper,
            homeUrl: MOJEEK_HOME_URL,
            altcha: { resultsSelector: 'ul.results-standard li', waitMs: CAPTCHA_SOLVE_TIMEOUT_MS },
            shouldFallback: isRobotPage,
            attempts: 2,
            retryDelayMs: 1_000,
          },
        }
        : {}),
    })
    const verdict = robotVerdict(page)
    // Block classification is independent of browser availability: without a
    // scraper there is no escalation path, and a known block page must become
    // a structured challenge failure — never a successful empty search.
    if (verdict !== undefined) {
      throw new EngineSearchFailure('challenge', `mojeek answered with a bot challenge page (${describeChallenge(verdict)})`)
    }
    return acceptSearchPage(this.id, page.html, parseMojeek(page.html, Number.POSITIVE_INFINITY))
  }
}

/** Parse Mojeek's `ul.results-standard` list. Exported for contract tests. */
export function parseMojeek(html: string, limit: number): WebSearchSource[] {
  const doc = stripNoise(html)
  const list = elementsByClass(doc, 'results-standard', 'ul').at(0)
  if (list === undefined) return []
  const closeIndex = doc.indexOf('</ul>', list.end)
  const region = doc.slice(list.end, closeIndex >= 0 ? closeIndex : doc.length)
  const items = scanTags(region, tag => tag === 'li')
  const sources: WebSearchSource[] = []
  for (let i = 0; i < items.length && sources.length < limit; i += 1) {
    const item = items[i]
    if (item === undefined) continue
    const end = items[i + 1]?.start ?? region.length
    const source = parseMojeekRow(region.slice(item.end, end))
    if (source !== undefined) sources.push(source)
  }
  return sources
}

function isMojeekHost(href: string): boolean {
  try {
    const host = new URL(href).hostname
    return host === 'mojeek.com' || host.endsWith('.mojeek.com')
      || host === 'mojeek.co.uk' || host.endsWith('.mojeek.co.uk')
      || host === 'mojeek.fr' || host.endsWith('.mojeek.fr')
      || host === 'mojeek.de' || host.endsWith('.mojeek.de')
  } catch {
    return false
  }
}

function parseMojeekRow(slice: string): WebSearchSource | undefined {
  const titleMatch = /<h2\b[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(slice)
  const href = titleMatch?.[1]
  if (!isUsableUrl(href) || isMojeekHost(href)) return undefined
  const title = titleMatch === null ? '' : cleanText(titleMatch[2] ?? '')

  const snippetTag = scanTags(slice, (t, attrs) => t === 'p' && (attrs.class ?? '').split(/\s+/).includes('s')).at(0)
  const snippet = snippetTag === undefined ? undefined : elementText(slice, snippetTag)

  return {
    url: href,
    ...(title.length > 0 ? { title } : {}),
    ...(snippet !== undefined && snippet.length > 0 ? { snippet } : {}),
  }
}
