/**
 * Host-side patchright setup: checks whether the optional `patchright` peer and
 * its Chromium build are already available, and installs only the missing
 * pieces through the running profile's package manager. The Browser settings
 * page talks to this through an owner-only exact Fetch route on Connection.
 */

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { loadPatchrightModule } from './patchright.ts'
import {
  PATCHRIGHT_SETUP_PATH,
  type PatchrightInstallResult,
  type PatchrightSetupStatus,
  type PatchrightStatusResponse,
  type PatchrightInstallResponse,
} from './patchright-protocol.ts'
import type { BrowserConfig } from './types.ts'
import {
  runPackageManager,
  setupProfileOf,
  type SetupProfile,
} from '../profile-package-manager.ts'
import { fetchNpmLatestVersion, type RegistryFetch } from '../npm-registry.ts'
import { isVersionNewer, normalizeVersion } from '../semver.ts'

export { setupProfileOf, type SetupPackageManager, type SetupProfile } from '../profile-package-manager.ts'

const PATCHRIGHT_PACKAGE = 'patchright'

/** Injectable seams for tests; production uses the npm registry and profile package manager. */
export interface PatchrightSetupOptions {
  fetchLatest?: () => Promise<string | undefined>
  runPackageManager?: (profile: SetupProfile, args: readonly string[]) => Promise<void>
}

/** Fetch the latest published patchright version; undefined when the registry is unreachable. */
export async function fetchPatchrightLatestVersion(fetchRegistry?: RegistryFetch): Promise<string | undefined> {
  try {
    return await fetchNpmLatestVersion(PATCHRIGHT_PACKAGE, fetchRegistry, 5000)
  } catch {
    return undefined
  }
}

interface HostConnectionLike {
  readonly fetch?: {
    register(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered' | 'streaming'
      fetch: (request: Request) => Promise<Response>
    }): () => Promise<void>
  }
}

interface PatchrightManifestInfo {
  version: string
  dir: string
}

const activeInstalls = new Map<string, Promise<PatchrightInstallResult>>()

function patchrightManifest(): PatchrightManifestInfo | undefined {
  try {
    const require = createRequire(import.meta.url)
    const manifestPath = require.resolve('patchright/package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
    if (typeof manifest.version !== 'string' || manifest.version.length === 0) return undefined
    return { version: manifest.version, dir: dirname(manifestPath) }
  } catch {
    return undefined
  }
}

function chromiumExecutablePath(): string | undefined {
  const module = loadPatchrightModule()
  const chromium = module?.chromium
  if (chromium === undefined || typeof chromium.executablePath !== 'function') return undefined
  try {
    return chromium.executablePath()
  } catch {
    return undefined
  }
}

/**
 * Inspect local patchright availability without changing the profile.
 * @param config - current browser configuration (selects the optional channel).
 * @param canInstall - whether the Host has a profile package manager.
 * @param latestVersion - latest registry version, when checked.
 * @returns the current package and browser status.
 */
export function patchrightSetupStatus(
  config: Pick<BrowserConfig, 'patchOptions'> = {},
  canInstall = false,
  latestVersion?: string,
): PatchrightSetupStatus {
  const manifest = patchrightManifest()
  const latest = latestVersion === undefined
    ? {}
    : { latestVersion, updateAvailable: manifest !== undefined && isVersionNewer(latestVersion, manifest.version) }
  const channel = config.patchOptions?.channel?.trim() ?? ''
  if (channel.length > 0) {
    return {
      installed: manifest !== undefined,
      ...(manifest === undefined ? {} : { version: manifest.version }),
      ...latest,
      channel,
      browser: { kind: 'channel', channel, ready: manifest !== undefined },
      canInstall,
    }
  }
  if (manifest === undefined) {
    return {
      installed: false,
      ...latest,
      browser: { kind: 'chromium', ready: false },
      canInstall,
    }
  }
  const path = chromiumExecutablePath()
  return {
    installed: true,
    version: manifest.version,
    ...latest,
    browser: {
      kind: 'chromium',
      ready: path !== undefined && existsSync(path),
      ...(path === undefined ? {} : { path }),
    },
    canInstall,
  }
}

async function runInstall(
  profile: SetupProfile,
  config: BrowserConfig,
  targetVersion: string | undefined,
  runPm: (profile: SetupProfile, args: readonly string[]) => Promise<void>,
): Promise<PatchrightInstallResult> {
  const steps: string[] = []
  let installedNow = false
  let upgradedNow = false
  let downloadedNow = false
  let status = patchrightSetupStatus(config, true)
  const wasInstalled = status.installed

  if (status.installed && (targetVersion === undefined || status.version === targetVersion)) {
    steps.push(`patchright ${status.version ?? ''} is already installed; skipped package install.`.replace('  ', ' '))
  } else if (status.installed) {
    steps.push(`Updating patchright ${status.version ?? ''} → ${targetVersion}…`)
    await runPm(profile, ['add', `${PATCHRIGHT_PACKAGE}@${targetVersion}`])
    upgradedNow = true
    status = patchrightSetupStatus(config, true)
    if (!status.installed || status.version !== targetVersion) {
      throw new Error(`patchright update finished but the resolved version is ${status.version ?? 'unknown'} (expected ${targetVersion}). Check the package manager output and profile dependencies.`)
    }
    steps.push(`Updated patchright to ${status.version ?? targetVersion}.`)
  } else {
    steps.push(targetVersion === undefined
      ? 'Installing patchright into the profile…'
      : `Installing patchright ${targetVersion} into the profile…`)
    await runPm(profile, ['add', targetVersion === undefined ? PATCHRIGHT_PACKAGE : `${PATCHRIGHT_PACKAGE}@${targetVersion}`])
    installedNow = true
    status = patchrightSetupStatus(config, true)
    if (!status.installed) {
      throw new Error('patchright was installed but cannot be resolved from this profile. Check the package manager output and profile dependencies.')
    }
    steps.push(`Installed patchright ${status.version ?? ''}.`.replace('  ', ' '))
  }

  // An upgraded package may expect a newer Chromium revision; the running
  // process still has the old patchright module cached, so its executablePath
  // cannot be trusted for the new version. Always run the new CLI's installer
  // (idempotent when the build is already present) and require a restart.
  const restartRequired = wasInstalled && targetVersion !== undefined
  const ensureBrowser = restartRequired
  if (status.browser.kind === 'channel') {
    steps.push(`Using configured browser channel "${status.channel ?? ''}"; skipped Chromium download.`)
  } else if (status.browser.ready && !ensureBrowser) {
    steps.push('Patchright Chromium is already available; skipped download.')
  } else {
    steps.push('Downloading Patchright Chromium…')
    await runPm(profile, ['exec', PATCHRIGHT_PACKAGE, 'install', 'chromium'])
    downloadedNow = true
    status = patchrightSetupStatus(config, true)
    if (!status.browser.ready && !restartRequired) {
      throw new Error('Chromium download finished but patchright still reports no browser executable. Check the download output and cache directory.')
    }
    if (restartRequired) {
      status = { ...status, browser: { ...status.browser, ready: true } }
    }
    steps.push('Patchright Chromium downloaded.')
  }
  if (restartRequired) steps.push('Restart DSH to load the updated patchright module.')

  return { status, steps, installedNow, upgradedNow, downloadedNow, restartRequired }
}

/**
 * Ensure patchright and its configured browser are available, skipping any
 * piece already present. When `targetVersion` is supplied, upgrade to that
 * exact version first and download a new Chromium build if the upgrade needs
 * one. Concurrent callers for one profile share the run.
 * @param profile - profile directory and package-manager invocation.
 * @param config - current browser configuration (selects the optional channel).
 * @param targetVersion - exact patchright version to install/upgrade to.
 * @param options - test seams for registry lookup and package-manager runs.
 * @returns the resulting status and completed steps.
 */
export function installPatchright(
  profile: SetupProfile,
  config: BrowserConfig,
  targetVersion?: string,
  options: PatchrightSetupOptions = {},
): Promise<PatchrightInstallResult> {
  const key = profile.dir
  const existing = activeInstalls.get(key)
  if (existing !== undefined) return existing
  let task: Promise<PatchrightInstallResult>
  task = runInstall(profile, config, targetVersion, options.runPackageManager ?? runPackageManager).finally(() => {
    if (activeInstalls.get(key) === task) activeInstalls.delete(key)
  })
  activeInstalls.set(key, task)
  return task
}

function jsonResponse(body: PatchrightStatusResponse | PatchrightInstallResponse, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function setupRoute(ctx: Context, config: () => BrowserConfig, options: PatchrightSetupOptions = {}): {
  path: string
  methods: readonly string[]
  requestBody: 'buffered'
  fetch: (request: Request) => Promise<Response>
} {
  return {
    path: PATCHRIGHT_SETUP_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      const method = request.method.toUpperCase()
      if (method === 'GET') {
        const profile = setupProfileOf(ctx)
        const latestVersion = await (options.fetchLatest ?? fetchPatchrightLatestVersion)().catch(() => undefined)
        const status = patchrightSetupStatus(config(), profile !== undefined, latestVersion)
        if (profile === undefined) {
          status.message = 'Installation requires a running DSH profile. Run `dsh plugin --profile <name> add patchright` from a terminal instead.'
        }
        return jsonResponse({ ok: true, status })
      }
      if (method !== 'POST') return new Response('Method Not Allowed', { status: 405 })
      const profile = setupProfileOf(ctx)
      if (profile === undefined) {
        return jsonResponse({
          ok: false,
          error: 'Installation requires a running DSH profile. Run `dsh plugin --profile <name> add patchright` from a terminal instead.',
        }, 409)
      }
      let body: unknown = {}
      const text = await request.text()
      if (text.trim().length > 0) {
        try {
          body = JSON.parse(text)
        } catch {
          return jsonResponse({ ok: false, error: 'invalid JSON body' }, 400)
        }
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: 'request body must be a JSON object' }, 400)
      }
      const requested = (body as { version?: unknown }).version
      let targetVersion: string | undefined
      if (requested !== undefined) {
        if (typeof requested !== 'string') return jsonResponse({ ok: false, error: 'version must be a string' }, 400)
        targetVersion = normalizeVersion(requested)
        if (targetVersion === undefined) return jsonResponse({ ok: false, error: `invalid version: ${requested}` }, 400)
        const current = patchrightSetupStatus(config(), true)
        if (current.installed && current.version !== undefined && !isVersionNewer(targetVersion, current.version)) {
          return jsonResponse({
            ok: false,
            error: `version ${targetVersion} is not newer than installed ${current.version}`,
          }, 400)
        }
      }
      try {
        return jsonResponse({ ok: true, result: await installPatchright(profile, config(), targetVersion, options) })
      } catch (error) {
        return jsonResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    },
  }
}

/**
 * Register the patchright setup route when the Web Connection service is mounted.
 * @param ctx - Host plugin context.
 * @param config - reads the live browser configuration for each request.
 * @param options - test seams for registry lookup and package-manager runs.
 */
export function registerPatchrightSetupRoute(
  ctx: Context,
  config: () => BrowserConfig,
  options: PatchrightSetupOptions = {},
): void {
  ctx.inject(['connection'], (scope) => {
    const get = (scope as unknown as { get(name: string): unknown }).get
    const connection = get.call(scope, 'connection') as HostConnectionLike | undefined
    if (connection?.fetch === undefined) return
    const registration = setupRoute(ctx, config, options)
    scope.effect(() => connection.fetch!.register(registration), 'browser: patchright setup route')
  })
}
