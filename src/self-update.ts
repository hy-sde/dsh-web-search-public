/**
 * Self-update for `@hy-sde-org/dsh-web-search-public` inside a running DSH
 * profile. The settings page talks to an owner-only exact Fetch route on
 * Connection; the Host prefers DSH's own `pluginManager.listVersions` /
 * `pluginManager.updateBundle` (which handles registry lookup, compatibility,
 * rollback, and HMR) and falls back to the profile's package manager on older
 * DSH builds that do not expose those methods.
 * @module @hy-sde-org/dsh-web-search-public/self-update
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  runPackageManager,
  setupProfileOf,
  type SetupProfile,
} from './profile-package-manager.ts'
import { fetchNpmPackument } from './npm-registry.ts'
import { compareSemver, isPrereleaseVersion, isVersionNewer, normalizeVersion } from './semver.ts'
import {
  UPDATE_PACKAGE_NAME,
  UPDATE_PATH,
  type PluginUpdateCheckResponse,
  type PluginUpdateInstallResponse,
  type PluginUpdateInstallResult,
  type PluginUpdateMode,
  type PluginUpdateStatus,
  type PluginUpdateStatusResponse,
  type PluginUpdateVersion,
} from './update-protocol.ts'

/** Version of the module currently loaded in this process. */
export const CURRENT_VERSION = readCurrentVersion()

/** Structural view of DSH's pluginManager service (feature-detected at runtime). */
interface PluginManagerLike {
  listVersions(name: string, options?: { registry?: string | null }, signal?: AbortSignal): Promise<PluginVersionListLike>
  updateBundle(name: string, version: string, options?: { registry?: string | null }): Promise<PluginUpdateResultLike>
}

interface PluginVersionLike {
  version: string
  publishedAt?: string
  tags: readonly string[]
  prerelease: boolean
  deprecated?: string
  bundle: boolean
  incompatible?: {
    name: string
    version: string
    runtimeVersion: string
    requirements: Record<string, string>
  }
}

type PluginVersionListLike =
  | {
    status: 'listed'
    installed: string
    registry: string | null
    attempts: readonly unknown[]
    versions: readonly PluginVersionLike[]
    omitted: number
  }
  | {
    status: 'refused'
    problem: string
    reason: string
    attempts: readonly unknown[]
  }

interface PluginUpdateResultLike {
  from: string
  to: string
  step: 'check' | 'remove' | 'install'
  result: {
    changed: boolean
    application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
    stage: 'install' | 'enable' | 'remove'
    target: string
    error?: { code?: string; diagnostic?: string }
  }
  restore?: unknown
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

interface Packument {
  'dist-tags'?: Record<string, unknown>
  versions?: Record<string, unknown>
  time?: Record<string, unknown>
}

/** Injectable seams for tests; production uses the Host services and global fetch. */
export interface PluginUpdaterOptions {
  packageName?: string
  currentVersion?: string
  fetchRegistry?: (url: string, init?: RequestInit) => Promise<Response>
  runPackageManager?: (profile: SetupProfile, args: readonly string[]) => Promise<void>
}

function readCurrentVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version.length > 0 ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function readInstalledVersion(profileDir: string, packageName: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'node_modules', ...packageName.split('/'), 'package.json'), 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version.length > 0 ? manifest.version : undefined
  } catch {
    return undefined
  }
}

function readProfileDependencySpec(profileDir: string, packageName: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> }
    const spec = manifest.dependencies?.[packageName]
    return typeof spec === 'string' ? spec : undefined
  } catch {
    return undefined
  }
}

function isRegistrySpec(spec: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(spec)
}

function pickLatest(versions: readonly PluginUpdateVersion[]): string | undefined {
  return [...versions]
    .filter(version => version.bundle && version.incompatible === undefined && version.deprecated === undefined)
    .sort((a, b) => compareSemver(b.version, a.version))[0]?.version
}

function mapVersion(version: PluginVersionLike): PluginUpdateVersion {
  return {
    version: version.version,
    tags: [...version.tags],
    prerelease: version.prerelease,
    ...(version.publishedAt !== undefined ? { publishedAt: version.publishedAt } : {}),
    ...(version.deprecated !== undefined ? { deprecated: version.deprecated } : {}),
    bundle: version.bundle,
    ...(version.incompatible !== undefined ? { incompatible: version.incompatible } : {}),
  }
}

function parsePackument(raw: unknown): Packument {
  if (typeof raw !== 'object' || raw === null) throw new Error('registry returned an invalid package document')
  return raw as Packument
}

function versionsFromPackument(packument: Packument, installed: string): PluginUpdateVersion[] {
  const tags = new Map<string, string[]>()
  if (typeof packument['dist-tags'] === 'object' && packument['dist-tags'] !== null) {
    for (const [tag, value] of Object.entries(packument['dist-tags'])) {
      if (typeof value !== 'string') continue
      const list = tags.get(value) ?? []
      list.push(tag)
      tags.set(value, list)
    }
  }
  const manifests = typeof packument.versions === 'object' && packument.versions !== null ? packument.versions : {}
  const published = typeof packument.time === 'object' && packument.time !== null ? packument.time : {}
  return Object.keys(manifests)
    .filter(version => isVersionNewer(version, installed))
    .sort((a, b) => compareSemver(b, a))
    .slice(0, 20)
    .map((version) => {
      const manifest = manifests[version]
      const record = typeof manifest === 'object' && manifest !== null ? manifest as { deprecated?: unknown; dsh?: { bundle?: unknown } } : undefined
      const deprecated = typeof record?.deprecated === 'string' && record.deprecated.length > 0 ? record.deprecated : undefined
      const publishedAt = typeof published[version] === 'string' ? published[version] as string : undefined
      return {
        version,
        tags: tags.get(version) ?? [],
        prerelease: isPrereleaseVersion(version),
        ...(publishedAt !== undefined ? { publishedAt } : {}),
        ...(deprecated !== undefined ? { deprecated } : {}),
        bundle: record === undefined ? true : Boolean(record.dsh?.bundle),
      }
    })
}

/** Host-side self-update state and actions for one running profile. */
export class PluginUpdater {
  private readonly ctx: Context
  private readonly packageName: string
  private readonly currentVersion: string
  private readonly fetchRegistry: (url: string, init?: RequestInit) => Promise<Response>
  private readonly runPackageManager: (profile: SetupProfile, args: readonly string[]) => Promise<void>
  private versions: PluginUpdateVersion[] = []
  private latest: string | undefined
  private lastCheckAt: number | undefined
  private checking = false
  private updating = false
  private message: string | undefined

  constructor(ctx: Context, options: PluginUpdaterOptions = {}) {
    this.ctx = ctx
    this.packageName = options.packageName ?? UPDATE_PACKAGE_NAME
    this.currentVersion = options.currentVersion ?? CURRENT_VERSION
    this.fetchRegistry = options.fetchRegistry ?? ((url, init) => fetch(url, init))
    this.runPackageManager = options.runPackageManager ?? runPackageManager
  }

  private pluginManager(): PluginManagerLike | undefined {
    const get = (this.ctx as unknown as { get(name: string): unknown }).get
    const value = get.call(this.ctx, 'pluginManager')
    if (typeof value !== 'object' || value === null) return undefined
    const candidate = value as Partial<PluginManagerLike>
    if (typeof candidate.listVersions !== 'function' || typeof candidate.updateBundle !== 'function') return undefined
    return candidate as PluginManagerLike
  }

  private profile(): SetupProfile | undefined {
    return setupProfileOf(this.ctx)
  }

  private mode(): PluginUpdateMode {
    if (this.pluginManager() !== undefined) return 'plugin-manager'
    return this.profile() !== undefined ? 'package-manager' : 'none'
  }

  private installedVersion(profile: SetupProfile | undefined): string {
    if (profile === undefined) return this.currentVersion
    return readInstalledVersion(profile.dir, this.packageName) ?? this.currentVersion
  }

  /** Read the cached status without touching the network. */
  status(): PluginUpdateStatus {
    const profile = this.profile()
    const installedVersion = this.installedVersion(profile)
    const mode = this.mode()
    return {
      packageName: this.packageName,
      runningVersion: this.currentVersion,
      installedVersion,
      restartRequired: installedVersion !== this.currentVersion,
      canUpdate: mode !== 'none',
      mode,
      versions: [...this.versions],
      ...(this.latest !== undefined ? { latest: this.latest } : {}),
      ...(this.lastCheckAt !== undefined ? { lastCheckAt: this.lastCheckAt } : {}),
      checking: this.checking,
      updating: this.updating,
      ...(this.message !== undefined ? { message: this.message } : {}),
    }
  }

  /** Check the registry for newer versions without installing anything. */
  async check(): Promise<PluginUpdateCheckResponse> {
    if (this.checking) return { ok: true, already: true, status: this.status() }
    if (this.updating) return { ok: false, error: 'an update is already in progress', status: this.status() }
    const profile = this.profile()
    if (profile === undefined) {
      const error = 'Plugin updates require a running DSH profile.'
      this.message = error
      return { ok: false, error, status: this.status() }
    }
    this.checking = true
    this.message = undefined
    let outcome: PluginUpdateCheckResponse
    try {
      const installed = this.installedVersion(profile)
      const manager = this.pluginManager()
      if (manager !== undefined) {
        const result = await manager.listVersions(this.packageName)
        if (result.status === 'refused') {
          this.versions = []
          this.latest = undefined
          this.lastCheckAt = Date.now()
          this.message = result.reason
          outcome = { ok: false, error: result.reason }
        } else {
          this.versions = result.versions.map(mapVersion)
          this.latest = pickLatest(this.versions)
          this.lastCheckAt = Date.now()
          if (this.versions.length === 0) this.message = `You are running the newest published version (${installed}).`
          else if (this.latest === undefined) this.message = 'Newer versions exist, but none is compatible with this DSH version.'
          outcome = { ok: true, status: this.status() }
        }
      } else {
        const versions = await this.fetchRegistryVersions(installed)
        this.versions = versions
        this.latest = pickLatest(versions)
        this.lastCheckAt = Date.now()
        if (versions.length === 0) this.message = `You are running the newest published version (${installed}).`
        else if (this.latest === undefined) this.message = 'Newer versions exist, but none is compatible with this DSH version.'
        outcome = { ok: true, status: this.status() }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.message = message
      outcome = { ok: false, error: message }
    } finally {
      this.checking = false
    }
    return { ...outcome, status: this.status() }
  }

  /** Install one newer version through pluginManager or the profile package manager. */
  async install(versionInput: string): Promise<PluginUpdateInstallResponse> {
    if (this.updating) return { ok: true, already: true }
    if (this.checking) return { ok: false, error: 'a version check is in progress' }
    const version = normalizeVersion(versionInput)
    if (version === undefined) return { ok: false, error: `invalid version: ${versionInput}` }
    const profile = this.profile()
    if (profile === undefined) return { ok: false, error: 'Plugin updates require a running DSH profile.' }
    const installed = this.installedVersion(profile)
    if (!isVersionNewer(version, installed)) {
      return { ok: false, error: `version ${version} is not newer than installed ${installed}` }
    }
    this.updating = true
    this.message = undefined
    let outcome: PluginUpdateInstallResponse
    try {
      const manager = this.pluginManager()
      if (manager !== undefined) {
        const result = await manager.updateBundle(this.packageName, version)
        const application = result.result.application
        const restartRequired = application === 'restart-required'
        const error = result.result.error?.diagnostic ?? result.result.error?.code
        const message = application === 'applied'
          ? `Updated to v${version}.`
          : application === 'restart-required'
            ? `Updated to v${version}; restart DSH to finish.`
            : application === 'overridden'
              ? `Updated to v${version}; another configuration overrides it.`
              : `Update to v${version} ${application === 'cancelled' ? 'was cancelled' : 'failed'}${error !== undefined ? `: ${error}` : '.'}`
        const installResult: PluginUpdateInstallResult = {
          from: result.from,
          to: result.to,
          application,
          restartRequired,
          message,
          ...(error !== undefined ? { error } : {}),
        }
        this.message = message
        if (application === 'failed' || application === 'cancelled') {
          outcome = { ok: false, error: message, result: installResult }
        } else {
          outcome = { ok: true, result: installResult }
          this.versions = []
          this.latest = undefined
          this.lastCheckAt = undefined
        }
      } else {
        const spec = readProfileDependencySpec(profile.dir, this.packageName)
        if (spec !== undefined && !isRegistrySpec(spec)) {
          const error = `Installed from a local source (${spec}); update through your package manager instead.`
          this.message = error
          outcome = { ok: false, error }
        } else {
          await this.runPackageManager(profile, ['add', `${this.packageName}@${version}`, '--save-exact'])
          const after = readInstalledVersion(profile.dir, this.packageName)
          if (after !== version) {
            const error = `Package manager finished but installed version is ${after ?? 'unknown'} (expected ${version}).`
            this.message = error
            outcome = { ok: false, error }
          } else {
            const message = `Updated to v${version}; restart DSH to finish.`
            this.message = message
            outcome = {
              ok: true,
              result: {
                from: installed,
                to: version,
                application: 'restart-required',
                restartRequired: true,
                message,
              },
            }
            this.versions = []
            this.latest = undefined
            this.lastCheckAt = undefined
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.message = message
      outcome = { ok: false, error: message }
    } finally {
      this.updating = false
    }
    return outcome
  }

  private async fetchRegistryVersions(installed: string): Promise<PluginUpdateVersion[]> {
    const raw = await fetchNpmPackument(this.packageName, this.fetchRegistry)
    return versionsFromPackument(parsePackument(raw), installed)
  }
}

function jsonResponse(body: PluginUpdateStatusResponse | PluginUpdateCheckResponse | PluginUpdateInstallResponse, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function updateRoute(updater: PluginUpdater): {
  path: string
  methods: readonly string[]
  requestBody: 'buffered'
  fetch: (request: Request) => Promise<Response>
} {
  return {
    path: UPDATE_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      const method = request.method.toUpperCase()
      if (method === 'GET') return jsonResponse({ ok: true, status: updater.status() })
      if (method !== 'POST') return new Response('Method Not Allowed', { status: 405 })
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return jsonResponse({ ok: false, error: 'invalid JSON body' }, 400)
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: 'request body must be a JSON object' }, 400)
      }
      const action = (body as { action?: unknown }).action
      if (action === 'check') return jsonResponse(await updater.check())
      if (action === 'install') {
        const version = (body as { version?: unknown }).version
        if (typeof version !== 'string' || version.length === 0) {
          return jsonResponse({ ok: false, error: 'install requires a version string' }, 400)
        }
        return jsonResponse(await updater.install(version))
      }
      return jsonResponse({ ok: false, error: 'unknown action' }, 400)
    },
  }
}

/**
 * Register the owner-only update route when the Web Connection service is mounted.
 * @param ctx - Host plugin context.
 * @param updater - optional updater instance (tests); defaults to one bound to `ctx`.
 */
export function registerUpdateRoute(ctx: Context, updater: PluginUpdater = new PluginUpdater(ctx)): void {
  ctx.inject(['connection'], (scope) => {
    const get = (scope as unknown as { get(name: string): unknown }).get
    const connection = get.call(scope, 'connection') as HostConnectionLike | undefined
    if (connection?.fetch === undefined) return
    const registration = updateRoute(updater)
    scope.effect(() => connection.fetch!.register(registration), 'web-search-public: update route')
  })
}
