/**
 * Coherent desktop navigation headers for the credential-free engines' plain
 * fetch — a port of oh-my-pi's `browser-headers.ts` minus the randomizer.
 * The header set is derived from the caller's Chrome-shaped `User-Agent`, so
 * client hints (Sec-Ch-Ua*) and the UA string stay internally consistent (a
 * mismatched pair is itself a bot signal). This only makes the cheap fetch
 * path look like a real browser; optional escalation through the host browser
 * service lives in `browser-page.ts`.
 * @module @hy-sde-org/dsh-web-search-public/engines/browser-headers
 */

/** A desktop browser whose stable major advances on a four-week cadence. */
export type CadenceBrowser = 'chrome' | 'firefox'

/** Desktop operating system tokens used in browser user-agent strings. */
export type OperatingSystem = 'windows' | 'macos' | 'linux'

/**
 * One known stable release per four-week-cadence browser, counted forward by
 * {@link latestMajor}. Mirrors oh-my-pi's release math so generated user
 * agents do not age into a bot signal (Akamai rejects stale Chrome majors).
 */
const RELEASES: Readonly<Record<CadenceBrowser, { major: number; releasedMs: number }>> = {
  chrome: { major: 131, releasedMs: Date.UTC(2024, 10, 12) },
  firefox: { major: 133, releasedMs: Date.UTC(2024, 10, 26) },
}
const RELEASE_MS = 28 * 86_400_000

/** Newest stable major of Chrome or Firefox at `now` (ms since the epoch). */
export function latestMajor(browser: CadenceBrowser, now = Date.now()): number {
  const { major, releasedMs } = RELEASES[browser]
  return major + Math.max(0, Math.floor((now - releasedMs) / RELEASE_MS))
}

function platformToken(operatingSystem: OperatingSystem): string {
  return operatingSystem === 'windows'
    ? 'Windows NT 10.0; Win64; x64'
    : operatingSystem === 'macos'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64'
}

/**
 * Desktop Chrome user agent on `operatingSystem`, at the current stable major
 * unless `version` is given. The default engine UA and `Sec-Ch-Ua` hints are
 * both derived from this so they never disagree.
 */
export function chromeUserAgent(operatingSystem: OperatingSystem = 'macos', version = latestMajor('chrome')): string {
  return `Mozilla/5.0 (${platformToken(operatingSystem)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`
}

/**
 * Build one internally consistent desktop navigation header set for a
 * Chrome-shaped `User-Agent`. Non-Chrome agents still get the Sec-Fetch*
 * navigation shape, just without client hints.
 */
export function buildBrowserNavigationHeaders(userAgent: string): Record<string, string> {
  const chrome = /Chrome\/(\d+)(?:\.(\d+)\.(\d+))?/.exec(userAgent)
  const secChUa = chrome === null
    ? undefined
    : `"Google Chrome";v="${chrome[1]}", "Chromium";v="${chrome[1]}", ";Not A Brand";v="99"`

  const headers: Record<string, string> = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'max-age=0',
    Priority: 'u=0, i',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
    'User-Agent': userAgent,
  }
  if (secChUa !== undefined) {
    headers['Sec-Ch-Ua'] = secChUa
    headers['Sec-Ch-Ua-Mobile'] = '?0'
    headers['Sec-Ch-Ua-Platform'] = '"macOS"'
  }
  return headers
}
