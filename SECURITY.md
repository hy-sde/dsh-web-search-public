# Security policy

## Reporting a vulnerability

Please use GitHub’s private security-advisory flow for this repository. Do not open a public
issue containing credentials, unpublished exploit details, or customer data.

- **Email**: hui.sde.us@gmail.com (private contact, preferred if the advisory flow is unavailable)

Include the affected version, a minimal reproduction, impact, and any suggested mitigation.
Rotate any credential that may have been exposed during testing.

## Deployment assumptions

- The plugin never reads API keys or account tokens. Queries are sent verbatim to all
  configured public search engines; treat them as public text.
- Requests carry a browser-shaped User-Agent. Google requests include a fixed consent cookie,
  and browser escalation may send engine-issued cookies or storage retained by the mounted
  browser service's scraper context.
- The bundle changes no `tool-web` setting. It registers a browser-backed fetch provider
  under fetch provider id `public`; `web.fetchProvider` decides whether `web_fetch` uses it.
- The plugin self-update route is an owner-only exact Fetch route on Connection
  (`/api/dsh-web-search-public/update`). It only checks/installs this package's own name, validates
  the target as semver, prefers DSH's `pluginManager` (which enforces compatibility and rollback),
  and refuses to overwrite local `file:` / `link:` / Git dependency pins. The fallback package
  manager path runs the profile's configured package manager with a fixed argument list.
- The bundled browser service (`ctx.browser` / `browser` tool) launches Chrome-family
  browsers, can attach to a user-supplied CDP endpoint, and serves the relay/companion
  extension on loopback (token-gated when `relayToken` is configured). The optional
  `patchright` peer is loaded from the profile at runtime and is not vendored. The owner-only
  patchright setup route checks the npm registry for the latest version and accepts only a
  semver newer than the installed patchright before running the profile package manager.
- The browser fetch provider opens requested URLs in the scratch browser, so page cookies and
  storage may persist between fetches until the browser service stops. It accepts only
  http(s) URLs without embedded credentials, caps returned HTML at 2 Mi characters, and never
  uses the user's relay/attach browser or the `browser` tool's tabs.
- The relay binds `127.0.0.1` only; `/cdp` rejects requests carrying an `Origin` header and
  `/ext` accepts only `chrome-extension://<32-char-id>` origins. Anyone who can reach the
  loopback relay port can drive the attached browser, so configure `relayToken` on shared
  hosts. The companion extension requires `debugger` permission and `<all_urls>` host access;
  review the assets under `src/browser/assets/` before sideloading.
- The stealth layer raises the cost of basic fingerprint checks; it does not guarantee
  bypassing bot protection or site terms. Use the browser only on sites you are authorized to
  access. Screenshots and JavaScript evaluation through the `browser` tool can expose page
  content and run with the page's privileges; scope profiles and sessions accordingly.
  Parsed ARIA snapshots and page titles are untrusted text and are never executed.
- Search browser escalation and the fallback lane use a dedicated scratch browser context
  (`WEB_SCRAPE_CWD`), never the model-facing browser tool's tabs or the user's relay tabs.
  Browser-only tasks use the independent `browser` and `tool-browser` rows.
- Plain-fetch response bodies are capped at 2 MiB before parsing. Browser escalation rejects
  rendered HTML above 2 Mi characters.
- Plain-fetch legs reject redirects before following their targets. Browser escalation is a
  normal browser navigation and may follow redirects or load subresources.
- Parsed snippets and titles are untrusted public text rendered as citations, never executed.

See [docs/operations.md](docs/operations.md) for runtime expectations and troubleshooting.

