# Operations notes

Runtime behavior, expectations, and troubleshooting for the credential-free search fan-out.

## Worst-case latency

Each search contacts every configured engine in parallel and is bounded by aggregate
deadlines: `softDeadlineMs` (default 5 s), `publicDeadlineMs` (default 20 s) for the public
lane, and `hardDeadlineMs` (default 30 s) as the **overall** budget for the whole search
across both lanes, retries, and their backoff — not per attempt. The public lane returns at
the earliest of: all engines settled, the soft deadline with at least one success in hand,
its `publicDeadlineMs` cap, or the hard deadline — then aborts still-running engines. When
the public lane fails or is in cooldown and `browserFallback` is enabled, the browser-only
lane runs with the remaining overall budget capped by `browserFallbackTimeoutMs` (default
20 s). The worst case is therefore ≈ `hardDeadlineMs` (30 s default), well under the
60-second search budget `dsh-tool-web` books in the shipped harness bundle. If you raise
`hardDeadlineMs` toward or past 60 s, give `tool-web` a matching `searchTimeoutMs` in your
profile patch.

A note on the soft deadline: the aggregate deliberately waits for stragglers up to
`softDeadlineMs` to enrich consensus, so even when one engine answers instantly, a slower
engine can hold the call to the soft window. Lower `softDeadlineMs` for lower latency at the
cost of thinner consensus.

`maxConcurrentPerEngine` counts raw engine operations. A timed-out facade aborts its
operation but retains the slot until that operation settles, so signal-ignoring cleanup cannot
overlap another request to the same engine. Queue time consumes the aggregate deadline; an
admitted attempt uses only the remaining budget.

## Engine expectations (July-2026 baseline)

| Engine | Typical live behavior | Failure mode |
| --- | --- | --- |
| Startpage | organic results via `div.result` (`result-title`/`result-link`); homepage-token POST, GET fallback | bot challenge → structured `challenge` failure |
| DuckDuckGo | organic results via `div.result__body`; wrapper URLs unwrapped; ads skipped; continuation-form pagination; dates from `result__extras__url` | recognized challenge or unrecognized page → structured failure |
| Ecosia | `article[data-test-id="organic-result"]` cards or `a.result__a` + `p.result__quote`; frequently 403 for headless clients | HTTP 403 or challenge → breaker trip; optional browser escalation |
| Google | consent-cookie scrape of `div#search` `<h3>` anchors (`udm=14` web results) | consent/JS wall → challenge; optional browser escalation |
| Mojeek | `ul.results-standard` / `li` / `h2` anchors + `p.s` | ALTCHA wall → challenge; optional browser escalation |


Challenge classification mirrors the harness-core rule: a `cf-mitigated: challenge` response
header or a live `js_challenge` form field names the protection on any status, body markers
(`_cf_chl_opt`, `captcha-delivery.com`, `px-captcha`, …) are trusted only on non-2xx responses,
and structural DOM evidence names the protection only when the page yielded zero organic
results. An ordinary 2xx page that merely quotes or embeds these markers is not a wall.

The engine list and markup are validated by the opt-in real test
(`DSH_WEB_SEARCH_REAL_E2E=1 npm run test:real`). Engine markup changes (or bot-challenge
policy changes) are the main reason a parser breaks; re-run the real test after any parser
change and record what you observed.

## Outbound request profile

- User-Agent: the current stable Chrome major (counted from the four-week release cadence
  in `src/engines/browser-headers.ts`) formatted as a macOS Chrome UA in `src/types.ts`. It
  deliberately differs from `web-fetch-http`’s product User-Agent so search engines receive
  a realistic, non-stale client rather than a crawler identity.
- Accept: `text/html, application/xhtml+xml, text/plain;q=0.9, */*;q=0.5`, plus an
  accept-language header.
- Body limits: plain-fetch responses are capped at 2 MiB while streaming; rendered browser
  HTML is rejected above 2 Mi characters.
- Redirects: plain-fetch legs use `redirect: "error"`. Browser escalation follows redirects
  and may load subresources like a normal page.
- Fan-out: compatible configured engines are contacted per query. An engine that cannot
  enforce an `intext:` or absolute-date constraint is skipped and named in the result notice.
  Startpage makes two top-level requests; browser escalation may add home-page navigation,
  target navigation, redirects, subresources, and a bounded Mojeek retry.
- Browser fallback lane: when the public lane fails (`WEB_PROVIDER_ERROR`) or is in its
  all-failed cooldown, `search-proxy` skips the plain fetch and loads the engine search pages
  directly through `ctx.browser.fetchPageHtml`. It is skipped on caller abort, accepted
  no-results pages, a missing browser service, or an exhausted overall deadline. Its result
  carries a notice naming the fallback; if both lanes fail the error combines both reasons.
- The browser fallback uses `BrowserService.fetchPageHtml`, which launches its own dedicated
  scratch browser (launch/patchright, `WEB_SCRAPE_CWD`) and never uses or disturbs the
  `browser` tool's tabs, the user's relay tabs, or a configured `cdp_url` attach browser.
- Browser fetch provider (`web.fetchProvider: public`): `web_fetch` navigates the same
  scratch browser to the requested URL, follows cross-origin redirects, waits for
  `domcontentloaded` plus a bounded 5 s best-effort `load` wait, strips scripts/styles and
  other inert markup, and returns the rendered page as HTML to `dsh-tool-web`. It accepts
  only http(s) URLs without embedded credentials, caps returned HTML at 2 Mi characters, and
  maps browser navigation failures onto `WEB_FETCH_*` / `WEB_PROVIDER_ERROR` codes. It is
  independent of `search-proxy`; select `http` again to restore the direct fetcher.
- There is no IP pooling. Browser-engine and fetched-page cookies and storage may persist in
  the scraper context owned by the mounted browser service.

## When results look wrong

1. **No engine produced an accepted page** → the tool returns `WEB_PROVIDER_ERROR` with
   per-engine reasons: challenge, HTTP status, invalid or oversized response, timeout,
   transport error, or hard-deadline expiry. With `browserFallback: true` and the browser
   service mounted, the browser-only lane is tried first; a success adds a notice and a
   double failure combines both lane messages (`…; browser fallback failed: …`).
   A public-lane cooldown fast-fail also triggers the browser lane, so a working browser can
   still serve searches while the public engines rest.
2. **One engine is flaky or incompatible with strict query operators** → the fan-out absorbs
   it and returns a structured notice. Nonempty partial results report
   `search coverage was degraded (…)`; empty partial results report
   `no engine returned results (…)`.
3. **A search legitimately has no matches** → only a page with an explicit no-results marker
   is accepted as `[]`; unknown HTTP-200 HTML remains a retryable engine failure.
4. **Want a different engine set or order** → configure `engines`.
5. **Want tighter latency or less amplification** → lower `softDeadlineMs`, shorten
   `engines`, lower `maxConcurrentPerEngine`, or combine them.
6. **Over-narrow query returns `[]` with a filter notice** → positive dimensions are strict
   unless `relaxPositiveConstraints: true`; negative filters are always strict. Unsupported
   Boolean combinations are forwarded verbatim. Engines that cannot enforce body-text or
   absolute-date constraints are skipped rather than returning unverified matches.
7. **Notices or recency are absent from a model tool call on Harness 0.2.2-rc.3** → that
   published `dsh-tool-web` does not render notices or expose recency. Programmatic `ctx.web`
   calls retain both; use `after:`/`before:` query operators for model calls on that release.
8. **Want the DeepSeek route** → set `web.searchProvider: deepseek-official` and provide
   `DEEPSEEK_API_KEY`.
9. **`web_fetch` hits HTTP 403 or redirect-limit errors** → set `web.fetchProvider: public`
   (or choose **Browser fetch** on the Web search and fetch page). The bundled browser fetches
   the page with a browser identity and follows redirects; the built-in `http` provider remains
   available as `http`.

## Web fetch provider

The root `search-proxy` row also registers `BrowserFetchProvider` in `ctx.web`'s fetch map
under id `public` (title **Browser fetch**). When `web.fetchProvider` selects `public`,
`web_fetch` opens the URL in the same scratch browser used by search escalation:

- first fetch starts the scratch browser (typically 1–3 s cold start); later fetches reuse it;
- pages wait for `domcontentloaded` and up to 5 s for `load`; slow subresources do not block
  indefinitely;
- scripts, styles, noscript, templates, SVG/canvas, frames, plugins, and stylesheet links are
  stripped before the rendered HTML goes to `dsh-tool-web` (which converts to Markdown and
  applies its own output cap);
- the final URL and HTTP status are returned; Chrome network failures map to standard
  `WEB_FETCH_*` codes (`WEB_FETCH_TIMEOUT` for navigation timeouts, `WEB_ABORTED` for caller
  cancellation, `WEB_PROVIDER_ERROR` if the browser row is disabled).

## Self-update

The **Public web search** settings page includes a **Plugin updates** card backed by the
owner-only Host route `/api/dsh-web-search-public/update`:

- `GET` returns the cached status (running version, installed version from the profile's
  `node_modules` copy, update mode, cached newer versions, last check time). It performs no
  network I/O.
- `POST {"action":"check"}` asks the registry for newer versions. When DSH exposes
  `pluginManager.listVersions`, that service is used (it respects the profile's registry
  configuration and reports compatibility and deprecation); otherwise the route reads the npm
  packument directly.
- `POST {"action":"install","version":"x.y.z"}` installs a strictly newer version. With
  `pluginManager.updateBundle` available, DSH handles compatibility checks, removal/rollback,
  and HMR; otherwise the route runs the profile package manager with
  `add @hy-sde-org/dsh-web-search-public@<version> --save-exact` and reports that a restart is
  required.
- Local `file:` / `link:` / Git dependency specs are refused rather than overwritten.
- Only one check or install runs at a time; concurrent requests return `already: true` or an
  in-progress error.

If HMR unloads this plugin while an update is in flight, the HTTP response may be interrupted;
reload the settings page after the update settles to read the new installed version.

## Browser service (independent of search)

The `browser` row owns `ctx.browser` and the `tool-browser` row registers the `browser` tool;
both remain available to the model for non-search tasks regardless of whether `search-proxy`
runs, succeeds, or is selected for `web_fetch`. The browser service launches real Chrome-family
browsers and can attach to an existing CDP endpoint or drive the user's own tabs through the
loopback relay + extension. See [browser.md](browser.md) for backends, settings, and patchright
setup.

Patchright setup checks the npm registry for the latest patchright version on each status
request. When a newer version exists, **Update to vX** runs `pnpm add patchright@<version>`
and then `pnpm exec patchright install chromium` (unless a system `channel` is configured),
because the running process still has the old patchright module cached; the card reports that
DSH must restart to load the new module. If the registry is unreachable, the card still shows
the local installation status and the update button is omitted.

## Privacy hygiene

- Queries go to all configured public engines verbatim. Never search with secrets or PII.
- The plugin reads no API key or account token. Requests include the browser-shaped user
  agent, Google's fixed consent cookie on Google requests, and engine-issued state retained
  by the mounted browser service's scraper context. Browser fetch sends requested URLs and
  page subresources through the same browser context; cookies and storage may persist between
  fetched pages until the browser service is stopped.
- If a deployment must not disclose a query to third parties, do not use this provider.
