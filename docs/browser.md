# Browser service and tool (bundled in `@hy-sde-org/dsh-web-search-public`)

> Moved from the retired `dsh-browser` repository. In the merged package the host service lives in `src/browser/` (row id `browser`, subpath `/browser`) and the model-facing tool lives in `src/tool-browser/` (row id `tool-browser`, subpath `/tool-browser`).

The host `ctx.browser` service for the agentic browser tool (ported from omp / oh-my-pi): it owns real browser connections over Chrome DevTools Protocol through [playwright-core CDP](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp), with four backends — **launch** (stealth-patched browser binary), **patch** (a patchright-driven Chromium — a Playwright fork closing Playwright's own automation leaks — via the optional `patchright` peer), **attach** (existing CDP endpoint via `cdp_url`), and **relay** (the user's own Chrome tabs through an in-process relay server + companion MV3 extension). This package's `cordis.patch.yml` bundle mounts the `browser` service row and the `tool-browser` row independently of the `search-proxy` search row, so installing `@hy-sde-org/dsh-web-search-public` also registers the model-facing tool for browser-only tasks. It installs on official DeepSeek Harness releases (`0.3.0-rc.4` and `0.4.0-alpha.1`).

## What it does

Registers one host service on the composition (`ctx.browser`). The surface:

- **Backends** — `resolveKind` maps a tool request to `launch` / `patch` / `attach` / `relay`, mirroring omp's kind resolution (`app.path` → spawn, `app.patch` / `usePatch` → patchright, `app.cdp_url` → attach, `app.relay` / `DSH_BROWSER_RELAY` → relay); `ensureRelay` starts the in-process relay server (default `http://127.0.0.1:9224`, ephemeral port fallback).
- **Tabs** — `open` navigates a named tab (one tab per name, one browser connection per cwd+kind); `run` evaluates JS in a tab; `observe` returns title/url/size + an ARIA snapshot with `[ref=eN]` ids; `click`/`type` address elements by ARIA ref or CSS selector; `screenshot` writes a PNG; `close` closes tabs and, with `kill`, spawned browsers.
- **Stealth** — the 14 omp-puppeteer init scripts are vendored in `src/browser/stealth-scripts.ts` (generated) and only the patches a live probe shows are needed are injected on a launched page, behind a `Function.prototype.toString` mask installed only when a native was replaced; the machine-tell launch flags are suppressed, a launch-time user agent covers shared/service workers, a coherent user-agent + client-hints override is applied per page on a persistent CDP session, and the launched context pins `en-US` so `Intl`, `navigator.language`, and cross-site frames agree with the claimed language.
- **Management UI** — the package declares a volatile `Config` schema and ships a web client bundle (`src/client/`, exported as `./client`) that registers a `settings.section` page backed by `ctx.configForms.get('browser')`. Edits are written through the Host config form and applied to the running service on `loader/volatile-update`.

The ARIA snapshot is produced by the bundled Playwright ARIA-snapshot sources (Apache-2.0, Microsoft) vendored as `src/browser/aria-bundle.ts` — the same generated bundle omp uses — so every snapshot carries actionable `[ref=eN]` ids that stay valid until the next snapshot. Observation reads (`open`/`observe`/`click`/`type`) survive one mid-read navigation: when the read's document is replaced mid-call, the read reruns once on the settled new document (user code in `run` never reruns).

## Backends

| kind | resolution | browser |
| --- | --- | --- |
| `launch` | `app.path` (or `browserPath` config) | `chromium.launch({ executablePath, headless, args: stealthLaunchArgs(...), ignoreDefaultArgs })` |
| `patch` | `app.patch` / `usePatch` config | `patchright chromium.launch(...)` — a patchright-driven Chromium (Playwright fork closing Playwright's own automation leaks) |
| `attach` | `app.cdp_url` | `chromium.connectOverCDP(cdpUrl)` — any real Chrome family endpoint |
| `relay` | `app.relay` / `DSH_BROWSER_RELAY=1` | `chromium.connectOverCDP(relay)` — the relay impersonates Chrome's CDP discovery |

The `patch` backend is powered by the **optional** `patchright` peer: the Web settings page (Settings → Browser → **Patchright setup**) checks whether the package and its Chromium build are already present, installs only the missing pieces through the profile's package manager, and checks the npm registry for a newer patchright release. When a newer version is available, the card offers **Update to vX**: the Host runs `pnpm add patchright@<version>`, runs the new CLI's `patchright install chromium` (idempotent when the matching build is already cached), and reports that DSH must restart to load the updated module. The equivalent manual steps are `dsh plugin --profile web add patchright` and `pnpm exec patchright install chromium` (cached under `~/Library/Caches/ms-playwright/`). Configure a system `channel` to skip the Chromium download. The plugin uses only patchright's stable `chromium.launch`, `chromium.executablePath`, and optional `browser.process()` surface, so ordinary patchright upgrades do not require plugin code changes; a future patchright API change would. Patchright is a drop-in Playwright replacement that closes Playwright's own automation leaks at the CDP client layer (Runtime.enable, console/stack-trace leaks, automation default args). Patchright does not randomize fingerprints, so the browser service UA/client-hints override and JS init scripts **are applied** on this backend — the same hardening as `launch`, on a leak-patched driver. Useful extra flags via `patchOptions`: `proxy` (URL) and `channel` (e.g. `chrome` to drive installed Google Chrome). Nothing is guaranteed per site — anti-detection raises the bar, it does not make a site accessible.

The relay (`src/browser/relay/server.ts`, `bridge.ts`, a port of omp's) binds loopback, serves `GET /json/version` (503 until the extension connects; both the 200 and the 503 body carry the `dshRelayProtocol` build marker, so a stale relay of another build is diagnosable before blaming the extension — a mismatch never fails a connection), `GET /json`, `WS /cdp` (downstream CDP clients), `WS /ext` (the extension, token-gated when configured), and `GET /ext-assets/*` so the extension can be sideloaded from `chrome://extensions` → Load unpacked. The extension groups only tabs in normal windows, so popups (sign-in, checkout) never leave a saved relay group behind. The relay path waits (bounded budget, silent expiry) for `/json/version` to answer 200 before `connectOverCDP`, so the first connect does not race a cold extension service-worker dial. The bridge multiplexes every downstream CDP connection over the extension's one `chrome.debugger` attachment per tab with minted session ids. Chrome-discarded tabs (memory saver) are never announced or attached — a discard retires held sessions and retracts the target, a revival (activation refetch) reannounces and re-attaches, and an attach waits out a tracked in-flight detach instead of being silently undone by it — the same design as `omp browser-relay` (MIT).

## Configuration

All fields are live-editable from **Settings → Browser** after the plugin is installed (the Host config form targets the `browser` row):

- `browserPath` — default executable for `launch` (optional; Playwright resolves one).
- `usePatch` — prefer the patchright backend when no path/cdp_url/relay is requested (optional; needs the `patchright` peer).
- `patchOptions` — patchright launch flags: `proxy` (URL), `channel` (e.g. `chrome`).
- `headless` — default headless (true).
- `viewport` — launch viewport (default 1365×768 @ 1.25).
- `relayUrl` / `relayToken` — relay endpoint and optional extension token.
- `timeoutMs` — default navigation timeout (30000).

The service is host-plane, holds no durable state, and is disposed with its owning context (closes its browsers and stops the relay). Spawned browsers (launch, and patch when the peer exposes its pid) are recorded in the orphan registry (`src/browser/orphan-registry.ts`) and reaped by a later host if this process dies; a record is dropped only once its close is confirmed — a failed close keeps the pid reapable.

## Browser tool (`tool-browser` row)

`@hy-sde-org/dsh-web-search-public/tool-browser` registers the model-facing `browser` tool
and the `browser:tools` prompt section against `ctx.browser`. Actions: `open`, `run`, `state`,
`click`, `type`, `screenshot`, `close` (`all`/`kill`). Tool config:

- `cwd` — default working directory (session header first; default process cwd).
- `maxAriaChars` — ARIA snapshot cap returned to the model (default 20000).
- `screenshotDir` — screenshot output directory (default `<cwd>/.dsh-browser`).
- `waitUntil` — default wait condition (`load`).
- `timeoutSeconds` — default per-call timeout (30).

The browser service is shared host-plane; the tool namespaces its tab key per session id, so
concurrent sessions never steer each other's tabs. This row is independent of `search-proxy`:
browser-only tasks keep using `ctx.browser` and the `browser` tool even when search is
disabled or failing.

### Browser-first precedence over CUA

While the `browser` tool is visible to the executing Agent, `tool-browser` ranks web pages
above desktop computer-use automation:

- The `browser:tools` prompt section tells the model to use `browser` instead of `cua` /
  `cua_run_code` for web pages and browser windows, with `app: { relay: true }` for the user's
  own Chrome tabs, and to keep `cua` for Safari/Firefox, native dialogs, browser chrome or
  extension UI, and webviews inside non-browser apps.
- A `tools/pre-execute` listener denies `cua` `getApp` requests whose model-supplied selector
  names a Chromium-family browser (Chrome, Chromium, Edge, Brave, Arc, Opera, Vivaldi — by
  application name, bundle id, or executable/bundle path) with structured error code
  `BROWSER_TOOL_REQUIRED` before any consent prompt or launch.
- A `tools/post-execute` listener blocks a successful `cua` `getApp` result whose resolved
  bundle id or application name is a Chromium-family browser, withholding the application
  handle with the same `BROWSER_TOOL_REQUIRED` error. This catches selectors the pre-check
  cannot classify, such as a numeric process id; for those the CUA consent prompt and possible
  launch have already happened when the result is blocked.

Both listeners also see nested `cua.getApp` calls made inside `cua_run_code` programs, because
those calls dispatch to `cua` through the tool pipeline. An Agent without the `browser` tool
(for example after `tools.restrict` hides it) keeps full CUA access.

## Browser fetch for `web_fetch`

The root `search-proxy` row registers `BrowserFetchProvider` under `ctx.web` fetch provider id
`public` (title **Browser fetch**). With `web.fetchProvider: public`, `web_fetch` calls
`ctx.browser.fetchPageHtml` in the dedicated `WEB_SCRAPE_CWD` scratch browser with
`waitUntil: 'domcontentloaded'`, a bounded 5 s best-effort `load` wait, and `clean: true`,
which strips inert markup (scripts, styles, frames, plugins, SVG/canvas, stylesheet links)
before returning HTML. The scratch browser follows cross-origin redirects and uses the
configured `launch`/`patch` backend (`usePatch`, `browserPath`, `patchOptions`), never the
user's relay tabs or the `browser` tool's tabs. If the `browser` row is disabled or blocked
from starting, `web_fetch` fails with `WEB_PROVIDER_ERROR` advising to enable the browser row
or switch back to the direct `http` provider.
