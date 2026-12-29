/**
 * Shared access to the running DSH profile's package-manager invocation.
 * Used by the browser patchright setup route and the plugin self-update route
 * so both drive the same profile-owned pnpm command and environment.
 */

import { spawn } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'

/** Profile package-manager invocation supplied by the launcher. */
export interface SetupPackageManager {
  command: string
  args?: readonly string[]
  env?: Readonly<Record<string, string>>
}

/** Minimal profile facts needed to install into the running profile. */
export interface SetupProfile {
  dir: string
  packageManager?: SetupPackageManager
}

interface SetupPackageManagerLike {
  readonly command?: unknown
  readonly args?: unknown
  readonly env?: unknown
}

interface ProfileContextLike {
  readonly dir?: unknown
  readonly packageManager?: unknown
}

const MAX_OUTPUT_CHARS = 16_000

function setupPackageManager(value: unknown): SetupPackageManager | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as SetupPackageManagerLike
  if (typeof record.command !== 'string' || record.command.length === 0) return undefined
  const args = Array.isArray(record.args)
    ? record.args.filter((arg): arg is string => typeof arg === 'string')
    : []
  const env: Record<string, string> = {}
  if (typeof record.env === 'object' && record.env !== null) {
    for (const [key, entry] of Object.entries(record.env)) {
      if (typeof entry === 'string') env[key] = entry
    }
  }
  return {
    command: record.command,
    ...(args.length > 0 ? { args } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  }
}

/** Resolve profile facts from the launcher-owned Host context, when present. */
export function setupProfileOf(ctx: Context): SetupProfile | undefined {
  const get = (ctx as unknown as { get(name: string): unknown }).get
  const value = get.call(ctx, 'profileContext')
  if (typeof value !== 'object' || value === null) return undefined
  const profile = value as ProfileContextLike
  if (typeof profile.dir !== 'string' || profile.dir.length === 0) return undefined
  const packageManager = setupPackageManager(profile.packageManager)
  return { dir: profile.dir, ...(packageManager === undefined ? {} : { packageManager }) }
}

/** Run one package-manager command in the profile directory. */
export function runPackageManager(profile: SetupProfile, args: readonly string[]): Promise<void> {
  const invocation = profile.packageManager
  const command = invocation?.command ?? 'pnpm'
  const argv = [...invocation?.args ?? [], ...args]
  const env = { ...process.env, ...invocation?.env }
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const child = spawn(command, argv, {
    cwd: profile.dir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: process.platform === 'win32' && invocation === undefined,
  })
  let output = ''
  const collect = (chunk: Buffer | string): void => {
    output += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (output.length > MAX_OUTPUT_CHARS) output = output.slice(-MAX_OUTPUT_CHARS)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  child.once('error', (error) => {
    reject(new Error(`Could not start ${command}: ${error.message}`))
  })
  child.once('close', (code) => {
    if (code === 0) {
      resolve()
      return
    }
    const tail = output.trim()
    reject(new Error(
      `\`${command} ${argv.join(' ')}\` failed with exit code ${String(code ?? 1)}`
      + (tail.length > 0 ? `:\n${tail.slice(-4000)}` : ''),
    ))
  })
  return promise
}
