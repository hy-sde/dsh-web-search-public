/** Wire contract between the Browser settings page and the Host patchright setup route. */

/** Host exact Fetch route owning patchright status and installation. */
export const PATCHRIGHT_SETUP_PATH = '/api/dsh-browser/patchright'

/** Page-relative form of {@link PATCHRIGHT_SETUP_PATH}, resolved against `document.baseURI`. */
export const PATCHRIGHT_SETUP_RELATIVE_URL = 'api/dsh-browser/patchright'

/** Browser executable state reported by the setup route. */
export interface PatchrightBrowserStatus {
  /** `chromium` is patchright's downloaded build; `channel` uses an installed system browser. */
  kind: 'chromium' | 'channel'
  /** Whether the configured browser target is available. */
  ready: boolean
  /** Expected or resolved executable path for the downloaded Chromium build. */
  path?: string
  /** Configured system browser channel, when `kind` is `channel`. */
  channel?: string
}

/** Current local patchright availability. */
export interface PatchrightSetupStatus {
  /** Whether the optional `patchright` package resolves from this profile. */
  installed: boolean
  /** Resolved patchright version. */
  version?: string
  /** Latest patchright version reported by the npm registry, when checked. */
  latestVersion?: string
  /** True when `latestVersion` is newer than the installed version. */
  updateAvailable?: boolean
  /** Configured browser channel, when one is selected. */
  channel?: string
  browser: PatchrightBrowserStatus
  /** Whether the running Host exposes a profile package manager for installation. */
  canInstall: boolean
  /** Optional explanation shown by the settings page. */
  message?: string
}

/** Outcome of one install/update request, including what was already present. */
export interface PatchrightInstallResult {
  status: PatchrightSetupStatus
  steps: string[]
  installedNow: boolean
  upgradedNow: boolean
  downloadedNow: boolean
  /** True when an already-loaded patchright module was replaced and DSH must restart to use it. */
  restartRequired: boolean
}

export type PatchrightStatusResponse =
  | { ok: true; status: PatchrightSetupStatus }
  | { ok: false; error: string }

export type PatchrightInstallResponse =
  | { ok: true; result: PatchrightInstallResult }
  | { ok: false; error: string }
