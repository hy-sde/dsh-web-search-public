> [!NOTE]
> 📦 This plugin is developed in the standalone [**hy-sde/dsh-web-search-public**](https://github.com/hy-sde/dsh-web-search-public) repository — file issues & pull requests there.
> npm: [`@hy-sde-org/dsh-web-search-public`](https://www.npmjs.com/package/@hy-sde-org/dsh-web-search-public)

![dsh-web-search-public overview](docs/web-search-public-intro.png)

# dsh-web-search-public — credential-free web search + browser for DeepSeek Harness

A zero-API-key web search provider and agentic browser for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).
With a single `web_search` call it **fans the query out to all five public engines in
parallel — Startpage, DuckDuckGo, Ecosia, Google, Mojeek** — and consolidates the answers by
cross-engine consensus, so a single engine's bot challenge, timeout, or empty page is
absorbed by the others rather than failing the search — though coverage can shrink, and an
empty result names which engines contributed and which were blocked. No API keys, no
accounts, no setup.

The same package also provides the host `ctx.browser` service (stealth launch, patchright,
CDP-attach, and relay backends), the model-facing `browser` tool, and a browser-backed
`web_fetch` provider (`id: public`, title **Browser fetch**) that follows cross-origin
redirects, renders JavaScript, and avoids the built-in direct fetcher's frequent 403 and
redirect failures. The `search-proxy` orchestrator uses that browser as an automatic fallback
lane when the public search lane fails or is cooling down; browser-only tasks keep using the
browser tool independently.
The former `@hy-sde-org/dsh-browser` and `@hy-sde-org/dsh-tool-browser` packages are retired
and merged here.

| Identity | Value |
| --- | --- |
| Package | `@hy-sde-org/dsh-web-search-public` |
| Version | `0.4.1-alpha.2.1` (tracks DSH `0.4.1-alpha.2`; trailing `.N` is the plugin revision) |
| Plugin rows | `search-proxy`, `browser`, `tool-browser` |
| Search service / plugin id | `search-proxy` |
| Search provider id / title | `public` / `Public web search` |
| Fetch provider id / title | `public` / `Browser fetch` |
| Engines (fanned out) | `startpage`, `duckduckgo`, `ecosia`, `google`, `mojeek` |

Package versions follow the DeepSeek Harness release they target and append a plugin revision
suffix: `0.4.1-alpha.2.1` is the first plugin revision for DSH `0.4.1-alpha.2`.

> **Based on [oh-my-pi](https://github.com/can1357/oh-my-pi)** — the credential-free engine
> scrapers are ported from oh-my-pi’s `web/search/providers`, and the provider is a faithful
> port of oh-my-pi’s parallel `searchPublicWeb` aggregate (fan-out, soft/hard deadlines,
> consensus merge), adapted to the DeepSeek Harness `ctx.web` seam.
> oh-my-pi is MIT-licensed (Mario Zechner, Can Bölük); see
> [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Why

DeepSeek Harness ships search providers that need an API key (DeepSeek, Exa, Perplexity).
This bundle is the credential-free default: each search is an anonymous request to every
public search engine in parallel. A bot-challenged, rate-limited, or down engine is absorbed
— the answer comes from whichever engines responded, and results that several engines agree
on are ranked first. The whole call is bounded by soft/hard deadlines, so a hung engine can
never pin a search to the tool budget.

## Prerequisites

- Node.js 22.19 or newer with npm and pnpm on `PATH`;
- DeepSeek Harness `0.3.0-rc.4`, `0.4.0-alpha.1`, `0.4.1-alpha.1`, or `0.4.1-alpha.2` including the standard `dsh` CLI;
- no API keys.

Install the Harness CLI and pnpm before continuing:

```bash
npm install --global @deepseek-ai/dsh@0.4.1-alpha.2 pnpm
dsh --version
```

## Quick start

### Route A — published npm package (recommended)

```bash
dsh plugin --profile web add @hy-sde-org/dsh-web-search-public
```

### Route B — from a Git repository

The Web **Add plugin** dialog's Git repository target accepts
`https://github.com/hy-sde/dsh-web-search-public`. The CLI equivalent is:

```bash
dsh plugin --profile web add https://github.com/hy-sde/dsh-web-search-public
```

pnpm fetches the Git checkout and runs this package's `prepack` build
(`npm run build`: host `tsc` plus the client `tsdown` bundle). Because the checkout carries the
source rather than built `dist/`,
pnpm 11 requires that build script to be approved: the Web dialog offers to approve the pending
build and writes the `allowBuilds` entry to the profile's `pnpm-workspace.yaml`; the CLI reports
the entry to add before retrying. In the Web dialog, keep the install **Registry** set to an npm
registry endpoint such as `https://registry.npmjs.org/` (or the offered mirror) — the Git target
still resolves its npm dependencies from that registry, and an npmjs.com package page is not a
registry.

### Route C — from a local checkout (validate or hack on the plugin)

```bash
git clone https://github.com/hy-sde/dsh-web-search-public.git
cd dsh-web-search-public
npm ci
PACKAGE_TARBALL="$(npm pack | tail -n 1)"
dsh plugin --profile web add "$PWD/$PACKAGE_TARBALL"
cd ..
```

`npm pack` runs the normal `prepack` build and produces a tarball containing `dist/`.

### Pin the search provider

Installing and enabling the bundle only **registers** the provider under id `public`; it does not
change `web.searchProvider`. The web seam selects by `web.searchProvider`:

- With `searchProvider` unset, **Automatic** selection prefers the built-in DeepSeek providers:
  `deepseek-search-api` (DeepSeek Search API) on every route in DSH `0.4.1-alpha.2`, and in older
  harnesses `deepseek-official` (DeepSeek server-side search) on `deepseek-official` and
  `deepseek-account` routes with `deepseek-search-api` on every other route.
- This plugin is auto-selected only when it is the sole usable search provider. When several
  providers are usable and none is preferred, the seam raises `WEB_PROVIDER_AMBIGUOUS` instead of
  falling back.

Pin the installed provider after installing:

1. Open **Plugins** → **Built-in plugin settings** → **Web search and fetch**.
2. Under **Web search provider**, choose **Public web search** (provider id `public`) instead of
   **Automatic**.
3. For `web_fetch`, under **Web fetch provider**, choose **Browser fetch** (provider id `public`)
   instead of **Direct fetch**. Pages then open through the bundled stealth browser, which
   follows redirects, renders JavaScript, and avoids the direct fetcher's 403/redirect failures.
4. Save. Both selections are volatile `web` settings and apply to the next search/fetch without
   a restart; reload the page and reopen the card to confirm the menus still show **Public web
   search** and **Browser fetch**.

Alternatively, pin both in the profile patch. A patch replaces the target row's whole `config`,
so keep the other fields the base bundle sets:

```yaml
- id: web
  config:
    searchProvider: public
    fetchProvider: public
```

Use either the settings page or the profile patch; the settings page keeps the rest of the `web`
row intact. The plain direct fetcher remains registered as provider `http` and can be selected
again at any time; the browser fetch provider requires the bundled `browser` row to be enabled.

### Verify the install and selection

1. **Composed configuration.** Check the profile's composed rows (use `DSH_HOME` when the profile
   lives outside `~/.dsh`):

   ```bash
   DSH_HOME="$HOME/.dsh-stock" pnpm dsh --profile web --dump-config
   ```

   The tree must contain the inserted rows:

   ```yaml
   - id: search-proxy
     name: '@hy-sde-org/dsh-web-search-public'
   - id: browser
     name: '@hy-sde-org/dsh-web-search-public/browser'
   - id: tool-browser
     name: '@hy-sde-org/dsh-web-search-public/tool-browser'
   ```

   On harnesses that ship a bundled `web-search-public` row, that row is disabled. DSH
   `0.3.0-rc.4` ships `web-search-deepseek` and `web-deepseek-api` instead, so the plugin's no-op
   disable entry can log `patch: entry "web-search-public" not found`; that warning is harmless.

2. **Provider selection.** Open **Plugins** → **Built-in plugin settings** → **Web search and
   fetch**. The **Web search provider** menu must show **Public web search** with the description
   "No API key or account is needed; results are consensus-merged from public search engines, and
   coverage can drop when an engine rate-limits or challenges requests.", not **Automatic** or a
   DeepSeek provider. The **Web fetch provider** menu must show **Browser fetch** when
   `fetchProvider` is pinned to `public`.

3. **Serving a search.** Start a new session and ask the agent to run `web_search`. With
   `searchProvider` pinned to `public`, the seam cannot fall back to a built-in provider: if the
   bundle is disabled or fails to load, the search fails with
   `WEB_PROVIDER_CONFIGURED_MISSING` (`configured web provider "public" is not registered`). A
   successful search contacts the public engines and never the DeepSeek API endpoint, and returns
   merged sources (plus optional coverage notices) with no synthesized answer `content`.

4. **Serving a fetch.** Ask the agent to run `web_fetch` on a page that needs redirects or
   JavaScript (or that returns 403 to a direct client). With `fetchProvider` pinned to `public`,
   the page is loaded in the bundled scratch browser and returned as rendered Markdown; the
   browser row must be enabled.

### Manage settings from the Web UI

The package ships a browser half (`src/client/index.ts`, built to `dist/client.js` and served
through `dsh.client`). It registers **Public web search** and **Browser** in **Settings** and adds
**Configure** controls on the plugin rows on the **Plugins** page. The **Public web search** page
covers the search-proxy settings:

- **Search engines**: toggle Startpage, DuckDuckGo, Ecosia, Google, and Mojeek (at least one).
- **Aggregate deadlines**: per-engine timeout, soft deadline, hard deadline, public lane deadline.
- **Browser fallback**: enable/disable the browser fallback lane and set its timeout.
- **Retries and circuit breaker**: max retries, retry delay, failure cooldown, engine backoff, max
  engine backoff, max concurrency per engine.
- **Result output**: max snippet characters.
- **Query behavior**: relax positive constraints and User-Agent.

The page validates whole numbers, minimums, `hardDeadlineMs >= softDeadlineMs`,
`maxEngineBackoffMs >= engineBackoffMs`, and non-empty engines/User-Agent before writing. **Save
changes** persists only changed fields as profile-patch overrides; **Reset overrides** clears user
overrides back to inherited/default values. New searches use the updated configuration immediately;
in-flight searches finish on the previous provider instance. A cross-field-invalid live value is
ignored with a Host warning while the previous provider stays active.

### Update the plugin from the Web UI

The **Public web search** settings page includes a **Plugin updates** card. It shows the running
and installed versions, checks the npm registry for newer releases, and installs a newer compatible
version without leaving DSH:

- On DSH builds that expose `pluginManager.listVersions` / `pluginManager.updateBundle` (the
  `0.4.0-alpha.1` line), the card uses DSH's own plugin manager: it checks compatibility and
  rollback, and applies the update live when HMR is enabled or reports **restart DSH to finish**
  when it is not.
- On older DSH builds without those methods, the card falls back to the running profile's package
  manager (`pnpm add @hy-sde-org/dsh-web-search-public@<version> --save-exact`) and reports that a
  restart is required.
- Local `file:` / `link:` / Git pins are never overwritten; the card reports that the plugin was
  installed from a local source and must be updated through that source.
- The card only talks to the owner-only Host route `/api/dsh-web-search-public/update`; reading
  status performs no network I/O. **Check for updates** queries the registry, and **Update to
  vX** installs the selected newer version.

The **Browser** settings page has a separate **Patchright setup** card that checks the npm
registry for newer `patchright` releases and offers **Update to vX**; upgrading downloads the
matching Chromium build and asks for a DSH restart.

If HMR reloads the plugin while an update request is in flight, the response may be interrupted;
reload the settings page to see the new installed version.

### Run

```bash
dsh web
```

Ask the agent to `web_search` something. The tool returns rendered sources from the
consensus-merged fan-out.

### Uninstall

```bash
dsh plugin --profile web remove @hy-sde-org/dsh-web-search-public
```

> **Already shipped?** If your harness checkout already mounts `web-search-public` in its base
> bundle, the patch disables that row and mounts this package under the distinct `search-proxy`
> row id, so the provider id `public` is registered exactly once.

## What the bundle does

The package declares a DSH bundle (`dsh.bundle.patch` → `cordis.patch.yml`), so `dsh plugin`
installs it and applies its patch layer to the profile:

1. disables the bundled `web-search-public` row when the harness ships one (a no-op patch on
   harnesses without it),
2. inserts the `search-proxy` search row plus the independent `browser` service row and
   `tool-browser` tool row, and
3. declares the browser half (`dsh.client` + `./client` export), which registers both the
   **Public web search** and **Browser** management pages while the rows are enabled.

The `browser` and `tool-browser` rows are not gated on search: browser-only tasks keep the
`ctx.browser` service and `browser` tool whether or not a search runs. Disabling just the
`search-proxy` row leaves the browser rows active.

The patch does not rewrite the `web` row. Existing `searchProvider` and `fetchProvider`
choices remain intact; the bundle registers provider id `public` with title **Public web
search** and the picker description shown in [Verify the install and selection](#verify-the-install-and-selection).
Leaving `web.searchProvider` unset does not select this plugin while built-in DeepSeek providers
are usable: Automatic prefers `deepseek-search-api` on every route in DSH `0.4.1-alpha.2`
(`deepseek-official` on DeepSeek model routes and `deepseek-search-api` elsewhere in older
harnesses), or raises `WEB_PROVIDER_AMBIGUOUS` when several providers are usable. Pin the
provider as described in [Pin the search provider](#pin-the-search-provider).

The keyed DeepSeek route (`web-search-deepseek`, provider id `deepseek-official`) is not
disabled. Deployments that prefer it keep `web.searchProvider: deepseek-official` (or leave
Automatic on a DeepSeek model route) and provide the `DEEPSEEK_API_KEY` credential. This bundle
registers a browser-backed fetch provider (`id: public`, title **Browser fetch**) in
`ctx.web`'s fetch map; `web.fetchProvider` still selects which fetch provider `web_fetch` uses,
and `tool-web` settings are unchanged.

## How the fan-out works

`PublicSearchProvider.search()` races `engines` concurrently (a faithful port of oh-my-pi’s
`searchPublicWeb`):

```text
         ┌────────────────────── fan-out (one query) ──────────────────────┐
         ▼            ▼            ▼            ▼            ▼
     startpage    duckduckgo     ecosia      google       mojeek
         └────────────► consensus merge ◄────────────────┘
```

- Every engine is asked in parallel under one **overall hard deadline** shared by all retry
  attempts. The race returns at the **earliest** of: all engines settled, the **soft deadline**
  (5 s default) with at least one success in hand, or the **hard deadline** (30 s default)
  regardless — then aborts every still-running engine. If the soft deadline passes with no
  success yet and something is still in flight, the call keeps waiting up to the hard deadline
  for the first success.
- Sources are deduplicated across engines (case/`www.`/trailing-slash-normalized URLs) and
  ranked by **cross-engine consensus** — how many engines returned a URL, counting one vote
  per engine even when one engine's answer contains several URL variants of the same page —
  then best rank, then engine order. The most informative snippet wins; the earlier engine’s
  title/URL win equal-rank ties. Each returned snippet is capped to `snippetMaxChars` (default
  500, ellipsis included) after query filtering. The provider returns the full merged list; the
  web seam caps it to the request's `maxResults` and sets `truncated` itself.
- Queries are parsed once before retries. Classic operators — quoted phrases, negation, `OR`,
  `site:`, `inurl:`, `intitle:`, `intext:`, `filetype:`, `after:`/`before:`, and
  `lang:` aliases — are canonicalized for each engine's supported syntax. A space-separated
  directive value is adopted only when it fits the directive (a dotted hostname for `site:`
  and a parseable date for `after:`/`before:`); prose such as `Retry after: 5 seconds` keeps
  both words as search terms. Recognized BCP 47
  `lang:` values map to DuckDuckGo's `kl` locale codes. Boolean structure is preserved rather
  than rewritten: `OR` chains between same-field directives (`intitle:guide OR intitle:manual`)
  stay disjunctions in both the per-engine query strings and the local filter, and unsupported
  Boolean combinations are passed through verbatim. Observable site, URL, title, filetype,
  and publication-date constraints are applied to merged sources. An engine is skipped when
  it cannot enforce a body-text or absolute-date constraint that result metadata cannot
  verify; the result notice names that coverage loss. Negative filters are never relaxed.
  Positive constraints are strict by default; `relaxPositiveConstraints: true` permits a
  positive dimension that would erase every result to be relaxed with a notice.
- A seam caller may pass `recency: day|week|month|year`; this maps to Startpage `with_date`,
  DuckDuckGo `df`, Google `tbs`, and Mojeek `since`. Ecosia ignores recency rather than
  changing topic or ranking mode. The published `dsh-tool-web@0.3.0-rc.4` does not expose a
  model-facing recency parameter; use `after:`/`before:` operators on that release.
- Each admitted engine attempt uses the smaller of `timeoutMs` and its remaining aggregate
  budget. A concurrency slot remains occupied until the raw engine operation settles, even
  when its timeout facade has already returned.
- **Rate-limit resilience is best-effort, layered, and verdict-driven.** Engine outcomes are
  classified — accepted page with results, explicit no-results page, challenge wall, HTTP
  status, invalid response, transport failure, timeout, or cancellation. A challenge wall,
  an HTTP 4xx, or an engine still pending at the hard deadline opens *that engine’s* circuit
  breaker. Retryable transport, HTTP 5xx, oversized, and unrecognized-page failures retry the
  whole fan-out after an exponential backoff (`maxRetries`/`retryDelayMs`, abort-aware sleep);
  hard blocks are never retried. Once retries are exhausted—or every engine is down—the
  provider fast-fails for `failureCooldownMs`; a search that reaches an engine while the
  cooldown is armed (an overlapping call, for example) clears it, so the window measures
  from the last failure, not the first. A verified no-results page is a query-level
  verdict: it returns `[]`, is not retried, and does not trip the breaker.
- Unloading the plugin aborts in-flight searches and drains them before unload completes
  (a disposed provider answers new searches with `WEB_PROVIDER_UNAVAILABLE`).
- A caller abort (`signal.aborted`) aborts the fan-out and throws `WEB_ABORTED`; an aborted
  fetch never escalates to the browser.
- Only if **no engine produced an accepted page** does the provider throw `WEB_PROVIDER_ERROR`
  with each engine’s reason (`id: <reason>; …`). A successful partial fan-out returns its
  sources plus a structured notice naming failed, skipped, or unavailable engines. Empty
  partial results use `no engine returned results (…)`; nonempty partial results use
  `search coverage was degraded (…)`.

The worst case for the default configuration is ≈ `hardDeadlineMs` (30 s) overall — the
deadline is the whole budget for the search including retries and their backoff — well under
the 60-second search budget `dsh-tool-web` books in the shipped harness bundle.

### Browser escalation (bot walls)

All five engines are browser-backed: each engine first tries a plain `fetch` carrying
coherent Chrome navigation headers. A recognized JavaScript, Cloudflare, ALTCHA, unusual-
traffic wall, blocking status, or transport failure escalates through
`ctx.browser.fetchPageHtml` when that optional service is mounted. Startpage and DuckDuckGo
also re-issue their search as a browser GET after a blocked form response. Escalation may seed
a home URL, wait for a results selector, or handle ALTCHA. Browser behavior and hardening are
owned by the mounted browser provider. The circuit breaker opens only when every available
transport is blocked.

Escalation resolves the `browser` service lazily at the first challenged fetch, so mount order
never matters. The plugin validates the live `fetchPageHtml` method and its `html`, `status`,
and `url` response fields before parsing. A missing browser keeps the original challenge or
transport classification; an incompatible response is an `invalidResponse` engine failure.
`timeoutMs` (default 30 s) is the per-engine budget covering fetch and browser steps.

### Browser fallback lane (search-proxy)

When `browserFallback` is enabled (default) and the public lane fails with
`WEB_PROVIDER_ERROR` — including a fast-fail inside the all-failed cooldown — `search-proxy`
runs a second lane that loads the same engine search pages through `ctx.browser` directly
with the plain fetch skipped. The fallback:

- is skipped for caller aborts, accepted no-results pages, missing browser services, or when
  the overall deadline is already exhausted;
- shares the overall `hardDeadlineMs` budget: the public lane is capped by
  `publicDeadlineMs` (default 20 s) so a hung public fan-out leaves room for the fallback, and
  the fallback lane is capped by `browserFallbackTimeoutMs` (default 20 s) and the remaining
  overall budget;
- has its own health state, so a public-lane cooldown does not block the browser lane;
- returns its sources with a notice naming the fallback, or combines both lane errors into one
  `WEB_PROVIDER_ERROR` when both fail.

The browser fallback uses a dedicated scratch browser context (`WEB_SCRAPE_CWD`), so it never
disturbs tabs owned by the model-facing `browser` tool or the user's relay/attach browser.

### Browser fetch for `web_fetch`

The built-in `http` fetch provider uses undici with a product User-Agent, follows only
same-origin redirects up to five hops, and does not execute JavaScript, which causes many
403s, redirect-limit errors, and empty modern pages. The `search-proxy` row also registers
`BrowserFetchProvider` in `ctx.web`'s fetch provider map under id `public`:

- It drives `ctx.browser.fetchPageHtml` in the dedicated scratch browser (stealth launch or
  patchright, never the user's relay/attach browser or the `browser` tool's tabs), so
  cross-origin redirects are followed and pages render like a normal browser.
- Navigation waits for `domcontentloaded` plus a bounded 5 s best-effort `load` wait; scripts,
  styles, and other inert markup are stripped before the rendered HTML is returned to
  `dsh-tool-web`, which converts it to Markdown and enforces its 200 k output cap.
- Results keep the standard `WebFetchResult` shape (`url` is the final URL, `statusCode` the
  navigation status, `body.kind` = `html`) and map Chrome network failures onto the standard
  `WEB_FETCH_*` error codes (`WEB_FETCH_TIMEOUT` for navigation timeouts, `WEB_ABORTED` for
  caller cancellation, `WEB_PROVIDER_ERROR` when the browser row is missing).
- Set `web.fetchProvider: public` (or choose **Browser fetch** on the Web search and fetch
  page) to use it. Leave `fetchProvider: http` for plain JSON/text/intranet fetches or when
  no browser should run.

The browser fetch provider keeps the scratch browser context alive between calls, so cookies
and storage from fetched pages may persist and later fetches are faster after the first
launch. Plain direct fetch remains available as provider `http`.

### Browser service and `browser` tool

The `browser` row provides `ctx.browser`: stealth-launched Chrome, optional patchright,
CDP-attach, and the relay + companion extension for the user's own tabs. The `tool-browser`
row registers the model-facing `browser` tool (`open`, `run`, `state`, `click`, `type`,
`screenshot`, `close`) and the `browser:tools` prompt section. The Settings → Browser page's
**Patchright setup** card also checks the npm registry and offers **Update to vX** when a newer
patchright release exists; upgrading downloads the matching Chromium build and asks for a DSH
restart. See [docs/browser.md](docs/browser.md) for backends, configuration (`browserPath`,
`usePatch`, `patchOptions`, `headless`, `viewport`, `relayUrl`, `relayToken`, `timeoutMs`), and
the Settings → Browser page.

## Configuration

All options are optional; constants fill the defaults. Configure via the plugin row’s
`config:` in your profile patch, or programmatically via `ctx.plugin(...)`.

| Option | Default | Purpose |
| --- | --- | --- |
| `engines` | `startpage, duckduckgo, ecosia, google, mojeek` | engine ids the fan-out races; this order is the tiebreak for consensus ties; unlisted engines stay disabled; an explicit empty array is rejected at activation — omit the key for the default set |
| `timeoutMs` | `30000` | per-engine transport timeout (ms): bounds one engine even if it ignores aggregate cancellation; browser-backed engines may spend it on fetch → browser escalation, so the default is 30 s |
| `softDeadlineMs` | `5000` | soft aggregate deadline — return as soon as all engines settled or this passes with ≥1 success |
| `hardDeadlineMs` | `30000` | hard aggregate deadline — the overall budget across both search lanes, retries, and their backoff; past it the call returns whatever it has, even nothing; must be ≥ `softDeadlineMs` |
| `publicDeadlineMs` | `20000` | upper bound for the public-engine lane before the browser fallback can run; capped by `hardDeadlineMs` |
| `browserFallback` | `true` | enable the browser-only fallback lane when the public lane fails or is cooling down; requires the `browser` row |
| `browserFallbackTimeoutMs` | `20000` | time budget for the browser fallback lane; capped by the remaining `hardDeadlineMs` |
| `maxRetries` | `1` | retries for the all-engines-failed aggregate when at least one engine died from a *retryable* transport failure (HTTP 5xx, a timeout, or a network fetch failure). Each retry re-runs the whole fan-out after a backoff, so a short engine throttle that strips the first attempt still yields results. `0` disables retrying. Hard blocks (HTTP 4xx) are never retried — they open that engine’s circuit breaker — and a pure all-`no results` aggregate is query-level and never retried. |
| `retryDelayMs` | `2000` | base delay before retry #1 (ms); doubles on each subsequent attempt. |
| `failureCooldownMs` | `300000` | fast-fail window (ms) after an all-engines-down failure (retry exhausted, or every engine hard-blocked/tripped): searches in this window return a clear `retry in about Ns` error instead of re-blasting engines that just throttled us (which would deepen the block). `0` disables the window. |
| `engineBackoffMs` | `300000` | base per-engine circuit-breaker window (ms): an engine that hard-blocks (HTTP 4xx), answers with a challenge wall, or is still pending at the hard deadline is skipped for this long instead of being re-blasted on every search. Doubles per consecutive trip up to `maxEngineBackoffMs`; resets after a successful probe. `0` disables the per-engine breaker. |
| `maxEngineBackoffMs` | `3600000` | cap for the doubled per-engine circuit-breaker window (ms). |
| `relaxPositiveConstraints` | `false` | whether a positive constraint (`site:`, `intitle:`, …) that would erase every result is relaxed with a notice instead of returning `[]`. `false` keeps positive filters strict — an over-narrow filter returns an empty result naming the filter — while explicit negative filters (`-site:…`) are never relaxed either way. |
| `maxConcurrentPerEngine` | `1` | cap on simultaneously in-flight operations **per engine across all overlapping searches**. Queued work neither contacts the engine nor consumes its per-engine timeout, queue waits respect caller aborts, and a queue wait that would outlive the aggregate hard deadline is denied without a network request. `0` disables the cap. |
| `snippetMaxChars` | `500` | maximum length (characters, including the trailing `…`) of each returned source snippet; longer snippets are cut without splitting a surrogate pair. `dsh-tool-web` caps `summary` but not `snippet`, so this bounds prompt tokens. `0` disables truncation. |
| `userAgent` | current stable Chrome major (derived from the four-week release cadence) | User-Agent sent to the engines (deliberately not the product UA) |

```yaml
- id: search-proxy
  name: '@hy-sde-org/dsh-web-search-public'
  config:
    engines: [startpage, duckduckgo, google, mojeek]   # drop Ecosia, reorder
    timeoutMs: 30000
    softDeadlineMs: 4000
    hardDeadlineMs: 25000
    publicDeadlineMs: 15000
    browserFallback: true
    browserFallbackTimeoutMs: 15000
    maxRetries: 1
    retryDelayMs: 2000
    failureCooldownMs: 300000
    engineBackoffMs: 300000
    maxEngineBackoffMs: 3600000
    relaxPositiveConstraints: false
    maxConcurrentPerEngine: 1
    snippetMaxChars: 500
```

`PublicEngineId` values are the exported engine ids; any id outside the known set is dropped
at startup, and an `engines: []` config is rejected at activation with a clear message —
omit the key for the default set (a provider with no engines would be unusable).

## Errors

Search failures use the web seam’s `WEB_*` codes:

| Code | Meaning |
| --- | --- |
| `WEB_PROVIDER_ERROR` | every engine failed; message lists `id: reason; …` |
| `WEB_ABORTED` | caller aborted mid-search |
| `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` | configured provider not available |
| `WEB_PROVIDER_CONFIGURED_MISSING` | configured provider id not registered |

A rate-limited all-failed aggregate (transport signature, retries exhausted) surfaces the
same `WEB_PROVIDER_ERROR` with `public search engines are rate limited (…); retry in about Ns`.

## Privacy and security notes

- **No plugin credentials.** The provider does not read API keys or account tokens. Searches
  still use a browser-shaped User-Agent, a fixed Google consent cookie, and any engine-issued
  cookies retained by the mounted browser service's scraper context.
- **Treat queries as public.** Each query is sent to several public search engines. Do not
  search for secrets or PII you would not paste into a public search box.
- **Amplification is bounded but real.** Every search contacts each compatible configured
  engine. Overlapping searches share each engine's `maxConcurrentPerEngine` slot budget
  (default one raw operation per engine); a timed-out operation retains its slot until its
  cleanup settles. Startpage alone uses a homepage GET plus a search POST; browser escalation
  may add navigation, redirects, and subresource requests. See [docs/operations.md](docs/operations.md).
- **Responses are bounded.** Plain-fetch HTML is limited to 2 MiB before parsing; browser
  escalation rejects rendered HTML above 2 Mi characters.
- **Fetch provider is opt-in via `web.fetchProvider`.** This bundle registers a
  browser-backed fetch provider under id `public` but changes no `tool-web` settings and does
  not override `web.fetchProvider`; choose `public` or keep `http`. Browser escalation, the
  search fallback lane, and browser fetch are host-service calls into the bundled `ctx.browser`
  scratch browser; the bundled `browser` tool is independent and can be used on its own for
  browser-only tasks.
- **Redirect policy is per transport.** Plain-fetch legs use `redirect: "error"`. Browser
  escalation and the browser fetch provider navigate like a browser and follow redirects
  (cross-origin included) up to the browser's own limit.
- **Challenges are expected.** Recognized challenge pages produce structured failures.
  Unrecognized HTTP-200 pages are retryable failures rather than false no-results answers.

## Compatibility

| Component | Supported contract |
| --- | --- |
| Node.js | 22.19 or newer |
| DeepSeek Harness | `0.3.0-rc.4`, `0.4.0-alpha.1`, `0.4.1-alpha.1`, or `0.4.1-alpha.2` (`@deepseek-ai/dsh-web` `^0.3.0-rc.4` / `^0.4.0-alpha.1` / `^0.4.1-alpha.1` / `^0.4.1-alpha.2`, `@deepseek-ai/cordis` `~4.2.1` / `~4.2.2-alpha.3` / `~4.3.1-alpha.1` / `~4.3.1-alpha.3`) |
| Seam | `ctx.web` `WebSearchProvider` + `WebFetchProvider` (browser-backed, no API key), `ctx.browser` service, `browser` tool |
| Browser deps | `playwright-core` (bundled), optional `patchright` peer (`>=1.49.0`) |

The `search-proxy` plugin registers provider id `public` with `ctx.web` and exposes the
`search-proxy` service; `@deepseek-ai/dsh-tool-web` owns the model-facing `web_search` tool.
The published `dsh-tool-web@0.3.0-rc.4` forwards query and result count but does not forward
`recency` or render `WebSearchResult.notices`. Programmatic `ctx.web` callers still receive
both fields. Harness builds whose tool supports these fields expose them to the model without
a plugin change. DSH `0.4.1-alpha.2` adds image search (`ctx.web.searchImages` and the
`web_search` `type: "image"` / `image` arguments); provider `public` implements text search
and fetch only, so an image search selected against it fails with
`WEB_IMAGE_SEARCH_UNSUPPORTED` — select a provider with image search (such as
`deepseek-search-api`) for that capability.

## Development

```bash
npm ci
npm run check
npm test
npm run build
npm pack --dry-run
```

`npm run build` emits the Host ESM output (`dist/index.js`, `dist/browser/`, `dist/tool-browser/`)
and the browser bundle (`dist/client.js`) in the DSH lazy-CJS module-loader format; `npm run check`
typechecks both faces. The default suite runs parser, provider, search-proxy fallback, browser
service/relay/stealth/client, and browser-tool tests against fixture HTML and fake browser probes
(no network); real-Chrome integration tests skip when no Chrome executable is available. For
live-network validation of the scrapers against current engine markup, run the opt-in real test —
it exercises Startpage, DuckDuckGo, and Mojeek for organic results and verifies bot-challenged
engines (Ecosia/Google) degrade instead of crashing:

```bash
DSH_WEB_SEARCH_REAL_E2E=1 npm run test:real
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the release checklist and design constraints, and
[docs/operations.md](docs/operations.md) for runtime behavior and troubleshooting.

## License and attribution

This package is licensed MIT — the same license as its upstream
[oh-my-pi](https://github.com/can1357/oh-my-pi). The credential-free engine scrapers, the
parallel `searchPublicWeb` aggregate design, the browser service (stealth, relay bridge,
backends), and the `browser` tool surface are ported from oh-my-pi (MIT License, © Mario
Zechner 2025, © Can Bölük 2025-2026). The ARIA snapshot bundle is derived from Playwright
(Apache-2.0, Microsoft). The upstream copyright holders are recorded in LICENSE next to this
package’s own notice, and the upstream notice text is reproduced in full in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

This plugin is a separate installable package; the harness remains the property of its own
project.
