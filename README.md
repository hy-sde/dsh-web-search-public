> [!NOTE]
> 📦 This plugin is developed in the standalone [**hy-sde/dsh-web-search-public**](https://github.com/hy-sde/dsh-web-search-public) repository — file issues & pull requests there.
> npm: [`@hy-sde-org/dsh-web-search-public`](https://www.npmjs.com/package/@hy-sde-org/dsh-web-search-public)

![dsh-web-search-public overview](docs/web-search-public-intro.png)

# dsh-web-search-public — credential-free web search for DeepSeek Harness

A zero-API-key web search provider for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).
With a single `web_search` call it **fans the query out to all five public engines in
parallel — Startpage, DuckDuckGo, Ecosia, Google, Mojeek** — and consolidates the answers by
cross-engine consensus, so a single engine's bot challenge, timeout, or empty page is
absorbed by the others rather than failing the search — though coverage can shrink, and an
empty result names which engines contributed and which were blocked. No API keys, no
accounts, no fetch provider, no setup.

| Identity | Value |
| --- | --- |
| Package | `@hy-sde-org/dsh-web-search-public` |
| Plugin id | `web-search-public` |
| Provider id | `public` |
| Provider title | `Public web search` |
| Engines (fanned out) | `startpage`, `duckduckgo`, `ecosia`, `google`, `mojeek` |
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
- DeepSeek Harness `0.3.0-rc.4` or `0.4.0-alpha.1` including the standard `dsh` CLI;
- no API keys.

Install the Harness CLI and pnpm before continuing:

```bash
npm install --global @deepseek-ai/dsh@0.4.0-alpha.1 pnpm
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
git clone git@github.com:hy-sde/dsh-plugins.git
cd dsh-plugins/dsh-web-search-public
pnpm install
PACKAGE_TARBALL="$(pnpm pack | tail -n 1)"
dsh plugin --profile web add "$PWD/$PACKAGE_TARBALL"
cd ../..
```

`pnpm pack` runs the normal `prepack` build and produces a tarball containing `dist/`.

### Pin the search provider

Installing and enabling the bundle only **registers** the provider under id `public`; it does not
change `web.searchProvider`. The web seam selects by `web.searchProvider`:

- With `searchProvider` unset, **Automatic** selection prefers the built-in DeepSeek providers:
  `deepseek-official` (DeepSeek server-side search) on `deepseek-official` and `deepseek-account`
  routes, and `deepseek-search-api` (DeepSeek Search API) on every other route.
- This plugin is auto-selected only when it is the sole usable search provider. When several
  providers are usable and none is preferred, the seam raises `WEB_PROVIDER_AMBIGUOUS` instead of
  falling back.

Pin the installed provider after installing:

1. Open **Plugins** → **Built-in plugin settings** → **Web search and fetch**.
2. Under **Web search provider**, choose **Public web search** (provider id `public`) instead of
   **Automatic**.
3. Save. The selection is a volatile `web` setting and applies to the next search without a
   restart; reload the page and reopen the card to confirm the menu still shows **Public web
   search**.

Alternatively, pin it in the profile patch. A patch replaces the target row's whole `config`, so
keep the fetch provider the base bundle sets:

```yaml
- id: web
  config:
    searchProvider: public
    fetchProvider: http
```

Use either the settings page or the profile patch; the settings page keeps the rest of the `web`
row intact.

### Verify the install and selection

1. **Composed configuration.** Check the profile's composed rows (use `DSH_HOME` when the profile
   lives outside `~/.dsh`):

   ```bash
   DSH_HOME="$HOME/.dsh-stock" pnpm dsh --profile web --dump-config
   ```

   The tree must contain the inserted row:

   ```yaml
   - id: web-search-public-npm
     name: '@hy-sde-org/dsh-web-search-public'
   ```

   On harnesses that ship a bundled `web-search-public` row, that row is disabled. DSH
   `0.3.0-rc.4` ships `web-search-deepseek` and `web-deepseek-api` instead, so the plugin's no-op
   disable entry can log `patch: entry "web-search-public" not found`; that warning is harmless.

2. **Provider selection.** Open **Plugins** → **Built-in plugin settings** → **Web search and
   fetch**. The **Web search provider** menu must show **Public web search** with the description
   "No API key or account is needed; results are consensus-merged from public search engines, and
   coverage can drop when an engine rate-limits or challenges requests.", not **Automatic** or a
   DeepSeek provider.

3. **Serving a search.** Start a new session and ask the agent to run `web_search`. With
   `searchProvider` pinned to `public`, the seam cannot fall back to a built-in provider: if the
   bundle is disabled or fails to load, the search fails with
   `WEB_PROVIDER_CONFIGURED_MISSING` (`configured web provider "public" is not registered`). A
   successful search contacts the public engines and never the DeepSeek API endpoint, and returns
   merged sources (plus optional coverage notices) with no synthesized answer `content`.

### Manage settings from the Web UI

The package ships a browser half (`src/client/index.ts`, built to `dist/client.js` and served
through `dsh.client`). It registers **Public web search** in **Settings** and adds a **Configure**
control on the plugin's row on the **Plugins** page. Both open the same live settings page:

- **Search engines**: toggle Startpage, DuckDuckGo, Ecosia, Google, and Mojeek (at least one).
- **Aggregate deadlines**: per-engine timeout, soft deadline, hard deadline.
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
> bundle, the patch disables that row and mounts this package under a distinct row id
> (`web-search-public-npm`), so the provider id `public` is registered exactly once.

## What the bundle does

The package declares a DSH bundle (`dsh.bundle.patch` → `cordis.patch.yml`), so `dsh plugin`
installs it and applies its patch layer to the profile:

1. disables the bundled `web-search-public` row when the harness ships one (a no-op patch on
   harnesses without it),
2. inserts this package as the `web-search-public-npm` plugin row, and
3. declares the browser half (`dsh.client` + `./client` export), which registers the management
   page while the row is enabled.

The patch does not rewrite the `web` row. Existing `searchProvider` and `fetchProvider`
choices remain intact; the bundle registers provider id `public` with title **Public web
search** and the picker description shown in [Verify the install and selection](#verify-the-install-and-selection).
Leaving `web.searchProvider` unset does not select this plugin while built-in DeepSeek providers
are usable: Automatic prefers `deepseek-official` on DeepSeek model routes and
`deepseek-search-api` on other routes, or raises `WEB_PROVIDER_AMBIGUOUS` when several providers
are usable. Pin the provider as described in [Pin the search provider](#pin-the-search-provider).

The keyed DeepSeek route (`web-search-deepseek`, provider id `deepseek-official`) is not
disabled. Deployments that prefer it keep `web.searchProvider: deepseek-official` (or leave
Automatic on a DeepSeek model route) and provide the `DEEPSEEK_API_KEY` credential. This bundle
mounts no fetch provider and changes no `tool-web` settings; whether the model can fetch
arbitrary URLs is decided by the profile's fetch provider and `tool-web` row.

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

## Configuration

All options are optional; constants fill the defaults. Configure via the plugin row’s
`config:` in your profile patch, or programmatically via `ctx.plugin(...)`.

| Option | Default | Purpose |
| --- | --- | --- |
| `engines` | `startpage, duckduckgo, ecosia, google, mojeek` | engine ids the fan-out races; this order is the tiebreak for consensus ties; unlisted engines stay disabled; an explicit empty array is rejected at activation — omit the key for the default set |
| `timeoutMs` | `30000` | per-engine transport timeout (ms): bounds one engine even if it ignores aggregate cancellation; browser-backed engines may spend it on fetch → browser escalation, so the default is 30 s |
| `softDeadlineMs` | `5000` | soft aggregate deadline — return as soon as all engines settled or this passes with ≥1 success |
| `hardDeadlineMs` | `30000` | hard aggregate deadline — the overall budget across retries and their backoff; past it the call returns whatever it has, even nothing; must be ≥ `softDeadlineMs` |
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
- id: web-search-public-npm
  name: '@hy-sde-org/dsh-web-search-public'
  config:
    engines: [startpage, duckduckgo, google, mojeek]   # drop Ecosia, reorder
    timeoutMs: 30000
    softDeadlineMs: 4000
    hardDeadlineMs: 25000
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

A rate-limited all-failed aggregate (transport signature, retries exhausted) surfaces the
same `WEB_PROVIDER_ERROR` with `public search engines are rate limited (…); retry in about Ns`.
| `WEB_ABORTED` | caller aborted mid-search |
| `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` | configured provider not available |
| `WEB_PROVIDER_CONFIGURED_MISSING` | configured provider id not registered |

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
- **No fetch provider of our own.** This bundle mounts no fetch provider and changes no
  `tool-web` settings. Browser escalation is a host-service call inside `web_search`; it does
  not require the model-facing `browser` tool to be mounted.
- **Redirect policy is per transport.** Plain-fetch legs use `redirect: "error"`. Browser
  escalation navigates like a browser and may follow redirects.
- **Challenges are expected.** Recognized challenge pages produce structured failures.
  Unrecognized HTTP-200 pages are retryable failures rather than false no-results answers.

## Compatibility

| Component | Supported contract |
| --- | --- |
| Node.js | 22.19 or newer |
| DeepSeek Harness | `0.3.0-rc.4` or `0.4.0-alpha.1` (`@deepseek-ai/dsh-web` `^0.3.0-rc.4` / `^0.4.0-alpha.1`, `@deepseek-ai/cordis` `~4.2.1` / `~4.2.2-alpha.3`) |
| Seam | `ctx.web` `WebSearchProvider` (no API key, no fetch provider) |

The provider implements only `WebSearchProvider`; `@deepseek-ai/dsh-tool-web` owns the
model-facing tool. The published `dsh-tool-web@0.3.0-rc.4` forwards query and result count but
does not forward `recency` or render `WebSearchResult.notices`. Programmatic `ctx.web` callers
still receive both fields. Harness builds whose tool supports these fields expose them to the
model without a plugin change.

## Development

```bash
npm ci
npm run check
npm test
npm run build
npm pack --dry-run
```

`npm run build` emits the Host ESM output (`dist/index.js`) and the browser bundle
(`dist/client.js`) in the DSH lazy-CJS module-loader format; `npm run check` typechecks both
faces. The default suite runs parser and provider contract tests against fixture HTML (no network),
including the fan-out, consensus merge, deadline behavior, and live config swap. For live-network validation of
the scrapers against current engine markup, run the opt-in real test — it exercises
Startpage, DuckDuckGo, and Mojeek for organic results and verifies bot-challenged engines
(Ecosia/Google) degrade instead of crashing:

```bash
DSH_WEB_SEARCH_REAL_E2E=1 npm run test:real
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the release checklist and design constraints, and
[docs/operations.md](docs/operations.md) for runtime behavior and troubleshooting.

## License and attribution

This package is licensed MIT — the same license as its upstream
[oh-my-pi](https://github.com/can1357/oh-my-pi). The credential-free engine scrapers and the
parallel `searchPublicWeb` aggregate design are ported from oh-my-pi (MIT License, © Mario
Zechner 2025, © Can Bölük 2025-2026); the upstream copyright holders are recorded in LICENSE
next to this package’s own notice, and the upstream notice text is reproduced in full in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

This plugin is a separate installable package; the harness remains the property of its own
project.
