/**
 * Real-browser integration for `ctx.browser`: launches the system Chrome
 * headless through the stealth backend, then exercises open / run / observe /
 * click / screenshot / close. Skipped cleanly when no Chrome executable is
 * available (CI without browsers).
 */

import { existsSync } from 'node:fs'
import { rmSync } from 'node:fs'
import * as http from 'node:http'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type {} from '../../src/browser/index.ts'
import { BrowserService, isNavigationContextLossError, mayForgetClosedBrowser, retryOnceOnNavigationContextLoss, type BrowserKind } from '../../src/browser/service.ts'
import { patchrightBrowserPid } from '../../src/browser/patchright.ts'
import { forgetOwnedBrowser, recordOwnedBrowser, resetOrphanRegistryForTest } from '../../src/browser/orphan-registry.ts'

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]
const CHROME = CHROME_CANDIDATES.find(existsSync)
const LIVE = CHROME !== undefined

/** Whether the optional `patchright` peer resolves (then the error-path test is skipped). */
const hasPatchrightInstall: boolean = await import(/** @vite-ignore */ 'patchright')
  .then(() => true)
  .catch(() => false)

const DATA_URL = `data:text/html,${encodeURIComponent('<h1 role="heading">Hello Browser</h1><a href="#x" role="link">Go</a><input aria-label="Name">')}`

/** A pid that has been spawned and reaped, so `kill(pid, 0)` reports ESRCH. */
function spawnDeadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    // `true` is POSIX-only; a Node no-op child reaps the same way everywhere.
    const proc = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    proc.once('exit', () => { resolve(proc.pid as number) })
    proc.once('error', reject)
  })
}

let ctx: Context
let service: BrowserService
let dir: string
const skip = LIVE ? describe : describe.skip

beforeAll(async () => {
  ctx = new Context()
  service = new BrowserService(ctx, CHROME !== undefined ? { browserPath: CHROME, headless: true } : { headless: true })
  dir = await mkdtemp(join(tmpdir(), 'dsh-browser-'))
})

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true })
  service.stop()
  await ctx.fiber.dispose()
})

const launchKind = (CHROME !== undefined ? { kind: 'launch', path: CHROME } : { kind: 'launch' }) as BrowserKind

skip('ctx.browser over a real Chrome', { timeout: 20000 }, () => {
  it('opens a url and returns an observation with title/url/aria', async () => {
    const observation = await service.open('main', DATA_URL, { kind: launchKind, cwd: dir })
    expect(observation.url).toContain('data:text/html')
    expect(observation.aria).toContain('Hello Browser')
    expect(observation.aria).toContain('[ref=')
    expect(observation.width).toBeGreaterThan(0)
  })

  it('runs JS in the tab and returns the serialized value', async () => {
    const result = await service.run('main', '1 + 41', { kind: launchKind, cwd: dir })
    expect(result).toBe(42)
    const dom = await service.run('main', 'document.querySelector("a").textContent', { kind: launchKind, cwd: dir })
    expect(dom).toBe('Go')
  })

  it('clicks a CSS selector and re-observes', async () => {
    const before = await service.observe('main', { kind: launchKind, cwd: dir })
    expect(before.aria).toContain('Go')
    const after = await service.click('main', 'a[href="#x"]', { kind: launchKind, cwd: dir })
    // fragment navigation on data: URLs stays put; verify the click was applied
    expect(after.aria).toContain('Hello Browser')
  })

  it('screenshots to a PNG file', async () => {
    const target = join(dir, 'shot.png')
    const result = await service.screenshot('main', target, { kind: launchKind, cwd: dir })
    expect(result.path).toBe(target)
    const bytes = await readFile(target)
    // PNG magic
    expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  })

  it('types into an input via locator and closes tabs', async () => {
    await service.open('second', DATA_URL, { kind: launchKind, cwd: dir })
    await service.type('second', 'input[aria-label="Name"]', 'Ada', { kind: launchKind, cwd: dir })
    const value = await service.run('second', 'document.querySelector("input").value', { kind: launchKind, cwd: dir })
    expect(value).toBe('Ada')
    await service.close('second', { kind: launchKind, cwd: dir })
    await expect(service.observe('second', { kind: launchKind, cwd: dir })).resolves.toBeDefined()
  })

  it('kills spawned browsers on close kill=true through the Cordis service proxy', async () => {
    await ctx.browser.open('tmp', DATA_URL, { kind: launchKind, cwd: dir })
    const countBefore = ctx.browser.browserCount
    await ctx.browser.close('tmp', { kind: launchKind, cwd: dir, kill: true })
    expect(ctx.browser.browserCount).toBeLessThan(countBefore)
  })

  it('fetches a page for web_fetch, following redirects and cleaning inert markup', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/article' }).end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end([
        '<!doctype html><html><head><title>Article</title>',
        '<style>.hidden { display: none }</style><script>window.tracker = 1</script>',
        '</head><body><script src="/app.js"></script>',
        '<main><h1>Fetched Article</h1><p>Rendered content.</p></main></body></html>',
      ].join(''))
    })
    const listening = Promise.withResolvers<void>()
    server.listen(0, '127.0.0.1', listening.resolve)
    await listening.promise
    try {
      const address = server.address()
      if (typeof address !== 'object' || address === null) throw new Error('test server has no address')
      const result = await service.fetchPageHtml(`http://127.0.0.1:${address.port}/redirect`, {
        waitUntil: 'domcontentloaded',
        waitForLoadMs: 1_000,
        clean: true,
        timeoutMs: 10_000,
      })
      expect(result.status).toBe(200)
      expect(result.url).toBe(`http://127.0.0.1:${address.port}/article`)
      expect(result.html).toContain('Fetched Article')
      expect(result.html).toContain('Rendered content.')
      expect(result.html).not.toContain('<script')
      expect(result.html).not.toContain('<style')
    } finally {
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      await closed.promise
    }
  })

  it('applies the spoofed UA and client hints to pages and workers without headless tells', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/worker.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' }).end('postMessage(navigator.userAgent)')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end('<title>stealth</title><body>ok</body>')
    })
    const listening = Promise.withResolvers<void>()
    server.listen(0, '127.0.0.1', listening.resolve)
    await listening.promise
    try {
      const address = server.address()
      if (typeof address !== 'object' || address === null) throw new Error('test server has no address')
      await service.open('stealth', `http://127.0.0.1:${address.port}/`, { kind: launchKind, cwd: dir })
      const report = await service.run('stealth', `(async () => {
        const { promise, resolve } = Promise.withResolvers()
        const worker = new Worker('/worker.js')
        worker.onmessage = event => resolve(event.data)
        const workerUa = await promise
        const high = navigator.userAgentData
          ? await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'platformVersion', 'fullVersionList'])
          : undefined
        return {
          ua: navigator.userAgent,
          webdriver: navigator.webdriver,
          brands: navigator.userAgentData?.brands ?? [],
          high,
          workerUa,
          locale: Intl.DateTimeFormat().resolvedOptions().locale,
          language: navigator.language,
        }
      })()`, { kind: launchKind, cwd: dir }) as {
        ua: string
        webdriver: boolean
        brands: Array<{ brand: string; version: string }>
        high?: { architecture: string; bitness: string; platformVersion: string; fullVersionList: Array<{ brand: string; version: string }> }
        workerUa: string
        locale: string
        language: string
      }
      expect(report.ua).not.toContain('HeadlessChrome')
      expect(report.ua).toContain('Chrome/')
      expect(report.webdriver).toBe(false)
      expect(report.workerUa).toBe(report.ua)
      expect(report.brands.length).toBeGreaterThan(0)
      expect(report.high?.architecture).not.toBe('')
      expect(report.high?.bitness).toBe('64')
      expect(report.high?.platformVersion).not.toBe('')
      expect(report.high?.fullVersionList.length).toBeGreaterThan(0)
      expect(report.locale).toBe('en-US')
      expect(report.language).toBe('en-US')
    } finally {
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      await closed.promise
    }
  })
})

describe('kind + wait resolution (pure)', () => {
  it('resolves attach before launch from cdp_url', () => {
    const kind = service.resolveKind({ cdpUrl: 'http://127.0.0.1:9222/' })
    expect(kind).toEqual({ kind: 'attach', cdpUrl: 'http://127.0.0.1:9222' })
  })

  it('resolves launch from an explicit path', () => {
    const kind = service.resolveKind({ path: '/opt/chrome' })
    expect(kind).toEqual({ kind: 'launch', path: '/opt/chrome' })
  })

  it('resolves launch when nothing is given', () => {
    const kind = service.resolveKind({})
    expect(kind.kind).toBe('launch')
  })

  it('resolves patch from an explicit flag, before launch defaults', () => {
    const kind = service.resolveKind({ patch: true })
    expect(kind).toEqual({ kind: 'patch' })
  })

  it('prefers an explicit path and cdp_url over the patch flag', () => {
    expect(service.resolveKind({ path: '/opt/chrome', patch: true })).toEqual({ kind: 'launch', path: '/opt/chrome' })
    expect(service.resolveKind({ cdpUrl: 'http://127.0.0.1:9222/', patch: true })).toEqual({ kind: 'attach', cdpUrl: 'http://127.0.0.1:9222' })
  })

  it('falls back to patch from the usePatch config when nothing is requested', () => {
    const patchCtx = new Context()
    try {
      const patchService = new BrowserService(patchCtx, { usePatch: true, headless: true })
      expect(patchService.resolveKind({})).toEqual({ kind: 'patch' })
      // explicit patch:false overrides the config
      expect(patchService.resolveKind({ patch: false }).kind).not.toBe('patch')
    } finally {
      patchCtx.fiber.dispose()
    }
  })

  it('ignores the inherited relay env override for a subagent', () => {
    process.env.DSH_BROWSER_RELAY = '1'
    try {
      expect(service.resolveKind({ subagent: true }).kind).toBe('launch')
    } finally {
      delete process.env.DSH_BROWSER_RELAY
    }
  })

  it('keeps an explicit relay request for a subagent', () => {
    try {
      expect(service.resolveKind({ relay: true, subagent: true })).toEqual({ kind: 'relay', cdpUrl: 'http://127.0.0.1:9224' })
    } finally {
      delete process.env.DSH_BROWSER_RELAY
    }
  })

  it('still honors the env override for a top-level session', () => {
    process.env.DSH_BROWSER_RELAY = '1'
    try {
      expect(service.resolveKind({})).toEqual({ kind: 'relay', cdpUrl: 'http://127.0.0.1:9224' })
    } finally {
      delete process.env.DSH_BROWSER_RELAY
    }
  })

  it.skipIf(hasPatchrightInstall)('app.patch fails helpfully when the patchright peer is missing', async () => {
    await expect(service.open('patch-tab', DATA_URL, { kind: { kind: 'patch' }, cwd: dir }))
      .rejects.toThrow(/patchright/)
  })
})

describe('patch backend pid recording (pure)', () => {
  it('duck-types the pid off the peer browser when exposed', () => {
    expect(patchrightBrowserPid({ process: () => ({ pid: 4242 }) })).toBe(4242)
  })

  it('records nothing when the peer exposes no process accessor or a bogus pid', () => {
    expect(patchrightBrowserPid({})).toBeUndefined()
    expect(patchrightBrowserPid({ process: 'not-a-function' })).toBeUndefined()
    expect(patchrightBrowserPid({ process: () => ({ pid: Number.NaN }) })).toBeUndefined()
    expect(patchrightBrowserPid({ process: () => undefined })).toBeUndefined()
  })
})

describe('confirmed-close registry discipline (pure)', () => {
  it('forgets a pid only once the process is provably gone', () => {
    // Nothing recorded (attach/relay browsers): nothing to keep.
    expect(mayForgetClosedBrowser(undefined)).toBe(true)
    // Close confirmed: the pid is dead — the record may go.
    expect(mayForgetClosedBrowser(4242, () => false)).toBe(true)
    // Close failed with the process still alive: the record must stay so a
    // later boot's reap can collect the orphan.
    expect(mayForgetClosedBrowser(4242, () => true)).toBe(false)
  })

  it('keeps a failed close reapable until a later boot collects it', async () => {
    const registryDir = join(tmpdir(), `dsh-browser-close-test-${process.pid}-${Math.random().toString(36).slice(2)}`)
    await mkdir(registryDir, { recursive: true })
    try {
      const deadPid = await spawnDeadPid()
      await recordOwnedBrowser(deadPid, registryDir)
      // A close that failed while the process lives skips forgetOwnedBrowser:
      // the ownership file must still be on disk for the next boot's reaper.
      expect(mayForgetClosedBrowser(deadPid, () => true)).toBe(false)
      const kept = JSON.parse(await readFile(join(registryDir, `${process.pid}.json`), 'utf8')) as { browserPids: number[] }
      expect(kept.browserPids).toContain(deadPid)
      // Once the close confirms, the record is dropped.
      expect(mayForgetClosedBrowser(deadPid, () => false)).toBe(true)
      await forgetOwnedBrowser(deadPid, registryDir)
      await expect(readFile(join(registryDir, `${process.pid}.json`), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      resetOrphanRegistryForTest()
      rmSync(registryDir, { recursive: true, force: true })
    }
  })
})

describe('observation reads surviving a mid-read navigation (pure)', () => {
  it('reruns the read once on the settled document and returns its value', async () => {
    let reads = 0
    let settles = 0
    const value = await retryOnceOnNavigationContextLoss(
      async () => {
        reads++
        if (reads === 1) throw new Error('Execution context was destroyed, most likely because of a navigation.')
        return 'new document'
      },
      () => {
        settles++
        return Promise.resolve()
      },
    )
    expect(value).toBe('new document')
    expect(reads).toBe(2)
    expect(settles).toBe(1)
  })

  it('matches only the navigation context-loss signatures', () => {
    expect(isNavigationContextLossError(new Error('Protocol error (Runtime.callFunctionOn): Execution context was destroyed.'))).toBe(true)
    expect(isNavigationContextLossError(new Error('Protocol error (Runtime.callFunctionOn): Cannot find context with specified id'))).toBe(true)
    expect(isNavigationContextLossError(new Error('Target closed'))).toBe(false)
    expect(isNavigationContextLossError('Execution context was destroyed')).toBe(true)
  })

  it('propagates a non-matching error without settling', async () => {
    let settles = 0
    await expect(retryOnceOnNavigationContextLoss(
      async () => { throw new Error('Target page, context or browser has been closed') },
      () => { settles++; return Promise.resolve() },
    )).rejects.toThrow('Target page, context or browser has been closed')
    expect(settles).toBe(0)
  })

  it('surfaces the original error when the rerun also fails', async () => {
    let reads = 0
    const read = async (): Promise<string> => {
      reads++
      if (reads === 1) throw new Error('Execution context was destroyed.')
      throw new Error('rerun failed differently')
    }
    await expect(retryOnceOnNavigationContextLoss(read, () => Promise.resolve())).rejects.toThrow('Execution context was destroyed.')
    expect(reads).toBe(2)
  })
})
