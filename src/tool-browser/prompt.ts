/**
 * Static system-prompt section for the browser tool: a compact contract card
 * so the model uses the four backends correctly and leads with ARIA refs
 * instead of expensive screenshots.
 * @module @hy-sde-org/dsh-web-search-public/tool-browser/prompt
 */

import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'

/** Plugin configuration contributed by the prompt section. */
export interface BrowserPromptConfig {
  /** Disable the prompt section entirely (default false). */
  enabled?: boolean
}

const SECTION_NAME = 'browser:tools'
const SECTION_ORDER = 128

const TEXT = [
  'Browser (port of omp\'s browser tool): `browser` action=open navigates a real browser (stealth-patched launch by default; `app.patch` drives Chromium through patchright, a Playwright fork with automation-leak patches, needs the optional patchright peer; `app.cdp_url` attaches to an existing CDP endpoint; `app.relay` drives the user\'s own Chrome tabs via the local dsh relay + companion extension). action=run evaluates JS in the tab; action=state re-observes without navigating; action=close/{all,kill} closes tabs and kills spawned browsers.',
  'Backend choice, when to use which: the service default applies unless you override `app`. Use the default `app.path` (JS-level stealth) for ordinary browsing; use `app.patch: true` when a site serves bot challenges (Cloudflare 5s shield, Turnstile, DataDome, fingerprint walls) or the default launch gets blocked — retry once with `app.patch` before giving up. Use `app.cdp_url` to attach to an already-running authenticated browser (existing logins), and `app.relay` to drive the user\'s own Chrome tabs via the relay + extension.',
  'Observations return a Playwright ARIA snapshot: `[ref=eN]` ids address elements and stay valid until the next snapshot; prefer click-by-CSS-selector or a fresh snapshot after DOM changes. Set `screenshot: yes` only when pixels matter — snapshots are cheap, screenshots are not.',
  'Search fallback policy: when `web_search` fails or is blocked (bot challenge, rate limit, or provider error), use `browser` to search or open the target site directly instead of substituting `web_fetch` for discovery; use `web_fetch` only after you already have a specific URL. Installed web-search providers may also escalate challenged engines through this host browser service automatically.',
  'Browser-first precedence: for any web page or browser content, use this `browser` tool instead of `cua`/`cua_run_code` desktop automation. Chromium-family browsers (Chrome, Chromium, Edge, Brave, Arc, Opera, Vivaldi) are refused to `cua` while `browser` is available; pass `app: { relay: true }` to drive the user\'s own Chrome tabs. Use `cua` on a browser window only when the `browser` tool cannot reach the UI: Safari or Firefox windows, native dialogs, browser chrome or extension UI, or webviews inside non-browser apps.',
].join('\n')

/**
 * Build the browser-tools prompt section.
 * @param config - section configuration.
 * @returns the {@link PromptSection} to register.
 */
export function buildBrowserPromptSection(config: BrowserPromptConfig = {}): PromptSection {
  return {
    name: SECTION_NAME,
    order: SECTION_ORDER,
    text: config.enabled === false ? '' : TEXT,
  }
}
