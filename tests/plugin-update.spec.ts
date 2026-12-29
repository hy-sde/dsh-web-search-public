/**
 * Plugin self-update tests: semver ordering, pluginManager-backed checks and
 * installs, package-manager fallback, local-pin refusal, the owner-only route
 * contract, and the client helper URLs/bodies.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PluginUpdater,
  registerUpdateRoute,
} from '../src/self-update.ts'
import { compareSemver, isVersionNewer } from '../src/semver.ts'
import {
  UPDATE_PACKAGE_NAME,
  UPDATE_PATH,
  type PluginUpdateCheckResponse,
  type PluginUpdateInstallResponse,
  type PluginUpdateStatusResponse,
} from '../src/update-protocol.ts'
import {
  checkPluginUpdates,
  fetchPluginUpdateStatus,
  installPluginUpdate,
} from '../src/client/plugin-update.ts'

interface RegisteredRoute {
  path: string
  methods: readonly string[]
  requestBody: 'buffered' | 'streaming'
  fetch(request: Request): Promise<Response>
}

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeProfile(installedVersion: string, dependencySpec = `^${installedVersion}`): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wsp-update-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'test-profile',
    dependencies: { [UPDATE_PACKAGE_NAME]: dependencySpec },
  }, null, 2))
  const packageDir = join(dir, 'node_modules', ...UPDATE_PACKAGE_NAME.split('/'))
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: UPDATE_PACKAGE_NAME, version: installedVersion }))
  return dir
}

function withContext(options: { profileDir?: string; pluginManager?: unknown } = {}) {
  const ctx = new Context()
  const routes = new Map<string, RegisteredRoute>()
  const provide = (name: string, value: unknown): void => {
    (ctx as unknown as { provide(name: string, value: unknown): void }).provide(name, value)
  }
  if (options.profileDir !== undefined) provide('profileContext', { dir: options.profileDir })
  if (options.pluginManager !== undefined) provide('pluginManager', options.pluginManager)
  provide('connection', {
    fetch: {
      register(route: RegisteredRoute) {
        routes.set(route.path, route)
        return async () => { routes.delete(route.path) }
      },
    },
  })
  return { ctx, routes }
}

function listed(versions: unknown[]) {
  return {
    status: 'listed' as const,
    installed: '0.4.0-alpha.3',
    registry: null,
    attempts: [],
    versions,
    omitted: 0,
  }
}

function version(version: string, extra: Record<string, unknown> = {}) {
  return {
    version,
    tags: [],
    prerelease: version.includes('-'),
    bundle: true,
    ...extra,
  }
}

function updateResult(application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled', diagnostic?: string) {
  return {
    from: '0.4.0-alpha.3',
    to: '0.4.0-alpha.4',
    step: 'install' as const,
    result: {
      changed: application === 'applied' || application === 'restart-required',
      application,
      stage: 'install' as const,
      target: `${UPDATE_PACKAGE_NAME}@0.4.0-alpha.4`,
      ...(diagnostic === undefined ? {} : { error: { code: 'operation-error', diagnostic } }),
    },
  }
}

describe('semver ordering', () => {
  it('orders releases and prereleases correctly', () => {
    expect(compareSemver('0.4.0', '0.4.0-alpha.4')).toBe(1)
    expect(compareSemver('0.4.0-alpha.4', '0.4.0-alpha.3')).toBe(1)
    expect(compareSemver('0.4.0-alpha.3', '0.3.0-rc.4.3')).toBe(1)
    expect(compareSemver('0.4.0-alpha.10', '0.4.0-alpha.2')).toBe(1)
    expect(compareSemver('0.4.0-alpha.3', '0.4.0-alpha.3')).toBe(0)
    expect(isVersionNewer('0.4.0-alpha.4', '0.4.0-alpha.3')).toBe(true)
    expect(isVersionNewer('0.4.0-alpha.3', '0.4.0-alpha.4')).toBe(false)
    expect(isVersionNewer('not-a-version', '0.4.0-alpha.3')).toBe(false)
  })
})

describe('PluginUpdater with pluginManager', () => {
  it('lists newer versions and picks the newest compatible non-deprecated one', async () => {
    const profileDir = makeProfile('0.4.0-alpha.3')
    const listVersions = vi.fn(async () => listed([
      version('0.4.0-alpha.7', { bundle: false }),
      version('0.4.0-alpha.6', { deprecated: 'broken' }),
      version('0.4.0-alpha.5', { incompatible: { name: UPDATE_PACKAGE_NAME, version: '0.4.0-alpha.5', runtimeVersion: '0.4.0-alpha.1', requirements: { 'engines.dsh': '>=0.5.0' } } }),
      version('0.4.0-alpha.4', { tags: ['latest'] }),
    ]))
    const updateBundle = vi.fn()
    const { ctx } = withContext({ profileDir, pluginManager: { listVersions, updateBundle } })
    try {
      const updater = new PluginUpdater(ctx, { currentVersion: '0.4.0-alpha.3' })
      const response = await updater.check()
      expect(response.ok).toBe(true)
      expect(listVersions).toHaveBeenCalledWith(UPDATE_PACKAGE_NAME)
      expect(response.status).toMatchObject({
        runningVersion: '0.4.0-alpha.3',
        installedVersion: '0.4.0-alpha.3',
        restartRequired: false,
        canUpdate: true,
        mode: 'plugin-manager',
        latest: '0.4.0-alpha.4',
      })
      expect(response.status?.versions.map(item => item.version)).toEqual([
        '0.4.0-alpha.7',
        '0.4.0-alpha.6',
        '0.4.0-alpha.5',
        '0.4.0-alpha.4',
      ])
      expect(response.status?.lastCheckAt).toEqual(expect.any(Number))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports a refused version listing without throwing', async () => {
    const profileDir = makeProfile('0.4.0-alpha.3', 'file:/tmp/local.tgz')
    const listVersions = vi.fn(async () => ({
      status: 'refused' as const,
      problem: 'not-updatable',
      reason: 'installed from a local path',
      attempts: [],
    }))
    const { ctx } = withContext({ profileDir, pluginManager: { listVersions, updateBundle: vi.fn() } })
    try {
      const updater = new PluginUpdater(ctx, { currentVersion: '0.4.0-alpha.3' })
      const response = await updater.check()
      expect(response).toMatchObject({
        ok: false,
        error: 'installed from a local path',
        status: { versions: [], canUpdate: true, mode: 'plugin-manager' },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('installs through pluginManager and reports applied, restart-required, and failed outcomes', async () => {
    const profileDir = makeProfile('0.4.0-alpha.3')
    const updateBundle = vi.fn()
      .mockResolvedValueOnce(updateResult('applied'))
      .mockResolvedValueOnce(updateResult('restart-required'))
      .mockResolvedValueOnce(updateResult('failed', 'pnpm failed'))
    const { ctx } = withContext({ profileDir, pluginManager: { listVersions: vi.fn(), updateBundle } })
    try {
      const updater = new PluginUpdater(ctx, { currentVersion: '0.4.0-alpha.3' })
      const applied = await updater.install('0.4.0-alpha.4')
      expect(applied).toMatchObject({
        ok: true,
        result: { from: '0.4.0-alpha.3', to: '0.4.0-alpha.4', application: 'applied', restartRequired: false },
      })
      expect(updateBundle).toHaveBeenNthCalledWith(1, UPDATE_PACKAGE_NAME, '0.4.0-alpha.4')

      const restart = await updater.install('v0.4.0-alpha.4')
      expect(restart).toMatchObject({
        ok: true,
        result: { application: 'restart-required', restartRequired: true, message: expect.stringContaining('restart DSH') },
      })

      const failed = await updater.install('0.4.0-alpha.4')
      expect(failed).toMatchObject({
        ok: false,
        error: expect.stringContaining('pnpm failed'),
        result: { application: 'failed', error: 'pnpm failed' },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects invalid, equal, and older versions before calling pluginManager', async () => {
    const profileDir = makeProfile('0.4.0-alpha.3')
    const updateBundle = vi.fn()
    const { ctx } = withContext({ profileDir, pluginManager: { listVersions: vi.fn(), updateBundle } })
    try {
      const updater = new PluginUpdater(ctx, { currentVersion: '0.4.0-alpha.3' })
      await expect(updater.install('not-a-version')).resolves.toMatchObject({ ok: false, error: expect.stringContaining('invalid version') })
      await expect(updater.install('0.4.0-alpha.3')).resolves.toMatchObject({ ok: false, error: expect.stringContaining('not newer') })
      await expect(updater.install('0.3.0-rc.4.3')).resolves.toMatchObject({ ok: false, error: expect.stringContaining('not newer') })
      expect(updateBundle).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('PluginUpdater package-manager fallback', () => {
  it('checks the npm registry and installs through the profile package manager', async () => {
    const profileDir = makeProfile('0.4.0-alpha.3')
    const fetchRegistry = vi.fn(async () => new Response(JSON.stringify({
      'dist-tags': { latest: '0.4.0-alpha.4' },
      versions: {
        '0.4.0-alpha.3': { dsh: { bundle: { patch: './cordis.patch.yml' } } },
        '0.4.0-alpha.4': { dsh: { bundle: { patch: './cordis.patch.yml' } } },
        '0.4.0-alpha.5': { dsh: { bundle: { patch: './cordis.patch.yml' } }, deprecated: 'broken' },
      },
      time: { '0.4.0-alpha.4': '2026-12-28T00:00:00.000Z' },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const runPackageManager = vi.fn(async (_profile, args) => {
      expect(args).toEqual(['add', `${UPDATE_PACKAGE_NAME}@0.4.0-alpha.4`, '--save-exact'])
      const packageDir = join(profileDir, 'node_modules', ...UPDATE_PACKAGE_NAME.split('/'))
      writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: UPDATE_PACKAGE_NAME, version: '0.4.0-alpha.4' }))
    })
    const { ctx } = withContext({ profileDir })
    try {
      const updater = new PluginUpdater(ctx, {
        currentVersion: '0.4.0-alpha.3',
        fetchRegistry,
        runPackageManager,
      })
      const checked = await updater.check()
      expect(checked).toMatchObject({
        ok: true,
        status: { mode: 'package-manager', latest: '0.4.0-alpha.4', versions: expect.arrayContaining([
          expect.objectContaining({ version: '0.4.0-alpha.4', tags: ['latest'] }),
          expect.objectContaining({ version: '0.4.0-alpha.5', deprecated: 'broken' }),
        ]) },
      })
      expect(fetchRegistry).toHaveBeenCalledWith(
        'https://registry.npmjs.org/@hy-sde-org%2Fdsh-web-search-public',
        expect.objectContaining({ headers: { accept: 'application/json' } }),
      )

      const installed = await updater.install('0.4.0-alpha.4')
      expect(installed).toMatchObject({
        ok: true,
        result: { application: 'restart-required', restartRequired: true, to: '0.4.0-alpha.4' },
      })
      expect(runPackageManager).toHaveBeenCalledTimes(1)
      expect(updater.status()).toMatchObject({ installedVersion: '0.4.0-alpha.4', restartRequired: true })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses to overwrite a local dependency pin', async () => {
    const profileDir = makeProfile('0.4.0-alpha.3', 'file:/tmp/local.tgz')
    const runPackageManager = vi.fn()
    const { ctx } = withContext({ profileDir })
    try {
      const updater = new PluginUpdater(ctx, { currentVersion: '0.4.0-alpha.3', runPackageManager })
      const response = await updater.install('0.4.0-alpha.4')
      expect(response).toMatchObject({ ok: false, error: expect.stringContaining('local source') })
      expect(runPackageManager).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports no update mechanism without a profile', async () => {
    const { ctx } = withContext()
    try {
      const updater = new PluginUpdater(ctx, { currentVersion: '0.4.0-alpha.3' })
      expect(updater.status()).toMatchObject({ canUpdate: false, mode: 'none' })
      await expect(updater.check()).resolves.toMatchObject({ ok: false, error: expect.stringContaining('running DSH profile') })
      await expect(updater.install('0.4.0-alpha.4')).resolves.toMatchObject({ ok: false, error: expect.stringContaining('running DSH profile') })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('update route', () => {
  it('serves GET status and POST check/install, and rejects malformed requests', async () => {
    const profileDir = makeProfile('0.4.0-alpha.3')
    const listVersions = vi.fn(async () => listed([version('0.4.0-alpha.4', { tags: ['latest'] })]))
    const updateBundle = vi.fn(async () => updateResult('applied'))
    const { ctx, routes } = withContext({ profileDir, pluginManager: { listVersions, updateBundle } })
    try {
      const updater = new PluginUpdater(ctx, { currentVersion: '0.4.0-alpha.3' })
      registerUpdateRoute(ctx, updater)
      await Promise.resolve()
      const route = routes.get(UPDATE_PATH)
      expect(route).toBeDefined()
      expect(route?.methods).toEqual(['GET', 'POST'])

      const statusResponse = await route!.fetch(new Request('http://localhost/api/dsh-web-search-public/update'))
      const statusPayload = await statusResponse.json() as PluginUpdateStatusResponse
      expect(statusPayload).toMatchObject({ ok: true, status: { runningVersion: '0.4.0-alpha.3', mode: 'plugin-manager' } })

      const checkResponse = await route!.fetch(new Request('http://localhost/api/dsh-web-search-public/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'check' }),
      }))
      const checkPayload = await checkResponse.json() as PluginUpdateCheckResponse
      expect(checkPayload).toMatchObject({ ok: true, status: { latest: '0.4.0-alpha.4' } })

      const installResponse = await route!.fetch(new Request('http://localhost/api/dsh-web-search-public/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'install', version: '0.4.0-alpha.4' }),
      }))
      const installPayload = await installResponse.json() as PluginUpdateInstallResponse
      expect(installPayload).toMatchObject({ ok: true, result: { application: 'applied' } })

      const badJson = await route!.fetch(new Request('http://localhost/api/dsh-web-search-public/update', { method: 'POST', body: '{' }))
      expect(badJson.status).toBe(400)
      const badAction = await route!.fetch(new Request('http://localhost/api/dsh-web-search-public/update', { method: 'POST', body: JSON.stringify({ action: 'nope' }) }))
      expect(badAction.status).toBe(400)
      const missingVersion = await route!.fetch(new Request('http://localhost/api/dsh-web-search-public/update', { method: 'POST', body: JSON.stringify({ action: 'install' }) }))
      expect(missingVersion.status).toBe(400)
      const wrongMethod = await route!.fetch(new Request('http://localhost/api/dsh-web-search-public/update', { method: 'DELETE' }))
      expect(wrongMethod.status).toBe(405)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('plugin update client helpers', () => {
  it('calls the page-relative update route for status, check, and install', async () => {
    const target = globalThis as unknown as {
      fetch: typeof fetch
      document?: { baseURI: string }
    }
    const originalFetch = target.fetch
    const originalDocument = target.document
    const calls: Array<{ url: string; method: string | undefined; body: string | undefined }> = []
    try {
      target.document = { baseURI: 'http://localhost/ui/' }
      target.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined })
        return new Response(JSON.stringify({ ok: true, status: { packageName: UPDATE_PACKAGE_NAME, runningVersion: '0.4.0-alpha.3', installedVersion: '0.4.0-alpha.3', restartRequired: false, canUpdate: true, mode: 'plugin-manager', versions: [], checking: false, updating: false } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch
      await fetchPluginUpdateStatus()
      await checkPluginUpdates()
      await installPluginUpdate('0.4.0-alpha.4')
      expect(calls).toEqual([
        { url: 'http://localhost/ui/api/dsh-web-search-public/update', method: 'GET', body: undefined },
        { url: 'http://localhost/ui/api/dsh-web-search-public/update', method: 'POST', body: JSON.stringify({ action: 'check' }) },
        { url: 'http://localhost/ui/api/dsh-web-search-public/update', method: 'POST', body: JSON.stringify({ action: 'install', version: '0.4.0-alpha.4' }) },
      ])
    } finally {
      target.fetch = originalFetch
      if (originalDocument === undefined) delete target.document
      else target.document = originalDocument
    }
  })
})
