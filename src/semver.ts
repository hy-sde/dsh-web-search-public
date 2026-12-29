/** Minimal semver parsing/comparison shared by plugin and Patchright updates. */

interface SemverParts {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(version: string): SemverParts | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** Compare two semver strings; returns 0 for equal or unparsable versions. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === undefined || right === undefined) return 0
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const l = left.prerelease[index]
    const r = right.prerelease[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const lNumeric = /^\d+$/.test(l)
    const rNumeric = /^\d+$/.test(r)
    if (lNumeric && rNumeric) return Number(l) > Number(r) ? 1 : -1
    if (lNumeric !== rNumeric) return lNumeric ? -1 : 1
    return l > r ? 1 : -1
  }
  return 0
}

/** True when `candidate` is a valid semver strictly newer than `current`. */
export function isVersionNewer(candidate: string, current: string): boolean {
  return parseSemver(candidate) !== undefined && parseSemver(current) !== undefined && compareSemver(candidate, current) > 0
}

/** Strip a leading `v` and return the version only when it is valid semver. */
export function normalizeVersion(input: string): string | undefined {
  const trimmed = input.trim().replace(/^v/, '')
  return parseSemver(trimmed) === undefined ? undefined : trimmed
}

/** True when a valid semver string carries a prerelease suffix. */
export function isPrereleaseVersion(version: string): boolean {
  return (parseSemver(version)?.prerelease.length ?? 0) > 0
}
