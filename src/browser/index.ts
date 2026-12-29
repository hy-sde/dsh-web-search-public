/**
 * Agentic browser for the DeepSeek Harness: `ctx.browser`, a host-plane
 * browser service (launch with stealth, CDP-attach, and local relay over the
 * user's own tabs via the companion Chrome extension) that the browser tool
 * in the tool-browser row resolves.
 *
 * Port of omp (oh-my-pi)'s browser tool — with stealth + relay/CDP-attach
 * (see LICENSE). The service holds no durable state and
 * owns its browser process(es) per session, so it mounts in the base bundle
 * alongside `ctx.git` / `ctx.memory`; the model-facing tools resolve it from
 * a preset row. The plugin also registers a management settings page for its
 * live configuration fields.
 * @module @hy-sde-org/dsh-web-search-public/browser
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
// Type-only: the Loader's `loader/volatile-update` event for live Config edits.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import { BrowserService, DEFAULT_TIMEOUT_MS, normalizeBrowserConfig } from './service.ts'
import { DEFAULT_VIEWPORT } from './stealth.ts'
import { DEFAULT_RELAY_URL } from './relay/kind.ts'
import { registerPatchrightSetupRoute } from './patchright-setup.ts'
import type { BrowserConfig } from './types.ts'

export * from './types.ts'
export * from './aria.ts'
export * from './stealth.ts'
export * from './patchright.ts'
export * from './patchright-protocol.ts'
export * from './patchright-setup.ts'
export * from './service.ts'
export * from './relay/kind.ts'
export * from './relay/protocol.ts'
export * from './relay/probe.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The browser service: tabs over launch/CDP-attach/relay backends. */
    browser: BrowserService
  }
}

export { BrowserService } from './service.ts'

/** Plugin config. Every field is a live `Volatile` reference so the Host settings form can edit it without restarting the plugin. */
export interface Config {
  /** Resolvable browser executable path; empty lets Playwright find one. */
  readonly browserPath: Volatile<string>
  /** Prefer the patchright backend (`app.patch`) when no path/cdp_url/relay is requested. */
  readonly usePatch: Volatile<boolean>
  /** patchright launch options (proxy / channel passthrough). */
  readonly patchOptions: {
    readonly proxy: Volatile<string>
    readonly channel: Volatile<string>
  }
  /** Headless mode for launched browsers (default true). */
  readonly headless: Volatile<boolean>
  /** Default viewport for launched browsers. */
  readonly viewport: {
    readonly width: Volatile<number>
    readonly height: Volatile<number>
    readonly deviceScaleFactor: Volatile<number>
  }
  /** Relay endpoint (default `http://127.0.0.1:9224`). */
  readonly relayUrl: Volatile<string>
  /** Token the extension must present at `ws://…/ext?token=` (empty = open). */
  readonly relayToken: Volatile<string>
  /** Timeout in ms applied to navigation calls (default 30_000). */
  readonly timeoutMs: Volatile<number>
}

/** Live configuration schema exposed to the Host settings form and Loader. */
export const Config = z.object({
  browserPath: z.string().default('').volatile(),
  usePatch: z.boolean().default(false).volatile(),
  patchOptions: z.object({
    proxy: z.string().default('').volatile(),
    channel: z.string().default('').volatile(),
  }).default({}),
  headless: z.boolean().default(true).volatile(),
  viewport: z.object({
    width: z.number().step(1).min(1).default(DEFAULT_VIEWPORT.width).volatile(),
    height: z.number().step(1).min(1).default(DEFAULT_VIEWPORT.height).volatile(),
    deviceScaleFactor: z.number().min(0.1).default(DEFAULT_VIEWPORT.deviceScaleFactor).volatile(),
  }).default({}),
  relayUrl: z.string().default(DEFAULT_RELAY_URL).volatile(),
  relayToken: z.string().default('').volatile(),
  timeoutMs: z.number().step(1).min(1000).default(DEFAULT_TIMEOUT_MS).volatile(),
})

/** Read a field whether the Loader passed a volatile reference or a plain value (direct test/API calls). */
function readVolatile<T>(value: unknown): T {
  if (typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function') {
    return (value as { get(): T }).get()
  }
  return value as T
}

/** Read and validate the current value of every config reference into the service's plain shape. */
export function readBrowserConfig(config: Config): BrowserConfig {
  const browserPath = (readVolatile<string | undefined>(config.browserPath) ?? '').trim()
  const usePatch = readVolatile<boolean | undefined>(config.usePatch) ?? false
  const patchOptionsRaw = readVolatile<Record<string, unknown> | undefined>(config.patchOptions) ?? {}
  const proxy = (readVolatile<string | undefined>(patchOptionsRaw.proxy) ?? '').trim()
  const channel = (readVolatile<string | undefined>(patchOptionsRaw.channel) ?? '').trim()
  const headless = readVolatile<boolean | undefined>(config.headless) ?? true
  const viewportRaw = readVolatile<Record<string, unknown> | undefined>(config.viewport) ?? {}
  const width = readVolatile<number | undefined>(viewportRaw.width) ?? DEFAULT_VIEWPORT.width
  const height = readVolatile<number | undefined>(viewportRaw.height) ?? DEFAULT_VIEWPORT.height
  const deviceScaleFactor = readVolatile<number | undefined>(viewportRaw.deviceScaleFactor) ?? DEFAULT_VIEWPORT.deviceScaleFactor
  const relayUrlInput = (readVolatile<string | undefined>(config.relayUrl) ?? '').trim()
  const relayToken = readVolatile<string | undefined>(config.relayToken) ?? ''
  const timeoutMs = readVolatile<number | undefined>(config.timeoutMs) ?? DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) {
    throw new Error('browser: timeoutMs must be an integer of at least 1000')
  }
  const relayUrl = relayUrlInput.length > 0 ? relayUrlInput : DEFAULT_RELAY_URL
  try {
    const parsed = new URL(relayUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
  } catch {
    throw new Error('browser: relayUrl must be a valid http(s) URL')
  }
  return normalizeBrowserConfig({
    ...(browserPath.length > 0 ? { browserPath } : {}),
    usePatch,
    ...(proxy.length > 0 || channel.length > 0
      ? { patchOptions: { ...(proxy.length > 0 ? { proxy } : {}), ...(channel.length > 0 ? { channel } : {}) } }
      : {}),
    headless,
    viewport: { width, height, deviceScaleFactor },
    relayUrl,
    ...(relayToken.length > 0 ? { relayToken } : {}),
    timeoutMs,
  })
}

interface ConfigurableSettings {
  configure(presentation: { auto?: boolean }, owner: unknown): () => void
}

function isConfigurableSettings(value: unknown): value is ConfigurableSettings {
  return typeof value === 'object'
    && value !== null
    && 'configure' in value
    && typeof value.configure === 'function'
}

/** Tell the Host a dedicated configuration page renders this plugin's volatile fields. */
function configureSettingsPresentation(ctx: Context): void {
  ctx.inject(['settings'], (scope) => {
    const settings = scope.get('settings')
    if (!isConfigurableSettings(settings)) return
    scope.effect(() => settings.configure({ auto: false }, ctx.fiber), 'browser: settings presentation')
  })
}

/**
 * Register `ctx.browser` and wire live configuration updates from the Host
 * settings form. Browser processes are shared across sessions within one
 * process so tabs survive; the service is disposed with its owning context.
 * @param ctx - the host-plane plugin context.
 * @param config - service configuration (volatile fields from the Loader schema).
 */
export function apply(ctx: Context, config?: Config): void {
  configureSettingsPresentation(ctx)
  const effective = config ?? (Config({}) as unknown as Config)
  let current = readBrowserConfig(effective)
  const service = new BrowserService(ctx, current)

  ctx.on('loader/volatile-update', () => {
    let next: BrowserConfig
    try {
      next = readBrowserConfig(effective)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`browser: ignored invalid live configuration: ${message}`)
      return
    }
    current = next
    service.reconfigure(next)
  })

  registerPatchrightSetupRoute(ctx, () => current)
  ctx.effect(() => () => service.stop(), 'browser: stop browser service')
}

/** Cordis plugin name for loader diagnostics. */
export const name = 'browser'

export default { name, apply, Config }
