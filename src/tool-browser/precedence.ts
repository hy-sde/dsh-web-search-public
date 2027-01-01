/**
 * Browser-first precedence over desktop computer-use automation for Chromium
 * browser windows. The `tool-browser` plugin owns this policy and applies it
 * only while the `browser` tool is visible to the calling Agent:
 *
 * - `tools/pre-execute` denies a CUA `getApp` whose model-supplied selector
 *   names a Chromium-family browser application, before any consent prompt or
 *   launch.
 * - `tools/post-execute` blocks a successful CUA `getApp` whose resolved
 *   identity (bundle id or application name) is a Chromium-family browser.
 *   This catches selector forms the pre-check cannot classify, such as a
 *   process id; the consent prompt and launch for that selection have already
 *   happened when the result is withheld.
 *
 * Nested `cua.getApp` calls inside `cua_run_code` are tool calls to `cua` and
 * traverse both events, so the policy covers programs as well as direct calls.
 * The browser service drives Chromium over CDP only, so Safari, Firefox, and
 * native apps are left to CUA.
 * @module @hy-sde-org/dsh-web-search-public/tool-browser/precedence
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PostToolDecision, PreToolDecision, ToolErrorInfo, ToolExecution } from '@deepseek-ai/dsh-tools'

const CUA_TOOL_NAME = 'cua'
const BROWSER_TOOL_NAME = 'browser'

const BROWSER_TOOL_REQUIRED_INFO: ToolErrorInfo = {
  name: 'BrowserToolRequiredError',
  code: 'BROWSER_TOOL_REQUIRED',
}

/** Chromium-family bundle identifiers the browser tool can drive over CDP, lowercased. */
const CHROMIUM_BUNDLE_IDS: Record<string, true> = {
  'com.google.chrome': true,
  'com.google.chrome.beta': true,
  'com.google.chrome.dev': true,
  'com.google.chrome.canary': true,
  'com.google.chromefortesting': true,
  'com.google.chrome.fortesting': true,
  'org.chromium.chromium': true,
  'com.microsoft.edgemac': true,
  'com.microsoft.edgemac.beta': true,
  'com.microsoft.edgemac.dev': true,
  'com.microsoft.edgemac.canary': true,
  'com.brave.browser': true,
  'com.brave.browser.beta': true,
  'com.brave.browser.dev': true,
  'com.brave.browser.nightly': true,
  'company.thebrowser.browser': true,
  'company.thebrowser.browser.beta': true,
  'com.operasoftware.opera': true,
  'com.operasoftware.operanext': true,
  'com.operasoftware.operadeveloper': true,
  'com.operasoftware.operagx': true,
  'com.vivaldi.vivaldi': true,
  'com.vivaldi.vivaldi.snapshot': true,
  'net.imput.helium': true,
}

/** Application display names of Chromium-family browsers, lowercased. */
const CHROMIUM_APP_NAMES: Record<string, true> = {
  'google chrome': true,
  'google chrome beta': true,
  'google chrome dev': true,
  'google chrome canary': true,
  'google chrome for testing': true,
  'chrome': true,
  'chromium': true,
  'chromium browser': true,
  'microsoft edge': true,
  'microsoft edge beta': true,
  'microsoft edge dev': true,
  'microsoft edge canary': true,
  'edge': true,
  'brave': true,
  'brave browser': true,
  'brave browser beta': true,
  'brave browser dev': true,
  'brave browser nightly': true,
  'arc': true,
  'opera': true,
  'opera gx': true,
  'opera next': true,
  'opera developer': true,
  'vivaldi': true,
  'vivaldi snapshot': true,
  'helium': true,
}

/** Browser executable basenames that are not also application display names, lowercased. */
const CHROMIUM_EXECUTABLE_NAMES: Record<string, true> = {
  'chrome': true,
  'chrome.exe': true,
  'chromium.exe': true,
  'google-chrome': true,
  'google-chrome-stable': true,
  'chromium-browser': true,
  'msedge.exe': true,
  'microsoftedge.exe': true,
  'brave.exe': true,
  'arc.exe': true,
  'opera.exe': true,
  'vivaldi.exe': true,
}

/** Observed CUA application identity fields used for post-dispatch classification. */
export interface CuaAppIdentity {
  /** Observed application name. */
  readonly name?: unknown
  /** Observed application bundle identifier. */
  readonly bundleId?: unknown
}

/**
 * Test whether a model-supplied CUA `getApp` selector names a Chromium-family
 * browser. Numeric process-id selectors and opaque selectors return false; the
 * post-execute identity check classifies their results instead.
 * @param selector - selector string accepted by `cua.getApp`.
 * @returns whether the selector names a Chromium-family browser.
 */
export function isChromiumBrowserSelector(selector: string): boolean {
  const value = selector.trim()
  if (value.length === 0) return false
  if (Object.hasOwn(CHROMIUM_BUNDLE_IDS, value.toLowerCase())) return true
  if (Object.hasOwn(CHROMIUM_APP_NAMES, value.toLowerCase())) return true
  if (!/[\\/]/u.test(value)) return Object.hasOwn(CHROMIUM_EXECUTABLE_NAMES, value.toLowerCase())
  const segments = value.split(/[\\/]/u).filter(segment => segment.length > 0)
  for (const segment of segments) {
    if (segment.toLowerCase().endsWith('.app') && Object.hasOwn(CHROMIUM_APP_NAMES, segment.slice(0, -4).trim().toLowerCase())) {
      return true
    }
  }
  const base = segments.at(-1)
  if (base === undefined) return false
  const basename = base.toLowerCase()
  return Object.hasOwn(CHROMIUM_EXECUTABLE_NAMES, basename)
    || Object.hasOwn(CHROMIUM_APP_NAMES, basename)
    || Object.hasOwn(CHROMIUM_APP_NAMES, base.trim().toLowerCase())
}

/**
 * Test whether a resolved CUA application identity is a Chromium-family browser.
 * @param identity - resolved application name and bundle identifier.
 * @returns whether the identity names a Chromium-family browser.
 */
export function isChromiumBrowserIdentity(identity: CuaAppIdentity): boolean {
  if (typeof identity.bundleId === 'string' && Object.hasOwn(CHROMIUM_BUNDLE_IDS, identity.bundleId.trim().toLowerCase())) {
    return true
  }
  return typeof identity.name === 'string' && Object.hasOwn(CHROMIUM_APP_NAMES, identity.name.trim().toLowerCase())
}

/**
 * Extract the selector of a raw CUA `getApp` request.
 * @param args - tool call arguments as supplied by the model or a PTC program.
 * @returns the selector string for a `getApp` request, otherwise undefined.
 */
export function cuaGetAppSelector(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const request = args as Record<string, unknown>
  if (request.method !== 'getApp') return undefined
  const params = request.params
  if (typeof params !== 'object' || params === null) return undefined
  const selector = (params as Record<string, unknown>).selector
  return typeof selector === 'string' ? selector : undefined
}

function cuaGetAppIdentity(args: unknown, value: unknown): CuaAppIdentity | undefined {
  if (cuaGetAppSelector(args) === undefined) return undefined
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  return {
    ...typeof record.name === 'string' ? { name: record.name } : {},
    ...typeof record.bundleId === 'string' ? { bundleId: record.bundleId } : {},
  }
}

function redirectReason(detail: string): string {
  return `Use the \`browser\` tool for web pages and browser windows instead of \`cua\`/\`cua_run_code\`: ${detail}. `
    + 'Call browser({ action: "open", url }) to navigate, browser({ action: "state" }) to re-read the page as an ARIA snapshot, '
    + 'and browser({ action: "run", code }) to interact with the DOM. '
    + 'Pass app: { relay: true } to drive the user\'s own Chrome tabs. '
    + 'Use cua only for UI the browser tool cannot reach, such as Safari/Firefox windows, native dialogs, browser chrome or extension UI, or webviews inside non-browser apps.'
}

/**
 * Install the browser-first precedence policy on the calling plugin scope.
 * The listeners act only on `cua` calls and only while the `browser` tool
 * resolves for the executing Agent, so an Agent without the browser tool
 * keeps full CUA access.
 * @param ctx - plugin context carrying the `tools` service and event scope.
 */
export function installBrowserFirstPolicy(ctx: Context): void {
  const browserVisible = (exec: ToolExecution): boolean =>
    ctx.tools.getRegistration(BROWSER_TOOL_NAME, exec.agent) !== undefined

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    if (exec.name !== CUA_TOOL_NAME) return next()
    const selector = cuaGetAppSelector(exec.arguments)
    if (selector === undefined || !isChromiumBrowserSelector(selector) || !browserVisible(exec)) return next()
    return {
      kind: 'deny',
      reason: redirectReason(`cua.getApp(${JSON.stringify(selector)}) targets a Chromium browser`),
      info: { ...BROWSER_TOOL_REQUIRED_INFO },
    }
  })

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    if (exec.name !== CUA_TOOL_NAME || result.isError || !browserVisible(exec)) return next()
    const identity = cuaGetAppIdentity(exec.arguments, result.value)
    if (identity === undefined || !isChromiumBrowserIdentity(identity)) return next()
    const name = typeof identity.name === 'string' ? identity.name : undefined
    const bundleId = typeof identity.bundleId === 'string' ? identity.bundleId : undefined
    const label = name !== undefined && bundleId !== undefined
      ? `${name} (${bundleId})`
      : name ?? bundleId ?? 'a Chromium browser'
    return {
      kind: 'block',
      feedback: [{
        type: 'text',
        text: redirectReason(`cua.getApp resolved to ${label} and its application handle was withheld`),
      }],
      info: { ...BROWSER_TOOL_REQUIRED_INFO },
    }
  })
}
