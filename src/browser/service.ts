/**
 * The `ctx.browser` service: an agent-facing browser over Playwright Core CDP.
 *
 * Four backends:
 * - **launch** — spawn a (stealth-patched) browser executable,
 * - **patch** — spawn a patchright-driven Chromium (a Playwright fork that
 *   closes Playwright's own automation leaks at the CDP client layer) via
 *   the optional `patchright` peer,
 * - **attach** — connect to an existing CDP endpoint (`cdp_url`), and
 * - **relay** — connect to the local relay server whose companion Chrome
 *   extension drives the user's own tabs.
 *
 * Tabs are addressed by name (default `main`) per service instance; one
 * browser connection is shared across tabs. The service owns no durable state
 * and is conversation/session-scoped by the plugin row that mounts it.
 *
 * Port of oh-my-pi's browser — stealth plus relay/CDP-attach (see LICENSE).
 * Model-facing surface lives in the tool-browser row.
 * @module @hy-sde-org/dsh-web-search-public/browser/service
 */

import { rm } from 'node:fs/promises'
import { Service, type Context } from '@deepseek-ai/cordis'
import { chromium, type Browser as PlaywrightBrowser, type BrowserContext, type BrowserServer as PlaywrightServer, type Page as PlaywrightPage } from 'playwright-core'
import { forgetOwnedBrowser, isPidAlive, reapOrphanBrowsers, recordOwnedBrowser } from './orphan-registry.ts'
import { captureAriaSnapshot, resolveAriaRefElement } from './aria.ts'
import { openSeededProfileDir } from './profile-seed.ts'
import {
  DEFAULT_VIEWPORT,
  browserUserAgentArg,
  launchContextOptions,
  preparePage,
  resolveUserAgentOverride,
  stealthIgnoreDefaultArgs,
  stealthLaunchArgs,
  type UserAgentOverride,
} from './stealth.ts'
import { startRelayServer, type RelayServer } from './relay/server.ts'
import { DEFAULT_RELAY_URL, resolveRelayKind } from './relay/kind.ts'
import { waitForRelayReady } from './relay/probe.ts'
import { launchPatchrightBrowser, patchrightBrowserPid } from './patchright.ts'
import type { BrowserConfig, BrowserKind, PageObservation, ScreenshotResult } from './types.ts'

export type { BrowserConfig, BrowserKind, BrowserKindTag, PageObservation, ObservationEntry, ScreenshotResult } from './types.ts'

/** Scratch cwd key for the scrape browser: one per kind, never touched by tool tabs. */
export const WEB_SCRAPE_CWD = '__dsh_web_search__'

/** Navigation wait condition accepted by the tool (Playwright dialect). */
export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit'

/** Map omp/puppeteer-style wait conditions onto Playwright's dialect. */
export function normalizeWaitUntil(value: string | undefined): WaitUntil | undefined {
  if (value === 'networkidle0' || value === 'networkidle2') return 'networkidle'
  if (value === 'load' || value === 'domcontentloaded' || value === 'networkidle' || value === 'commit') {
    return value
  }
  return undefined
}

/** How a tab is addressed in `close`. */
export type CloseMode = 'single' | 'all' | 'kill'

interface BrowserEntry {
  kind: BrowserKind
  browser: PlaywrightBrowser
  /** The launch handle, present for launch-kind entries: owns the OS process (`.process().pid`) and a definitive kill. */
  server?: PlaywrightServer
  headless: boolean
  cwd: string
  /** OS pid of a browser this host spawned (launch/patch) and recorded in the orphan registry; attach/relay browsers belong to other owners. */
  pid?: number
  /** Ephemeral profile directory seeded for a launch-kind browser; removed on close. */
  profileDir?: string
  /** Coherent UA/client-hints override for a spawned browser (launch/patch). */
  override?: UserAgentOverride
  /** Shared browser context for a spawned browser (launch/patch); pages in it share cookies and the context UA. */
  context?: BrowserContext
}

interface TabEntry {
  page: PlaywrightPage
  browserKey: string
  name: string
}

const DEFAULT_TIMEOUT_MS = 30_000

/** Default navigation timeout (ms) for the browser service. */
export { DEFAULT_TIMEOUT_MS }

/** Fully resolved browser service configuration used by the service internals. */
export interface NormalizedBrowserConfig {
  browserPath?: string
  usePatch: boolean
  patchOptions: { proxy?: string; channel?: string }
  headless: boolean
  viewport: { width: number; height: number; deviceScaleFactor: number }
  relayUrl: string
  relayToken?: string
  timeoutMs: number
}

/**
 * Resolve optional config into the concrete values the browser service uses.
 * Empty strings from the settings form mean "unset" for optional paths,
 * proxy/channel, and the relay token.
 */
export function normalizeBrowserConfig(config: BrowserConfig = {}): NormalizedBrowserConfig {
  const browserPath = config.browserPath?.trim()
  const proxy = config.patchOptions?.proxy?.trim()
  const channel = config.patchOptions?.channel?.trim()
  const relayToken = config.relayToken?.length ? config.relayToken : undefined
  const viewport = config.viewport
  return {
    ...(browserPath ? { browserPath } : {}),
    usePatch: config.usePatch ?? false,
    patchOptions: {
      ...(proxy ? { proxy } : {}),
      ...(channel ? { channel } : {}),
    },
    headless: config.headless ?? true,
    viewport: {
      width: viewport?.width ?? DEFAULT_VIEWPORT.width,
      height: viewport?.height ?? DEFAULT_VIEWPORT.height,
      deviceScaleFactor: viewport?.deviceScaleFactor ?? DEFAULT_VIEWPORT.deviceScaleFactor,
    },
    relayUrl: (config.relayUrl?.trim() || DEFAULT_RELAY_URL).replace(/\/+$/, ''),
    ...(relayToken ? { relayToken } : {}),
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
}

/** Playwright's bundled Chromium path, or undefined when it cannot be resolved. */
function chromiumExecutablePath(): string | undefined {
  try {
    return chromium.executablePath()
  } catch {
    return undefined
  }
}

/**
 * Bounded settle before the one rerun of an observation read that lost its
 * document to a navigation: enough for a typical navigation to finish
 * parsing, small enough that a navigation which never commits holds the call
 * only briefly (oh-my-pi 01326d9aa2 caps the equivalent wait at 5 s).
 */
const NAVIGATION_SETTLE_TIMEOUT_MS = 5_000

/**
 * Error signatures of a page read whose execution context a navigation took:
 * Playwright reports the document destroyed mid-call, and the relay forwards
 * chrome.debugger's refusal for an already-gone document (oh-my-pi
 * 01326d9aa2). Conservative by design — only these signatures rerun.
 */
const NAVIGATION_CONTEXT_LOSS_RE = /Execution context was destroyed|Cannot find context with specified id/

/** One browser connection per (cwd + kind), one tab per name. */
export class BrowserService extends Service {
  private browserPath: string | undefined
  private usePatch: boolean
  private patchOptions: { proxy?: string; channel?: string }
  private headless: boolean
  private viewport: { width: number; height: number; deviceScaleFactor?: number }
  private relayUrl: string
  private relayToken: string | undefined
  private timeoutMs: number
  private readonly browsers = new Map<string, BrowserEntry>()
  private readonly tabs = new Map<string, TabEntry>()
  private relay: RelayServer | undefined

  constructor(
    ctx: Context,
    config: BrowserConfig = {},
  ) {
    super(ctx, 'browser')
    const resolved = normalizeBrowserConfig(config)
    this.browserPath = resolved.browserPath
    this.usePatch = resolved.usePatch
    this.patchOptions = resolved.patchOptions
    this.headless = resolved.headless
    this.viewport = resolved.viewport
    this.relayUrl = resolved.relayUrl
    this.relayToken = resolved.relayToken
    this.timeoutMs = resolved.timeoutMs
    // Boot-time reap: a previously crashed/killed host leaves its spawned
    // Chromium behind (reparented to PID 1). Sweep the ownership registry for
    // browsers whose recorded owner is gone before opening anything new.
    // Fire-and-forget: cleanup must never block browser open.
    void reapOrphanBrowsers().catch(() => {})
  }

  /**
   * Apply a live configuration update from the management UI.
   *
   * Backend, viewport, and relay changes close existing browser connections and
   * tabs and stop the relay so the next operation uses the new setup; timeout
   * changes apply to subsequent navigations without disturbing open tabs.
   * @param config - the current plain configuration snapshot.
   */
  reconfigure(config: BrowserConfig = {}): void {
    const next = normalizeBrowserConfig(config)
    const connectionChanged =
      this.browserPath !== next.browserPath ||
      this.usePatch !== next.usePatch ||
      this.patchOptions.proxy !== next.patchOptions.proxy ||
      this.patchOptions.channel !== next.patchOptions.channel ||
      this.headless !== next.headless ||
      this.viewport.width !== next.viewport.width ||
      this.viewport.height !== next.viewport.height ||
      this.viewport.deviceScaleFactor !== next.viewport.deviceScaleFactor ||
      this.relayUrl !== next.relayUrl ||
      this.relayToken !== next.relayToken
    this.browserPath = next.browserPath
    this.usePatch = next.usePatch
    this.patchOptions = next.patchOptions
    this.headless = next.headless
    this.viewport = next.viewport
    this.relayUrl = next.relayUrl
    this.relayToken = next.relayToken
    this.timeoutMs = next.timeoutMs
    if (connectionChanged) this.stop()
  }

  /**
   * The relay endpoint this instance serves (created lazily in relay kind).
   * @returns the relay base URL this instance binds or resolves.
   */
  relayEndpoint(): string {
    return this.relay ? `http://127.0.0.1:${this.relay.port}` : this.relayUrl
  }

  private browserKeyFor(kind: BrowserKind, cwd: string): string {
    if (kind.kind === 'launch' || kind.kind === 'patch') return `${kind.kind}:${cwd}`
    return `${kind.kind}:${'cdpUrl' in kind ? kind.cdpUrl : ''}`
  }

  private async connect(kind: BrowserKind, cwd: string): Promise<BrowserEntry> {
    const key = this.browserKeyFor(kind, cwd)
    const existing = this.browsers.get(key)
    if (existing) return existing

    const entry = await this.openConnection(kind, cwd)
    this.browsers.set(key, entry)
    return entry
  }

  private async openConnection(kind: BrowserKind, cwd: string): Promise<BrowserEntry> {
    if (kind.kind === 'launch') {
      const executablePath = kind.path ?? this.browserPath
      // Launch into a profile this host created so automation-safe
      // preferences can be seeded before Chromium reads them; Playwright's
      // own ephemeral profile offers no path to write `Preferences` to.
      const profileDir = await openSeededProfileDir()
      // Shared/service workers ignore CDP UA overrides; pass the browser's real
      // Chrome identity at launch too so they never report `HeadlessChrome`.
      const uaPath = executablePath ?? chromiumExecutablePath()
      const userAgentArg = await browserUserAgentArg(uaPath)
      const launchOptions = {
        executablePath,
        headless: this.headless,
        args: [...stealthLaunchArgs(this.viewport, this.headless), ...(userAgentArg === undefined ? [] : [userAgentArg])],
        ignoreDefaultArgs: stealthIgnoreDefaultArgs(executablePath),
        userDataDir: profileDir,
      } as never
      try {
        // launchServer (not bare launch): the returned server owns the real OS
        // process, exposing its pid for the orphan registry and giving us a
        // definitive kill handle. The connected Browser still serves pages, and
        // newBrowserCDPSession (UA override) works over the connection.
        const server = await chromium.launchServer(launchOptions)
        const browser = await chromium.connect(server.wsEndpoint())
        const override = await resolveUserAgentOverride(browser)
        // Record our own spawned browser in the orphan registry so a later host
        // can reap it if THIS process dies before closing it. `launch` pids only
        // (attach/relay browsers belong to other owners and must never be
        // touched by our reap sweep).
        const launchedPid = server.process().pid
        const pid = typeof launchedPid === 'number' && Number.isInteger(launchedPid) ? launchedPid : undefined
        if (pid !== undefined) {
          void recordOwnedBrowser(pid).catch(() => {})
        }
        return { kind, server, browser, headless: this.headless, cwd, profileDir, override, ...(pid !== undefined ? { pid } : {}) }
      } catch (error) {
        void rm(profileDir, { recursive: true, force: true }).catch(() => { /* temp residue */ })
        throw error
      }
    }

    if (kind.kind === 'patch') {
      // Patchright closes Playwright's own automation leaks at the CDP client
      // layer (Runtime.enable, console/stack-trace leaks) but does not
      // randomize fingerprints, so the JS-level stealth layer (launch args,
      // UA/client-hints override, init scripts) IS applied on this backend —
      // same hardening as the launch backend, on a leak-patched driver.
      const browser = await launchPatchrightBrowser({
        headless: this.headless,
        args: stealthLaunchArgs(this.viewport, this.headless),
        ignoreDefaultArgs: stealthIgnoreDefaultArgs(),
        ...this.patchOptions,
      })
      const playwrightBrowser = browser as PlaywrightBrowser
      const override = await resolveUserAgentOverride(playwrightBrowser).catch(() => undefined)
      // The patch backend spawns its own Chromium with no launchServer handle;
      // record its pid like a launch's so a crashed host's patch browser is
      // reapable too (no-op when the peer exposes no process accessor).
      const pid = patchrightBrowserPid(browser)
      if (pid !== undefined) {
        void recordOwnedBrowser(pid).catch(() => {})
      }
      return { kind, browser: playwrightBrowser, headless: this.headless, cwd, ...(override === undefined ? {} : { override }), ...(pid !== undefined ? { pid } : {}) }
    }

    // attach + relay both speak Chrome CDP discovery; the relay impersonates it.
    if (kind.kind === 'relay') {
      // A cold extension service worker dials seconds after the relay starts:
      // give it the readiness budget so the first connect does not race the
      // dial (oh-my-pi b4c96b126e). Expiry never throws — connectOverCDP then
      // surfaces its own error.
      await waitForRelayReady(kind.cdpUrl)
    }
    const browser = await chromium.connectOverCDP(kind.cdpUrl)
    return { kind, browser, headless: false, cwd }
  }

  /**
   * Resolve the browser kind for a session (attach/launch/patch/relay), like omp.
   * @param input - optional app-path, cdp URL, patch flag, explicit relay opt-in,
   *   or subagent classification.
   * @returns the resolved {@link BrowserKind} to drive.
   */
  resolveKind(input: { path?: string; cdpUrl?: string; relay?: boolean; patch?: boolean; subagent?: boolean }): BrowserKind {
    if (input.cdpUrl) return { kind: 'attach', cdpUrl: input.cdpUrl.replace(/\/+$/, '') }
    if (input.path) return { kind: 'launch', path: input.path }
    if (input.patch ?? this.usePatch) return { kind: 'patch' }
    // A subagent inherits the parent's environment, so DSH_BROWSER_RELAY=1
    // there is the parent's standing default, not this session's request; a
    // child reaches the user's Chrome only through an explicit relay request
    // (oh-my-pi 8b7827f6f3+7271557af).
    const relay = input.relay === true || input.subagent !== true
      ? resolveRelayKind({ settingEnabled: input.relay ?? false, url: this.relayUrl })
      : null
    if (relay) return { kind: 'relay', cdpUrl: relay.cdpUrl }
    return this.browserPath !== undefined ? { kind: 'launch', path: this.browserPath } : { kind: 'launch' }
  }

  /**
   * Ensure the relay server is running for this instance (idempotent).
   * @returns the relay base URL the in-process server is bound to.
   */
  async ensureRelay(): Promise<string> {
    if (this.relay) return this.relayEndpoint()
    const port = Number(new URL(this.relayUrl).port || 80)
    const server = await startRelayServer({
      port,
      ...(this.relayToken !== undefined ? { token: this.relayToken } : {}),
      // fall back to an ephemeral port if the default is taken
      log: () => {},
    })
    this.relay = server
    return this.relayEndpoint()
  }

  /**
   * Create one page on a browser entry. Spawned browsers get one explicit
   * shared context (with the spoofed UA where available) so per-page CDP
   * overrides take effect and tabs share the browser's profile; attach/relay
   * keep Playwright's new-context-per-page behavior.
   */
  private async newPageFor(entry: BrowserEntry): Promise<PlaywrightPage> {
    if (entry.kind.kind === 'launch' || entry.kind.kind === 'patch') {
      entry.context ??= await entry.browser.newContext(launchContextOptions(this.viewport, entry.override))
      const page = await entry.context.newPage()
      await preparePage(page, entry.override)
      return page
    }
    return await entry.browser.newPage({ viewport: this.viewport })
  }

  private async tab(name: string, kind: BrowserKind, cwd: string): Promise<TabEntry> {
    const existing = this.tabs.get(name)
    if (existing) return existing
    const entry = await this.connect(kind, cwd)
    const page = await this.newPageFor(entry)
    const tab: TabEntry = { page, browserKey: this.browserKeyFor(kind, cwd), name }
    this.tabs.set(name, tab)
    return tab
  }

  /**
   * Open (or navigate) a named tab to `url`; returns the page observation.
   * @param name - tab id; one tab per name, one browser per cwd+kind.
   * @param url - the URL to navigate to.
   * @param opts - backend kind, working directory, wait condition, timeout.
   * @returns the page observation (title, url, ARIA snapshot, size).
   */
  async open(
    name: string,
    url: string,
    opts: {
      kind: BrowserKind
      cwd: string
      waitUntil?: WaitUntil
      timeoutMs?: number
    },
  ): Promise<PageObservation> {
    const tab = await this.tab(name, opts.kind, opts.cwd)
    await tab.page.goto(url, {
      waitUntil: normalizeWaitUntil(opts.waitUntil) ?? 'load',
      timeout: opts.timeoutMs ?? this.timeoutMs,
    })
    return this.observePage(tab.page)
  }

  /**
   * Evaluate `code` in the named tab and return the JSON-serializable value.
   * @param name - tab id.
   * @param code - JavaScript body/expression evaluated in the tab's page.
   * @param opts - backend kind, working directory, timeout.
   * @returns the evaluated value (JSON-serializable).
   */
  async run(
    name: string,
    code: string,
    opts: { kind: BrowserKind; cwd: string; timeoutMs?: number },
  ): Promise<unknown> {
    const tab = await this.tab(name, opts.kind, opts.cwd)
    return tab.page.evaluate(code)
  }

  /**
   * Fetch one URL in a dedicated browser (launch or patchright patch — never
   * relay/attach, which belong to other owners). Used by credential-free web
   * search engines as the challenge-fallthrough transport and by the
   * `web_fetch` browser provider: optional home-page seeding for cookies, then
   * navigate, optionally wait for a ready selector, and return the rendered
   * HTML plus response status and final URL.
   * @param url - target URL.
   * @param options - home-page seed, ready selector, wait condition, inert-markup
   *   cleanup, per-navigation timeout, abort signal, ALTCHA handling.
   * @returns rendered HTML, HTTP status of the last navigation, final page URL.
   */
  async fetchPageHtml(
    url: string,
    options?: {
      homeUrl?: string
      ready?: { selector: string; timeoutMs: number }
      timeoutMs?: number
      signal?: AbortSignal
      /** Mojeek-style ALTCHA interstitial: click its checkbox, wait for the PoW redirect to show results. */
      altcha?: { resultsSelector: string; waitMs: number }
      /** Page-load condition; defaults to `domcontentloaded` for search scraping. */
      waitUntil?: WaitUntil
      /** Best-effort extra wait (ms) for the `load` state after navigation; a timeout is ignored. */
      waitForLoadMs?: number
      /** Remove scripts/styles and other inert markup before serializing the page. */
      clean?: boolean
    },
  ): Promise<{ html: string; status: number; url: string }> {
    const timeoutMs = options?.timeoutMs ?? 30_000
    const kind: BrowserKind = this.usePatch
      ? { kind: 'patch' }
      : this.browserPath !== undefined
        ? { kind: 'launch', path: this.browserPath }
        : { kind: 'launch' }
    // A fixed scratch cwd keeps one scraper browser (per kind) per service;
    // tool tabs never collide because the tool rows use real workspace cwds.
    const entry = await this.connect(kind, WEB_SCRAPE_CWD)
    const page = await this.newPageFor(entry)
    const cancel = (): void => { void page.close().catch(() => undefined) }
    options?.signal?.addEventListener('abort', cancel, { once: true })
    try {
      if (options?.homeUrl !== undefined) {
        await page.goto(options.homeUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
      }
      const response = await page.goto(url, {
        waitUntil: normalizeWaitUntil(options?.waitUntil) ?? 'domcontentloaded',
        timeout: timeoutMs,
      })
      if (options?.waitForLoadMs !== undefined && options.waitForLoadMs > 0) {
        // Slow subresources can keep `load` pending for tens of seconds; the
        // DOM is already usable after `domcontentloaded`, so bound the wait.
        await page.waitForLoadState('load', { timeout: Math.min(options.waitForLoadMs, timeoutMs) }).catch(() => undefined)
      }
      if (options?.altcha !== undefined) {
        // ALTCHA renders inside an open shadow root (pierced by locators, not by
        // `document.querySelector`) as a custom opacity-0 checkbox, so it is
        // not actionability-visible to Playwright — force-click it (Puppeteer,
        // used by omp, clicks hidden elements without such checks).
        const clicked = await page
          .locator('altcha-widget input[type="checkbox"]')
          .first()
          .click({ timeout: 5_000, force: true })
          .then(() => true)
          .catch(() => false)
        if (clicked) {
          // After the click the widget computes the proof-of-work and the page
          // navigates to the real SERP; wait for the results list (best-effort,
          // like omp's solveCaptcha).
          await page.waitForSelector(options.altcha.resultsSelector, { timeout: options.altcha.waitMs }).catch(() => undefined)
        }
      }
      if (options?.ready !== undefined) {
        // Best-effort: a missing selector (SERP variant, challenge page) is not
        // an error — the caller re-checks the rendered body via `shouldFallback`.
        await page.waitForSelector(options.ready.selector, { timeout: options.ready.timeoutMs }).catch(() => undefined)
      }
      const html = options?.clean === true
        ? await page.evaluate(() => {
            const clone = document.documentElement?.cloneNode(true) as HTMLElement | null
            if (clone === null) return document.body?.outerHTML ?? ''
            clone
              .querySelectorAll('script, style, noscript, template, svg, canvas, iframe, object, embed, link[rel="stylesheet"]')
              .forEach(node => { node.remove() })
            return `<!DOCTYPE html>\n${clone.outerHTML}`
          })
        : await page.content()
      return { html, status: response?.status() ?? 0, url: page.url() }
    } finally {
      options?.signal?.removeEventListener('abort', cancel)
      await page.close().catch(() => undefined)
    }
  }

  /**
   * Click an ARIA-ref (`aria-ref=e5`) or CSS selector in the named tab.
   * @param name - tab id.
   * @param selector - ARIA ref selector or CSS selector.
   * @param opts - backend kind, working directory.
   * @returns the re-observed page after the click.
   */
  async click(
    name: string,
    selector: string,
    opts: { kind: BrowserKind; cwd: string },
  ): Promise<PageObservation> {
    const tab = await this.tab(name, opts.kind, opts.cwd)
    const ref = selector.trim()
    const bareRef = ref.startsWith('aria-ref=') ? ref.split('=')[1] ?? '' : ref.startsWith('aria-ref/') || ref.startsWith('ariaref/') ? ref.split('/').pop() ?? '' : undefined
    if (bareRef !== undefined) {
      const target = await resolveAriaRefElement(tab.page, bareRef)
      if (target === null) throw new Error(`browser: aria ref ${bareRef} no longer matches any element (re-snapshot)`)
      await target.click()
    } else {
      await tab.page.locator(ref).first().click()
    }
    return this.observePage(tab.page)
  }

  /**
   * Type text into an ARIA-ref or CSS selector in the named tab.
   * @param name - tab id.
   * @param selector - ARIA ref selector or CSS selector.
   * @param text - the text to fill.
   * @param opts - backend kind, working directory.
   * @returns the re-observed page after the fill.
   */
  async type(
    name: string,
    selector: string,
    text: string,
    opts: { kind: BrowserKind; cwd: string },
  ): Promise<PageObservation> {
    const tab = await this.tab(name, opts.kind, opts.cwd)
    const ref = selector.trim()
    const bareRef = ref.startsWith('aria-ref=') ? ref.split('=')[1] ?? '' : ref.startsWith('aria-ref/') || ref.startsWith('ariaref/') ? ref.split('/').pop() ?? '' : undefined
    if (bareRef !== undefined) {
      const target = await resolveAriaRefElement(tab.page, bareRef)
      if (target === null) throw new Error(`browser: aria ref ${bareRef} no longer matches any element (re-snapshot)`)
      await target.fill(text)
    } else {
      await tab.page.locator(ref).first().fill(text)
    }
    return this.observePage(tab.page)
  }

  /**
   * Close named tabs; `all` closes every tab, `kill` also closes browsers.
   * @param name - tab id.
   * @param opts - backend kind, working directory, close-all and kill flags.
   * @returns a promise resolving once the close is initiated.
   */
  async close(name: string, opts: { kind: BrowserKind; cwd: string; all?: boolean; kill?: boolean }): Promise<void> {
    const entry = this.browsers.get(this.browserKeyFor(opts.kind, opts.cwd))
    if (opts.all) {
      for (const [tabName, tab] of this.tabs) {
        void tab.page.close().catch(() => {})
        this.tabs.delete(tabName)
      }
      if (opts.kill && entry) {
        await this._closeAndRelease(entry)
        this.browsers.delete(this.browserKeyFor(opts.kind, opts.cwd))
      }
      return
    }
    const tab = this.tabs.get(name)
    if (!tab) return
    void tab.page.close().catch(() => {})
    this.tabs.delete(name)
    if (opts.kill && entry) {
      void this._closeAndRelease(entry)
      this.browsers.delete(this.browserKeyFor(opts.kind, opts.cwd))
    }
  }

  /** Close a browser: for launch-kind, kill the real OS process; otherwise close the connection. */
  private async _closeBrowser(entry: BrowserEntry): Promise<void> {
    if (entry.server) {
      // Server.close terminates the launched Chromium process — a definitive
      // kill even if the page layer wedged. The connected Browser's own close
      // would only drop the connection.
      await entry.server.close().catch(() => {})
      if (entry.profileDir !== undefined) {
        await rm(entry.profileDir, { recursive: true, force: true }).catch(() => { /* already gone */ })
      }
      return
    }
    await entry.browser.close().catch(() => {})
  }

  /** Drop a closed browser from the orphan registry (we closed it ourselves, so it is not an orphan). */
  private _releaseBrowser(entry: BrowserEntry): void {
    if (entry.pid !== undefined) {
      void forgetOwnedBrowser(entry.pid).catch(() => {})
    }
  }

  /**
   * Close a browser, then forget its registry record only once the close is
   * confirmed — the pid is provably gone. A close that failed while the
   * process still lives keeps the record: it is the only handle a later
   * boot's reap has on the orphan (oh-my-pi f2e742011d/e5d1fac2a3: forget
   * only on a confirmed stop, never on a requested one).
   */
  private async _closeAndRelease(entry: BrowserEntry): Promise<void> {
    await this._closeBrowser(entry)
    if (mayForgetClosedBrowser(entry.pid)) this._releaseBrowser(entry)
  }

  /**
   * Screenshot the named tab to a PNG file; returns the written path.
   * @param name - tab id.
   * @param destination - the PNG file path to write.
   * @param opts - backend kind, working directory, full-page flag.
   * @returns the written screenshot path.
   */
  async screenshot(
    name: string,
    destination: string,
    opts: { kind: BrowserKind; cwd: string; fullPage?: boolean },
  ): Promise<ScreenshotResult> {
    const tab = await this.tab(name, opts.kind, opts.cwd)
    await tab.page.screenshot({ path: destination, ...(opts.fullPage !== undefined ? { fullPage: opts.fullPage } : {}) })
    return { path: destination }
  }

  /**
   * Observe the named tab (title, url, size, ARIA snapshot) without navigating.
   * @param name - tab id.
   * @param opts - backend kind, working directory.
   * @returns the page observation.
   */
  async observe(name: string, opts: { kind: BrowserKind; cwd: string }): Promise<PageObservation> {
    const tab = await this.tab(name, opts.kind, opts.cwd)
    return this.observePage(tab.page)
  }

  /**
   * Observe a page: title, url, size, and the ARIA snapshot. The reads
   * survive one mid-read navigation: when the read's document is replaced (a
   * click that followed a link or submitted a form), the read reruns once on
   * the settled new document.
   */
  private async observePage(page: PlaywrightPage): Promise<PageObservation> {
    const [title, aria] = await retryOnceOnNavigationContextLoss(
      () => Promise.all([page.title().catch(() => ''), captureAriaSnapshot(page, null, {})]),
      // domcontentloaded: the new document is parsed (its context exists); the
      // snapshot needs no subresources, so don't wait out the full load.
      () => page.waitForLoadState('domcontentloaded', { timeout: NAVIGATION_SETTLE_TIMEOUT_MS }).catch(() => undefined),
    )
    const url = page.url()
    const viewport = page.viewportSize()
    return {
      title,
      url,
      aria,
      width: viewport?.width ?? 0,
      height: viewport?.height ?? 0,
    }
  }

  /** Close every browser connection and stop the relay (cleanup on ctx dispose). */
  stop(): void {
    for (const entry of this.browsers.values()) {
      // We own these closes, so their records would be forgotten — but only
      // once each close confirms; a failed close must stay reapable.
      void this._closeAndRelease(entry)
    }
    this.browsers.clear()
    this.tabs.clear()
    this.relay?.stop()
    this.relay = undefined
  }

  /** Number of open browser connections (tests / diagnostics). */
  get browserCount(): number {
    return this.browsers.size
  }
}

/**
 * Whether a closed browser's registry record may be dropped: only when its
 * pid is provably gone. A close that failed while the process lives keeps the
 * record — the durable entry is the only handle a later boot's
 * {@link reapOrphanBrowsers} has on the orphan (oh-my-pi f2e742011d:
 * forget only on a confirmed stop).
 * @param pid - the recorded browser pid, or undefined for browsers this host
 *   never spawned (attach/relay) and never records.
 * @param isAlive - pid liveness probe; injectable for tests.
 * @returns true when the record can be forgotten.
 */
export function mayForgetClosedBrowser(
  pid: number | undefined,
  isAlive: (pid: number) => boolean = isPidAlive,
): boolean {
  if (pid === undefined) return true
  return !isAlive(pid)
}

/**
 * Whether a failed page read lost its execution context because a navigation
 * replaced or removed the document it targeted: Playwright reports the
 * context destroyed mid-call, and the relay forwards chrome.debugger's
 * refusal for an already-gone document (oh-my-pi 01326d9aa2).
 * @param error - the read's rejection reason.
 * @returns true when the error matches a navigation context-loss signature.
 */
export function isNavigationContextLossError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return NAVIGATION_CONTEXT_LOSS_RE.test(message)
}

/**
 * Run one page read, rerunning it ONCE when a navigation destroyed the read's
 * execution context mid-call: wait for the new document to finish parsing
 * (bounded by {@link NAVIGATION_SETTLE_TIMEOUT_MS}), then read the new
 * document. Only the context-loss signatures rerun
 * ({@link isNavigationContextLossError}); any other error propagates
 * unchanged, and a failed rerun surfaces the original error. Never wrap user
 * code (`run`): a rerun would execute its side effects twice.
 * @param read - the page read to protect.
 * @param settle - bounded wait for the new document; must not reject.
 * @returns the read's value, from the settled document after a rerun.
 */
export async function retryOnceOnNavigationContextLoss<T>(
  read: () => Promise<T>,
  settle: () => Promise<unknown>,
): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (!isNavigationContextLossError(error)) throw error
    try {
      await settle()
      return await read()
    } catch {
      // The rerun is best-effort repair of the interrupted read; its own
      // failure must not mask the error that triggered it.
      throw error
    }
  }
}

export { captureAriaSnapshot, resolveAriaRefElement } from './aria.ts'
export { startRelayServer, type RelayServer } from './relay/server.ts'
export { resolveRelayKind, DEFAULT_RELAY_URL } from './relay/kind.ts'
export {
  DEFAULT_VIEWPORT,
  STEALTH_LAUNCH_ARGS,
  browserUserAgentArg,
  preparePage,
  stealthIgnoreDefaultArgs,
  stealthLaunchArgs,
  resolveUserAgentOverride,
  applyUserAgentToPage,
  applyUserAgentOverride,
  type UserAgentOverride,
} from './stealth.ts'
