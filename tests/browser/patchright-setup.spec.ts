/**
 * Patchright setup route: local status detection, channel short-circuit, and
 * the owner-route response shapes consumed by the settings page.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  PATCHRIGHT_SETUP_PATH,
  type PatchrightInstallResponse,
  type PatchrightStatusResponse,
} from '../../src/browser/patchright-protocol.ts'
import { fetchPatchrightLatestVersion, patchrightSetupStatus, registerPatchrightSetupRoute } from '../../src/browser/patchright-setup.ts'

interface RegisteredRoute {
  path: string
  methods: readonly string[]
  requestBody: 'buffered' | 'streaming'
  fetch(request: Request): Promise<Response>
}

function withConnectionContext(options: { profileDir?: string } = {}) {
  const ctx = new Context()
  const routes = new Map<string, RegisteredRoute>()
  const provide = (name: string, value: unknown): void => {
    (ctx as unknown as { provide(name: string, value: unknown): void }).provide(name, value)
  }
  if (options.profileDir !== undefined) provide('profileContext', { dir: options.profileDir })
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

describe('patchright setup route', () => {
  it('reads the latest patchright version from the registry /latest manifest', async () => {
    const fetchRegistry = vi.fn(async () => new Response(JSON.stringify({ version: '1.67.0' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    await expect(fetchPatchrightLatestVersion(fetchRegistry)).resolves.toBe('1.67.0')
    expect(fetchRegistry).toHaveBeenCalledWith(
      'https://registry.npmjs.org/patchright/latest',
      expect.objectContaining({ headers: { accept: 'application/json' } }),
    )
    await expect(fetchPatchrightLatestVersion(async () => new Response('nope', { status: 503 }))).resolves.toBeUndefined()
  })

  it('reports the installed patchright package, configured channel, and update availability', () => {
    expect(patchrightSetupStatus({ patchOptions: { channel: 'chrome' } }, true)).toMatchObject({
      installed: true,
      version: expect.any(String),
      channel: 'chrome',
      browser: { kind: 'channel', channel: 'chrome', ready: true },
      canInstall: true,
    })
    expect(patchrightSetupStatus({}, true, '999.0.0')).toMatchObject({
      installed: true,
      latestVersion: '999.0.0',
      updateAvailable: true,
    })
    expect(patchrightSetupStatus({}, true, '0.0.1')).toMatchObject({
      installed: true,
      latestVersion: '0.0.1',
      updateAvailable: false,
    })
  })

  it('registers GET/POST and skips installation when patchright and the channel are ready', async () => {
    const { ctx, routes } = withConnectionContext({ profileDir: '/tmp/dsh-patchright-test-profile' })
    try {
      registerPatchrightSetupRoute(ctx, () => ({ patchOptions: { channel: 'chrome' } }), {
        fetchLatest: async () => undefined,
      })
      await Promise.resolve()
      const route = routes.get(PATCHRIGHT_SETUP_PATH)
      expect(route).toBeDefined()
      expect(route?.methods).toEqual(['GET', 'POST'])

      const statusResponse = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright'))
      const statusPayload = await statusResponse.json() as PatchrightStatusResponse
      expect(statusPayload).toMatchObject({
        ok: true,
        status: {
          installed: true,
          channel: 'chrome',
          canInstall: true,
          browser: { kind: 'channel', channel: 'chrome', ready: true },
        },
      })

      const installResponse = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright', { method: 'POST', body: '{}' }))
      const installPayload = await installResponse.json() as PatchrightInstallResponse
      expect(installPayload).toMatchObject({
        ok: true,
        result: {
          installedNow: false,
          upgradedNow: false,
          downloadedNow: false,
          restartRequired: false,
          status: { installed: true, channel: 'chrome', browser: { kind: 'channel', ready: true } },
        },
      })
      expect(installPayload.ok && installPayload.result.steps).toEqual(expect.arrayContaining([
        expect.stringContaining('already installed'),
        expect.stringContaining('skipped Chromium download'),
      ]))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports a newer patchright version and routes a versioned upgrade through the profile package manager', async () => {
    const { ctx, routes } = withConnectionContext({ profileDir: '/tmp/dsh-patchright-update-profile' })
    const packageManagerCalls: Array<readonly string[]> = []
    try {
      registerPatchrightSetupRoute(ctx, () => ({}), {
        fetchLatest: async () => '999.0.0',
        runPackageManager: async (_profile, args) => {
          packageManagerCalls.push(args)
          throw new Error('stop after package manager')
        },
      })
      await Promise.resolve()
      const route = routes.get(PATCHRIGHT_SETUP_PATH)
      const statusResponse = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright'))
      const statusPayload = await statusResponse.json() as PatchrightStatusResponse
      expect(statusPayload).toMatchObject({
        ok: true,
        status: { installed: true, latestVersion: '999.0.0', updateAvailable: true },
      })

      const older = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright', {
        method: 'POST',
        body: JSON.stringify({ version: '0.0.1' }),
      }))
      expect(older.status).toBe(400)
      expect(packageManagerCalls).toEqual([])

      const invalid = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright', {
        method: 'POST',
        body: JSON.stringify({ version: 'not-a-version' }),
      }))
      expect(invalid.status).toBe(400)

      const upgrade = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright', {
        method: 'POST',
        body: JSON.stringify({ version: '999.0.0' }),
      }))
      expect(upgrade.status).toBe(500)
      const upgradePayload = await upgrade.json() as PatchrightInstallResponse
      expect(upgradePayload).toMatchObject({ ok: false, error: expect.stringContaining('stop after package manager') })
      expect(packageManagerCalls).toEqual([['add', 'patchright@999.0.0']])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses installation without a profile context', async () => {
    const { ctx, routes } = withConnectionContext()
    try {
      registerPatchrightSetupRoute(ctx, () => ({}), { fetchLatest: async () => undefined })
      await Promise.resolve()
      const route = routes.get(PATCHRIGHT_SETUP_PATH)
      const statusResponse = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright'))
      const statusPayload = await statusResponse.json() as PatchrightStatusResponse
      expect(statusPayload).toMatchObject({ ok: true, status: { canInstall: false } })
      expect(statusPayload.ok && statusPayload.status.message).toContain('requires a running DSH profile')

      const installResponse = await route!.fetch(new Request('http://localhost/api/dsh-browser/patchright', { method: 'POST', body: '{}' }))
      expect(installResponse.status).toBe(409)
      const installPayload = await installResponse.json() as PatchrightInstallResponse
      expect(installPayload).toMatchObject({ ok: false, error: expect.stringContaining('requires a running DSH profile') })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
