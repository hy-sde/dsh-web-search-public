/** Minimal npm registry packument access shared by plugin and Patchright updates. */

export type RegistryFetch = (url: string, init?: RequestInit) => Promise<Response>

/** Registry packument URL for a package name (scoped names encode the slash). */
export function npmPackumentUrl(packageName: string): string {
  return `https://registry.npmjs.org/${packageName.replace('/', '%2F')}`
}

/** Registry `/latest` manifest URL for a package name. */
export function npmLatestUrl(packageName: string): string {
  return `${npmPackumentUrl(packageName)}/latest`
}

/** Fetch only the latest published version from the registry's `/latest` manifest. */
export async function fetchNpmLatestVersion(
  packageName: string,
  fetchRegistry: RegistryFetch = (url, init) => fetch(url, init),
  timeoutMs = 5000,
): Promise<string | undefined> {
  const response = await fetchRegistry(npmLatestUrl(packageName), {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`registry returned HTTP ${String(response.status)} ${response.statusText}`)
  return latestVersionFromPackument(await response.json())
}

/** Fetch and parse a package's packument; throws on HTTP or JSON errors. */
export async function fetchNpmPackument(
  packageName: string,
  fetchRegistry: RegistryFetch = (url, init) => fetch(url, init),
  timeoutMs = 8000,
): Promise<unknown> {
  const response = await fetchRegistry(npmPackumentUrl(packageName), {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`registry returned HTTP ${String(response.status)} ${response.statusText}`)
  const raw: unknown = await response.json()
  if (typeof raw !== 'object' || raw === null) throw new Error('registry returned an invalid package document')
  return raw
}

/** Read the `latest` dist-tag (or top-level version) from a packument. */
export function latestVersionFromPackument(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const doc = raw as { 'dist-tags'?: Record<string, unknown>; version?: unknown }
  const latest = doc['dist-tags']?.latest
  if (typeof latest === 'string' && latest.length > 0) return latest
  return typeof doc.version === 'string' && doc.version.length > 0 ? doc.version : undefined
}
