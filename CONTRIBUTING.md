# Contributing

## Prerequisites

- Node.js 22.19 or newer
- npm

Install exactly from the lockfile:

```bash
npm ci
```

## Validation

Every behavioral change needs a direct regression test covering normal, edge, and failure
behavior. Run the same checks as CI:

```bash
npm run check
npm test
npm run build
npm run lint:package
npm pack --dry-run
npm audit --omit=dev
```

Parser tests must use fixture HTML, never the live web — a challenged or redesigned engine
page must not make the suite red. Live scraping is covered by the opt-in real test only:

```bash
DSH_WEB_SEARCH_REAL_E2E=1 npm run test:real
```

The real test needs outbound network access, tolerates engine bot challenges (including the
403 response Ecosia returns for headless clients), and treats a changed organic-result set as
expected — record the observed engine behavior (per-engine result counts, challenge states)
in the commit message when you validate a parser change against live sites.

## Public release

The package is published as a prebuilt public npm artifact. Do not publish TypeScript sources
or ask users to approve a Git dependency’s build script.

Run the non-publishing release gate from a clean worktree:

```bash
npm run release:check
```

The release owner must be a member of the npm `deepseek-ai` organization, enable 2FA, and log
in locally. Never send an npm password, OTP, or token through chat or commit it to the
repository. To run the same gate and publish the exact `package.json` version:

```bash
npm login
npm run release:publish
```

The script refuses a dirty worktree, an unexpected package name, a missing npm login, and a
version that already exists. It runs the complete validation suite, shows the tarball
contents, prompts for confirmation, and publishes with `--access public` to the public npm
registry.

After publication, verify the registry artifact rather than the local checkout:

```bash
npm view @hy-sde-org/dsh-web-search-public version
dsh plugin --profile web add @hy-sde-org/dsh-web-search-public
dsh web --dump-config
```

## Design constraints

- Keep the provider credential-free. Never add an API-key path, even as a fallback.
- Keep the fan-out concurrent and consensus-ranked. Only an explicit no-results page is an
  accepted empty result; unknown HTTP-200 HTML is a retryable invalid response. The whole
  search—retries and backoff included—is bounded by the absolute hard deadline.
- Keep every engine secret-free and header-lean. Browser escalation may use only state owned
  by the mounted browser service.
- Keep parsers tolerant of optional markup but strict about page identity: organic results,
  explicit no-results evidence, recognized challenges, and invalid responses remain distinct.
- Classify expected failures structurally. Challenge walls and HTTP 4xx responses trip the
  affected engine; HTTP 5xx, transport, timeout, oversized, and invalid-response failures are
  retryable.
- Bound plain-fetch and rendered browser HTML before synchronous parsing.
- Keep tests fixture-based; the live suite is opt-in (`DSH_WEB_SEARCH_REAL_E2E=1`) and must
  reject unexpected exception classes.
- Preserve the web service contract: providers return all locally parsed sources and the
  consumer enforces `maxResults` and sets `truncated`.
- Preserve `redirect: "error"` on plain-fetch legs. Browser escalation follows redirects.
- Preserve the oh-my-pi attribution and its MIT notice ([THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)) whenever engine, provider, browser, or tool code is changed or extended.
- Keep the browser rows independent of search: `browser` (`ctx.browser`) and `tool-browser`
  (`browser` tool + prompt) must mount and work without `search-proxy`, and disabling the
  `search-proxy` row must leave browser-only tasks functional.
- Search browser escalation, the `search-proxy` fallback lane, and the browser `web_fetch`
  provider use only `ctx.browser.fetchPageHtml` and its dedicated scratch context
  (`WEB_SCRAPE_CWD`); never drive or disturb the model-facing browser tool's tabs, the user's
  relay tabs, or an attached CDP browser. Browser fetch cleans inert markup in the page and
  caps rendered HTML before returning it to `ctx.web`.
- Keep browser tests fixture/probe-based; real-Chrome integration tests must skip cleanly when
  no Chrome executable is available.
- Keep `patchright` optional: the `app.patch` backend loads it lazily and it must not become a
  hard runtime dependency. Keep the relay loopback-only, `/cdp` Origin-rejecting, `/ext`
  extension-origin gated, and optional token gating supported. Patchright upgrades must run the
  new CLI's `patchright install chromium` (unless a channel is configured) and report that a
  restart is required, because the running process caches the old module.
- Keep browser tabs session-scoped and ARIA observations cheap; observation reads rerun once
  when a mid-read navigation destroys the execution context.
- Keep the self-update route owner-only and scoped to this package: validate the requested
  version as semver, never accept an arbitrary package name or shell fragment, prefer DSH's
  `pluginManager.listVersions` / `updateBundle` when present, and refuse to overwrite local
  `file:` / `link:` / Git dependency pins.

Changes to these constraints require updating this file and [docs/operations.md](docs/operations.md).
