/**
 * Stealth selection and client-hints math (ports of oh-my-pi's
 * needs-based stealth gate and spoofed-Windows UA-CH fix).
 */

import { describe, expect, it } from 'vitest'
import {
  buildUserAgentOverride,
  chromeUserAgent,
  launchContextOptions,
  STEALTH_LOCALE,
  stealthLaunchArgs,
  stealthPatchNames,
  type StealthProbe,
} from '../../src/browser/stealth.ts'

const GOOD_PROBE: StealthProbe = {
  webgl: 'ANGLE (Apple, Apple M1, OpenGL 4.1)',
  plugins: 5,
  cores: 8,
  language: 'en-US',
  h264: 'probably',
  webdriver: false,
  focused: true,
  hairlineHeight: 2,
  outerWidth: 1365,
  outerHeight: 856,
  innerWidth: 1365,
  innerHeight: 768,
  screenWidth: 1728,
  screenHeight: 1117,
}

describe('stealthPatchNames', () => {
  it('patches nothing when the browser already looks native', () => {
    expect(stealthPatchNames(GOOD_PROBE, 'MacIntel')).toEqual([])
  })

  it('selects only the patches a probe shows are needed', () => {
    const names = stealthPatchNames({
      ...GOOD_PROBE,
      webgl: 'Google SwiftShader',
      plugins: 0,
      cores: 2,
      language: 'fr-FR',
      h264: '',
      focused: false,
      hairlineHeight: 0,
      outerHeight: 768,
      screenWidth: 1365,
    }, 'MacIntel')
    expect(new Set(names)).toEqual(new Set([
      'webgl', 'plugins', 'hardware', 'worker', 'locale', 'codecs', 'screen', 'hairline', 'activity',
    ]))
    expect(names).not.toContain('botd')
  })

  it('never patches WebGL for a renderer that matches the claimed platform', () => {
    expect(stealthPatchNames({ ...GOOD_PROBE, webgl: 'ANGLE (NVIDIA GeForce RTX)' }, 'Win32')).toEqual([])
    expect(stealthPatchNames({ ...GOOD_PROBE, webgl: 'ANGLE (Apple M1)' }, 'Win32')).toContain('webgl')
  })
})

describe('buildUserAgentOverride', () => {
  it('keeps spoofed Windows client hints off the Linux host architecture and UA version', () => {
    const override = buildUserAgentOverride(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
      '159.0.8154.108',
      { arch: 'arm', bitness: '64' },
    )
    expect(override.userAgent).toContain('Windows NT 10.0; Win64; x64')
    expect(override.platform).toBe('Win32')
    expect(override.userAgentMetadata).toMatchObject({
      platform: 'Windows',
      platformVersion: '19.0.0',
      architecture: 'x86',
      bitness: '64',
      fullVersion: '159.0.8154.108',
    })
    expect(override.userAgentMetadata.fullVersionList.map(item => item.version)).toContain('159.0.8154.108')
  })

  it('keeps spoofed Windows client hints when the launch flag already supplies a Windows UA', () => {
    const override = buildUserAgentOverride(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      '159.0.8154.108',
      { arch: 'arm', bitness: '64', platform: 'linux' },
    )
    expect(override.userAgentMetadata).toMatchObject({
      platform: 'Windows',
      platformVersion: '19.0.0',
      architecture: 'x86',
      bitness: '64',
    })
  })

  it('pins the launched context and claimed headers to the same en-US locale', () => {
    const override = buildUserAgentOverride(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      '159.0.8154.108',
      { arch: 'arm', bitness: '64', macOsVersion: '27.2.1' },
    )
    const options = launchContextOptions({ width: 1365, height: 768 }, override)
    expect(STEALTH_LOCALE).toBe('en-US')
    expect(options).toEqual({
      viewport: { width: 1365, height: 768 },
      locale: 'en-US',
      userAgent: override.userAgent,
    })
    expect(override.acceptLanguage.startsWith(`${options.locale},`)).toBe(true)
  })

  it('keeps the real macOS product version and host architecture for a Mac UA', () => {
    const override = buildUserAgentOverride(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
      '159.0.8154.108',
      { arch: 'arm', bitness: '64', macOsVersion: '27.2.1' },
    )
    expect(override.userAgent).not.toContain('HeadlessChrome')
    expect(override.platform).toBe('MacIntel')
    expect(override.userAgentMetadata).toMatchObject({
      platform: 'macOS',
      platformVersion: '27.2.1',
      architecture: 'arm',
      bitness: '64',
    })
  })
})

describe('stealthLaunchArgs', () => {
  it('emits one merged disable-features flag and macOS renderer priority', () => {
    const args = stealthLaunchArgs({ width: 1365, height: 768 }, true, 'darwin')
    const features = args.filter(arg => arg.startsWith('--disable-features='))
    expect(features).toHaveLength(1)
    expect(features[0]).toContain('Translate')
    expect(features[0]).toContain('MacAllowBackgroundingRenderProcesses')
    expect(args).toContain('--screen-info={0,0 1728x1117 workAreaTop=38}')
  })

  it('models the platform screen geometry only when headless', () => {
    expect(stealthLaunchArgs({ width: 1365, height: 768 }, true, 'linux'))
      .toContain('--screen-info={0,0 2048x1152 workAreaBottom=48}')
    const headed = stealthLaunchArgs({ width: 1365, height: 768 }, false, 'linux')
    expect(headed.some(arg => arg.startsWith('--screen-info='))).toBe(false)
  })

  it('parks the hidden Windows headless window off-screen', () => {
    expect(stealthLaunchArgs({ width: 1365, height: 768 }, true, 'win32'))
      .toContain('--window-position=-10000,-10000')
  })

  it('formats a coherent Chrome UA per platform', () => {
    expect(chromeUserAgent('windows', 159)).toContain('Windows NT 10.0; Win64; x64')
    expect(chromeUserAgent('macos', 159)).toContain('Chrome/159.0.0.0')
  })
})
