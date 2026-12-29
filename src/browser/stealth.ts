/**
 * Stealth browser launch + user-agent spoofing, ported from oh-my-pi's
 * `coding-agent/src/tools/browser/launch.ts` (MIT, see LICENSE).
 *
 * Puppeteer's `--enable-automation` flag sets `navigator.webdriver=true` and
 * shows the "controlled by automated software" infobar. Playwright's default
 * launch adds a similar set; we suppress the machine-tell flags, derive a
 * coherent user-agent + client-hints override from the browser's real version,
 * and apply only the JS fingerprint patches a live probe shows are needed.
 * @module @hy-sde-org/dsh-web-search-public/browser/stealth
 */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { Browser, CDPSession, Page } from 'playwright-core'
import { STEALTH_SCRIPTS, type StealthScriptName } from './stealth-scripts.ts'

/** Default viewport used for launched browsers. */
export const DEFAULT_VIEWPORT = { width: 1365, height: 768, deviceScaleFactor: 1.25 } as const

const ENABLE_AUTOMATION_FLAG = '--enable-automation'

/** Puppeteer/Playwright automation-tell launch flags to suppress (when present). */
const STEALTH_IGNORE_DEFAULT_ARGS = [
  ENABLE_AUTOMATION_FLAG,
  '--disable-extensions',
  '--disable-default-apps',
  '--disable-component-extensions-with-background-pages',
  '--disable-popup-blocking',
  '--disable-client-side-phishing-detection',
  '--allow-pre-commit-input',
  '--disable-ipc-flooding-protection',
  '--metrics-recording-only',
]

/** Locale the stealth override claims; browsers must agree in navigator, headers, and Intl. */
export const STEALTH_LOCALE = 'en-US'

const STEALTH_ACCEPT_LANGUAGE = `${STEALTH_LOCALE},en`

/** Height a stock Chrome window spends on its tab strip and toolbar. */
const BROWSER_CHROME_HEIGHT = 88

/**
 * Chromium feature that keeps renderers at normal scheduling priority on
 * macOS instead of being moved into the Darwin background band (oh-my-pi
 * d45677f999). Unknown feature names are ignored.
 */
const MAC_RENDERER_PRIORITY_FEATURE = 'MacAllowBackgroundingRenderProcesses'

function isEdgeExecutable(executablePath: string | undefined): boolean {
  if (!executablePath) return false
  const name = executablePath.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? ''
  return name === 'msedge.exe' || name === 'microsoft edge' || name.startsWith('microsoft-edge')
}

/** Default flags suppressed: Edge keeps `--enable-automation` (stability). */
export function stealthIgnoreDefaultArgs(executablePath?: string): string[] {
  if (!isEdgeExecutable(executablePath)) return [...STEALTH_IGNORE_DEFAULT_ARGS]
  return STEALTH_IGNORE_DEFAULT_ARGS.filter(arg => arg !== ENABLE_AUTOMATION_FLAG)
}

/** Additional launch args reducing automation fingerprints. */
export const STEALTH_LAUNCH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-features=Translate,PrivacySandboxSettings4',
  '--disable-domain-reliability',
  '--disable-breakpad',
] as const

/**
 * Launch geometry for a headless Chromium: a window taller than the viewport
 * and a screen larger than the window, as in a real browser (oh-my-pi
 * launch.ts `headlessScreenInfo`). Without it headless reports an 800×600
 * screen smaller than its own window, a tell the screen patch would otherwise
 * have to hide with JS.
 */
function headlessScreenInfo(window: { width: number; height: number }, platform: NodeJS.Platform): string {
  const mac = platform === 'darwin'
  const reserved = mac ? 38 : 48
  const width = Math.max(mac ? 1728 : 2048, window.width)
  const height = Math.max(mac ? 1117 : 1152, window.height + reserved)
  return `--screen-info={0,0 ${width}x${height} ${mac ? 'workAreaTop' : 'workAreaBottom'}=${reserved}}`
}

/**
 * Build the launch args for one browser connection: the base stealth flags,
 * platform renderer priority, and headless screen geometry. `--disable-features`
 * is emitted once with every requested feature so Chromium never drops one.
 */
export function stealthLaunchArgs(
  viewport: { width: number; height: number } = DEFAULT_VIEWPORT,
  headless = true,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const features = ['Translate', 'PrivacySandboxSettings4']
  if (platform === 'darwin') features.push(MAC_RENDERER_PRIORITY_FEATURE)
  const args: string[] = STEALTH_LAUNCH_ARGS.filter(arg => !arg.startsWith('--disable-features='))
  args.push(`--disable-features=${features.join(',')}`)
  if (headless) {
    const height = viewport.height + BROWSER_CHROME_HEIGHT
    args.push(headlessScreenInfo({ width: viewport.width, height }, platform))
    // Unified headless Chrome still owns a hidden native window; some Windows
    // builds compose it as a blank white window (oh-my-pi 083ed3df44).
    if (platform === 'win32') args.push('--window-position=-10000,-10000')
  }
  return args
}

/** User-agent + client-hints override, mirroring omp's `UserAgentOverride`. */
export interface UserAgentOverride {
  userAgent: string
  platform: string
  acceptLanguage: string
  userAgentMetadata: {
    brands: Array<{ brand: string; version: string }>
    fullVersion: string
    fullVersionList: Array<{ brand: string; version: string }>
    platform: string
    platformVersion: string
    architecture: string
    bitness: string
    model: string
    mobile: boolean
  }
}

/** Desktop Chrome user agent on `operatingSystem` at `version`. */
export function chromeUserAgent(operatingSystem: 'windows' | 'macos' | 'linux', version: number | string): string {
  const platform = operatingSystem === 'windows'
    ? 'Windows NT 10.0; Win64; x64'
    : operatingSystem === 'macos'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64'
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`
}

function hostArchitecture(arch: string = process.arch): string {
  if (arch === 'arm64') return 'arm'
  if (arch.includes('64')) return 'x86'
  return ''
}

function hostBitness(arch: string = process.arch): string {
  return arch.includes('64') ? '64' : ''
}

async function resolveMacOsProductVersion(): Promise<string> {
  if (process.platform !== 'darwin') return ''
  try {
    const plist = await fs.readFile('/System/Library/CoreServices/SystemVersion.plist', 'utf8')
    return /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? ''
  } catch {
    return ''
  }
}

/** Host facts that shape the client-hints metadata; injectable for tests. */
export interface UserAgentHostFacts {
  arch?: string
  bitness?: string
  macOsVersion?: string
  platform?: NodeJS.Platform
}

/**
 * Derive a coherent Chrome UA + client-hints override from the browser's raw
 * user agent and version. A Linux host presents as Windows (matching omp), and
 * a spoofed Windows reports Windows x64 UA-CH values instead of leaking the
 * host's arm architecture and the UA token's `10.0` version (oh-my-pi 9ccec49f6a).
 */
export function buildUserAgentOverride(
  rawUserAgent: string,
  rawBrowserVersion: string,
  host: UserAgentHostFacts = {},
): UserAgentOverride {
  let userAgent = rawUserAgent.replace('HeadlessChrome/', 'Chrome/')
  const isAndroid = userAgent.includes('Android')
  // The launch-time `--user-agent` flag already rewrites a Linux host's UA to
  // Windows, so also treat a non-Windows host reporting Windows as spoofed.
  const spoofsWindows = !isAndroid && (
    userAgent.includes('Linux')
    || ((host.platform ?? process.platform) !== 'win32' && userAgent.includes('Windows'))
  )
  if (userAgent.includes('Linux') && !isAndroid) {
    userAgent = userAgent.replace(/\(([^)]+)\)/, '(Windows NT 10.0; Win64; x64)')
  }
  const uaVersionMatch = /Chrome\/([\d.]+)/.exec(userAgent)
  const browserVersionMatch = /(?:^|\/)([\d.]+)$/.exec(rawBrowserVersion.trim())
  const legacyVersion = uaVersionMatch?.[1] ?? browserVersionMatch?.[1] ?? '0'
  const fullVersion = browserVersionMatch?.[1] ?? legacyVersion
  const majorVersion = Number.parseInt(legacyVersion.split('.')[0] ?? '0', 10) || 0
  const isMac = userAgent.includes('Mac OS X')
  const isWindows = userAgent.includes('Windows')
  const platform = isMac ? 'MacIntel' : isAndroid ? 'Android' : userAgent.includes('Linux') ? 'Linux' : 'Win32'
  const platformFull = isMac ? 'macOS' : isAndroid ? 'Android' : userAgent.includes('Linux') ? 'Linux' : 'Windows'
  const platformVersion = isMac
    ? (host.macOsVersion ?? '')
    : isAndroid
      ? (userAgent.match(/Android ([^;]+)/)?.[1] ?? '')
      : spoofsWindows
        ? '19.0.0'
        : isWindows
          ? (userAgent.match(/Windows NT ([\d.]+)/)?.[1] ?? '')
          : ''
  const architecture = isAndroid ? '' : spoofsWindows ? 'x86' : (host.arch ?? hostArchitecture())
  const bitness = isAndroid ? '' : spoofsWindows ? '64' : (host.bitness ?? hostBitness())
  const model = isAndroid ? (userAgent.match(/Android.*?;\s([^)]+)/)?.[1] ?? '') : ''

  const brandOrders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ] as const
  const order = brandOrders[majorVersion % brandOrders.length] ?? brandOrders[0]
  const escapedChars = [' ', ' ', ';'] as const
  const greaseyBrand = `Not${escapedChars[order[0]]}A${escapedChars[order[1]]}${escapedChars[order[2]]}Brand`
  const brands: Array<{ brand: string; version: string }> = []
  brands[order[0]] = { brand: greaseyBrand, version: '99' }
  brands[order[1]] = { brand: 'Chromium', version: String(majorVersion) }
  brands[order[2]] = { brand: 'Google Chrome', version: String(majorVersion) }
  const fullVersionList = brands.map(({ brand }) => ({
    brand,
    version: brand === greaseyBrand ? '99.0.0.0' : fullVersion,
  }))

  return {
    userAgent,
    platform,
    acceptLanguage: STEALTH_ACCEPT_LANGUAGE,
    userAgentMetadata: {
      brands,
      fullVersion,
      fullVersionList,
      platform: platformFull,
      platformVersion,
      architecture,
      bitness,
      model,
      mobile: isAndroid,
    },
  }
}

/** Derive a realistic chrome UA (+ client hints) from a Playwright browser. */
export async function resolveUserAgentOverride(browser: Browser): Promise<UserAgentOverride> {
  let rawUserAgent = ''
  let rawVersion = ''
  try {
    const session = await (browser as unknown as { newBrowserCDPSession: () => Promise<CDPSession> }).newBrowserCDPSession()
    try {
      const version = (await session.send('Browser.getVersion')) as { userAgent?: string; product?: string }
      rawUserAgent = version.userAgent ?? ''
      rawVersion = version.product ?? ''
    } finally {
      await session.detach().catch(() => undefined)
    }
  } catch {
    rawUserAgent = ''
  }
  if (!rawUserAgent) {
    const version = browser.version()
    rawUserAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`
  }
  const version = browser.version() || rawVersion
  const macOsVersion = rawUserAgent.includes('Mac OS X') ? await resolveMacOsProductVersion() : ''
  return buildUserAgentOverride(rawUserAgent, version, { macOsVersion })
}

/**
 * Derive the launch-time `--user-agent` argument from the executable's real
 * version. Shared and service workers ignore CDP user-agent overrides and
 * would otherwise report `HeadlessChrome`; Edge is left alone because its UA
 * names Edge. Returns undefined when no version can be read.
 */
export async function browserUserAgentArg(executablePath: string | undefined): Promise<string | undefined> {
  if (!executablePath || isEdgeExecutable(executablePath)) return undefined
  const major = await chromiumMajorVersion(executablePath)
  if (!major) return undefined
  return `--user-agent=${chromeUserAgent(process.platform === 'darwin' ? 'macos' : 'windows', major)}`
}

async function chromiumMajorVersion(executablePath: string): Promise<string | undefined> {
  try {
    if (process.platform === 'darwin') {
      const contents = /^(.*\.app\/Contents)\//.exec(executablePath)?.[1]
      if (!contents) return undefined
      const plist = await fs.readFile(path.join(contents, 'Info.plist'), 'utf8')
      const version = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]
      return version?.split('.')[0]
    }
    if (process.platform === 'win32') {
      const entries = await fs.readdir(path.dirname(executablePath))
      const versions = entries.filter(entry => /^\d+\.\d+\.\d+\.\d+$/.test(entry))
      versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      return versions.at(-1)?.split('.')[0]
    }
    const { stdout } = await promisify(execFile)(executablePath, ['--version'], { timeout: 3_000 })
    return /Chrome\/(\d+)\./.exec(stdout)?.[1] ?? /(\d+)\.\d+/.exec(stdout)?.[1]
  } catch {
    return undefined
  }
}

async function sendUserAgentOverride(session: CDPSession, override: UserAgentOverride): Promise<void> {
  // Network.setUserAgentOverride redirects to Emulation in CDP; it does not
  // require subscribing to Network events (oh-my-pi launch.ts).
  try {
    await session.send('Network.setUserAgentOverride', { ...override })
    return
  } catch {
    // fall through to Emulation
  }
  try {
    await session.send('Emulation.setUserAgentOverride', { ...override })
  } catch {
    // per-page override is best-effort
  }
}

/** Per-page CDP session kept alive so the session-scoped UA override survives navigation. */
const pageSessions = new WeakMap<Page, CDPSession>()

/** Apply the UA override to one page (launched or attached). */
export async function applyUserAgentToPage(page: Page, override: UserAgentOverride): Promise<void> {
  try {
    let session = pageSessions.get(page)
    if (session === undefined) {
      session = await page.context().newCDPSession(page)
      pageSessions.set(page, session)
      page.once('close', () => {
        pageSessions.delete(page)
        void session?.detach().catch(() => undefined)
      })
    }
    await sendUserAgentOverride(session, override)
  } catch {
    // per-page override is best-effort; the browser still works without it
  }
}

/** Apply the spoofed UA override to every existing page of a browser connection. */
export async function applyUserAgentOverride(browser: Browser, override: UserAgentOverride): Promise<void> {
  await Promise.all(browser.contexts().flatMap(context => context.pages().map(page => applyUserAgentToPage(page, override))))
}

/** Values the patches correct, read from the live browser before the tab's first navigation. */
const STEALTH_PROBE = `(() => {
  const gl = document.createElement("canvas").getContext("webgl");
  const info = gl && gl.getExtension("WEBGL_debug_renderer_info");
  const hairline = document.createElement("div");
  hairline.style.border = ".5px solid transparent";
  document.documentElement?.append(hairline);
  const hairlineHeight = hairline.offsetHeight;
  hairline.remove();
  const video = document.createElement("video");
  return {
    webgl: info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "",
    plugins: navigator.plugins?.length ?? 0,
    cores: navigator.hardwareConcurrency,
    language: navigator.languages?.[0] ?? navigator.language,
    h264: video.canPlayType('video/mp4; codecs="avc1.42E01E"'),
    webdriver: navigator.webdriver,
    focused: document.hasFocus(),
    hairlineHeight,
    outerWidth: window.outerWidth,
    outerHeight: window.outerHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    screenWidth: window.screen?.width ?? 0,
    screenHeight: window.screen?.height ?? 0,
  };
})()`

/** Values the stealth probe reads; injectable for selector tests. */
export interface StealthProbe {
  webgl: string
  plugins: number
  cores: number
  language: string
  h264: string
  webdriver: boolean
  focused: boolean
  hairlineHeight: number
  outerWidth: number
  outerHeight: number
  innerWidth: number
  innerHeight: number
  screenWidth: number
  screenHeight: number
}

async function probeStealth(page: Page): Promise<StealthProbe> {
  const probed = await page.evaluate(STEALTH_PROBE).catch(() => undefined)
  return { ...(probed as StealthProbe) }
}

/** Whether the real WebGL renderer would give the browser away: software, or a GPU the claim cannot have. */
function webglBetrays(renderer: string, platform: string): boolean {
  if (!renderer) return false
  if (/swiftshader|llvmpipe|lavapipe|software|mesa offscreen/.test(renderer)) return true
  if (platform === 'Win32') return /apple|mesa|opengl engine/.test(renderer)
  if (platform === 'MacIntel') return /direct3d|d3d|mesa/.test(renderer)
  return /direct3d|d3d|apple/.test(renderer)
}

/**
 * The patches a page needs, chosen from what the browser actually reports. A
 * native value that already looks right gets no patch, which keeps a patched
 * native (and the `toString` mask that hides it) from becoming a tell of its
 * own (oh-my-pi 9a1d33213b).
 */
export function stealthPatchNames(probe: StealthProbe, platform: string): StealthScriptName[] {
  const names = new Set<StealthScriptName>()
  if (webglBetrays(probe.webgl.toLowerCase(), platform)) names.add('webgl')
  if (probe.plugins === 0) names.add('plugins')
  // A single-core report is the usual headless tell; the worker needs the same answer.
  if (probe.cores > 0 && probe.cores < 4) {
    names.add('hardware')
    names.add('worker')
  }
  const language = STEALTH_ACCEPT_LANGUAGE.split(',')[0]
  if (probe.language !== language) {
    names.add('locale')
    names.add('worker')
  }
  if (!probe.h264) names.add('codecs')
  if (
    probe.outerHeight <= probe.innerHeight ||
    probe.outerWidth < probe.innerWidth ||
    probe.screenWidth < probe.outerWidth ||
    probe.screenHeight < probe.outerHeight
  ) {
    names.add('screen')
  }
  // `--disable-blink-features=AutomationControlled` already reports `webdriver: false`;
  // the botd patch's fabricated chrome.runtime/permission shims were found more telling
  // than native APIs (oh-my-pi 9a1d33213b).
  if (probe.hairlineHeight === 0) names.add('hairline')
  if (!probe.focused) names.add('activity')
  return [...names]
}

/**
 * Page bootstrap carrying the stealth patches: pristine natives from a
 * throwaway iframe, the patches, then a `Function.prototype.toString` proxy
 * over whatever they replaced. Nothing is patched unless a patch ran, so the
 * mask itself exists only when needed.
 */
export function buildStealthInjectionScript(scripts: readonly string[]): string {
  const joint = scripts
    .map(script => `
		try {
			${script};
		} catch (e) {}
`)
    .join(';\n')

  return `(() => {
				const Page_Function_toString = Function.prototype.toString;
				const Page_FunctionToStringDescriptor = Object.getOwnPropertyDescriptor(Function.prototype, "toString");
				const Page_Proxy = Proxy;
				const Page_registryKey = Symbol.for("dsh.stealth.registry");
				const Page_WeakMap = WeakMap;
				const Page_WeakMap_get = Page_WeakMap.prototype.get;
				const Page_WeakMap_set = Page_WeakMap.prototype.set;
				// Native function cache - captured before any tampering.
				// A same-origin iframe yields natives uncontaminated by page-level
				// tampering, but at document-start (when this preload runs) there is
				// no documentElement to attach it to. In that case the page itself
				// hasn't executed yet, so window's own natives are still pristine —
				// fall back to window instead of bailing, otherwise none of the
				// fingerprint patches below would ever run.
				let iframe = null;
				const container = document.head ?? document.documentElement;
				if (container) {
					iframe = document.createElement("iframe");
					iframe.style.display = "none";
					container.appendChild(iframe);
					if (!iframe.contentWindow) iframe = null;
				}
				try {
					const nativeWindow = iframe ? iframe.contentWindow : window;

					// Cache pristine native functions
					const Function_toString = nativeWindow.Function.prototype.toString;
					const Object_getOwnPropertyDescriptor = nativeWindow.Object.getOwnPropertyDescriptor;
					const Object_getOwnPropertyDescriptors = nativeWindow.Object.getOwnPropertyDescriptors;
					const Object_getPrototypeOf = nativeWindow.Object.getPrototypeOf;
					const Object_defineProperty = nativeWindow.Object.defineProperty;
					const Object_getOwnPropertyDescriptorOriginal = nativeWindow.Object.getOwnPropertyDescriptor;
					const Object_create = nativeWindow.Object.create;
					const Object_keys = nativeWindow.Object.keys;
					const Object_getOwnPropertyNames = nativeWindow.Object.getOwnPropertyNames;
					const Object_entries = nativeWindow.Object.entries;
					const Object_setPrototypeOf = nativeWindow.Object.setPrototypeOf;
					const Object_assign = nativeWindow.Object.assign;
					const Window_setTimeout = nativeWindow.setTimeout;
					const Math_random = nativeWindow.Math.random;
					const Math_floor = nativeWindow.Math.floor;
					const Math_max = nativeWindow.Math.max;
					const Math_min = nativeWindow.Math.min;
					const Window_Event = nativeWindow.Event;
					const Promise_resolve = nativeWindow.Promise.resolve.bind(nativeWindow.Promise);
					const Window_Blob = nativeWindow.Blob;
					const Window_Proxy = nativeWindow.Proxy;
					const Reflect_get = nativeWindow.Reflect.get;
					const Reflect_set = nativeWindow.Reflect.set;
					const Reflect_apply = nativeWindow.Reflect.apply;
					const Reflect_construct = nativeWindow.Reflect.construct;
					const Reflect_defineProperty = nativeWindow.Reflect.defineProperty;
					const Reflect_deleteProperty = nativeWindow.Reflect.deleteProperty;
					const Reflect_getOwnPropertyDescriptor = nativeWindow.Reflect.getOwnPropertyDescriptor;
					const Reflect_getPrototypeOf = nativeWindow.Reflect.getPrototypeOf;
					const Reflect_has = nativeWindow.Reflect.has;
					const Reflect_isExtensible = nativeWindow.Reflect.isExtensible;
					const Reflect_ownKeys = nativeWindow.Reflect.ownKeys;
					const Reflect_preventExtensions = nativeWindow.Reflect.preventExtensions;
					const Reflect_setPrototypeOf = nativeWindow.Reflect.setPrototypeOf;
					const Intl_DateTimeFormat = nativeWindow.Intl.DateTimeFormat;
					const Date_constructor = nativeWindow.Date;

					// Same-origin frames get this bootstrap too, so a detector's throwaway iframe is a
					// patched realm, not a pristine one: share one source registry between them and a
					// parent-registered function keeps its native name there instead of leaking its body.
					const nativeFunctionSources = (() => {
						try {
							const top = window.top;
							if (!top) return new Page_WeakMap();
							const shared = top[Page_registryKey];
							if (shared) return shared;
							const created = new Page_WeakMap();
							Object_defineProperty(top, Page_registryKey, { value: created, configurable: true });
							return created;
						} catch (e) {
							return new Page_WeakMap();
						}
					})();
					let patchedNatives = 0;
					const makeNativeString = (name) => "function " + (name || "") + "() { [native code] }";
					const registerNativeSource = (fn, source) => {
						if (typeof fn === "function") {
							Reflect_apply(Page_WeakMap_set, nativeFunctionSources, [fn, source]);
							patchedNatives += 1;
						}
						return fn;
					};
					const patchToString = (fn, name) => registerNativeSource(fn, makeNativeString(name));
					${joint}

					// A tell only exists once something was replaced: until then leave toString alone.
					if (patchedNatives > 0) {
						try {
							${STEALTH_SCRIPTS.tampering};
						} catch (e) {}
						const functionToStringProxy = new Page_Proxy(Page_Function_toString, {
							apply(target, thisArg, args) {
								const source = Reflect_apply(Page_WeakMap_get, nativeFunctionSources, [thisArg]);
								if (source) return source;
								return Reflect_apply(target, thisArg, args || []);
							},
							get(target, key, receiver) {
								return Reflect_get(target, key, receiver);
							},
						});
						registerNativeSource(functionToStringProxy, makeNativeString("toString"));
						Object_defineProperty(Function.prototype, "toString", {
							...(Page_FunctionToStringDescriptor || {
								writable: true,
								configurable: true,
								enumerable: false,
							}),
							value: functionToStringProxy,
						});
					}
				} finally {
					if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe);
				}})();`
}

/** Options for a freshly created stealth-page browser context. */
export interface LaunchContextOptions {
  viewport: { width: number; height: number }
  /** Pins `navigator.language`, `Intl`, and cross-site frames to the claimed locale. */
  locale: string
  userAgent?: string
}

/**
 * Build the shared context options for a spawned browser: the configured
 * viewport, the spoofed user agent when available, and the stealth locale.
 * Playwright's context locale applies `Browser.setLocaleOverride`, so `Intl`
 * and out-of-process frames agree with the claimed `navigator.languages`
 * instead of leaking the host locale (oh-my-pi a593bc2a3e).
 * @param viewport - launch viewport.
 * @param override - spoofed user agent, when resolved.
 * @returns Playwright `newContext` options.
 */
export function launchContextOptions(
  viewport: { width: number; height: number },
  override?: UserAgentOverride,
): LaunchContextOptions {
  return {
    viewport,
    locale: STEALTH_LOCALE,
    ...(override !== undefined ? { userAgent: override.userAgent } : {}),
  }
}

/**
 * Prepare a freshly created page for stealth: apply the UA/client-hints
 * override to the page, probe what this browser really reports, and add the
 * one bootstrap init script only when a patch is needed.
 */
export async function preparePage(page: Page, override?: UserAgentOverride): Promise<void> {
  let resolved = override
  if (resolved === undefined) {
    const browser = page.context().browser()
    if (browser === null) throw new Error('browser: page has no browser')
    resolved = await resolveUserAgentOverride(browser)
  }
  await applyUserAgentToPage(page, resolved)
  const probe = await probeStealth(page)
  const names = stealthPatchNames(probe, resolved.platform)
  if (names.length === 0) return
  await page.addInitScript(buildStealthInjectionScript(names.map(name => STEALTH_SCRIPTS[name])))
}
