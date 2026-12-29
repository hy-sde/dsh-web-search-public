/** Wire contract between the plugin update card and the Host self-update route. */

/** Package name this plugin publishes under. */
export const UPDATE_PACKAGE_NAME = '@hy-sde-org/dsh-web-search-public'

/** Host exact Fetch route owning plugin update status, checks, and installs. */
export const UPDATE_PATH = '/api/dsh-web-search-public/update'

/** Page-relative form of {@link UPDATE_PATH}, resolved against `document.baseURI`. */
export const UPDATE_RELATIVE_URL = 'api/dsh-web-search-public/update'

/** One published version newer than the installed plugin. */
export interface PluginUpdateVersion {
  version: string
  tags: string[]
  prerelease: boolean
  publishedAt?: string
  deprecated?: string
  /** Whether the version declares a `dsh.bundle` and can replace this plugin. */
  bundle: boolean
  /** Present when the running DSH version rejects this release. */
  incompatible?: {
    name: string
    version: string
    runtimeVersion: string
    requirements: Record<string, string>
  }
}

/** How the Host can replace the installed plugin copy. */
export type PluginUpdateMode = 'plugin-manager' | 'package-manager' | 'none'

/** Snapshot rendered by the update card; reading it performs no network I/O. */
export interface PluginUpdateStatus {
  packageName: string
  /** Version loaded in this process. */
  runningVersion: string
  /** Version readable from the profile's node_modules copy, when present. */
  installedVersion: string
  /** Installed copy is newer than the running module; restart DSH to finish. */
  restartRequired: boolean
  /** Whether the Host exposes an update mechanism for this profile. */
  canUpdate: boolean
  mode: PluginUpdateMode
  /** Newer versions discovered by the last check, newest first. */
  versions: PluginUpdateVersion[]
  /** Newest compatible, non-deprecated version from `versions`. */
  latest?: string
  /** Epoch ms of the last completed check. */
  lastCheckAt?: number
  checking: boolean
  updating: boolean
  /** Refusal or informational message from the last check/install. */
  message?: string
}

/** Outcome of one install request. */
export interface PluginUpdateInstallResult {
  from: string
  to: string
  application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  restartRequired: boolean
  message: string
  error?: string
}

export type PluginUpdateStatusResponse =
  | { ok: true; status: PluginUpdateStatus }
  | { ok: false; error: string }

export type PluginUpdateCheckResponse =
  | { ok: true; status: PluginUpdateStatus; already?: boolean }
  | { ok: false; error: string; status?: PluginUpdateStatus }

export type PluginUpdateInstallResponse =
  | { ok: true; result: PluginUpdateInstallResult }
  | { ok: true; already: true }
  | { ok: false; error: string; result?: PluginUpdateInstallResult }
