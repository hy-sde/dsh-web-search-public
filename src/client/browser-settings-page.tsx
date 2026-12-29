/**
 * Management page for the host browser service. Renders the Host settings
 * form for the `browser` plugin row and writes only fields whose value
 * changed; the Host validates each write and applies it live.
 */

import { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import type { PatchrightSetupStatus } from '../browser/patchright-protocol.ts'
import { fetchPatchrightSetupStatus, runPatchrightSetup } from './browser-patchright-setup.ts'

/** Resolved form values for the plugin row's live Config fields. */
export interface BrowserSettingsConfig {
  browserPath: string
  usePatch: boolean
  patchOptions: {
    proxy: string
    channel: string
  }
  headless: boolean
  viewport: {
    width: number
    height: number
    deviceScaleFactor: number
  }
  relayUrl: string
  relayToken: string
  timeoutMs: number
}

/** Defaults matching the Host Config schema; used when a snapshot omits a field. */
export const BROWSER_DEFAULT_CONFIG: BrowserSettingsConfig = {
  browserPath: '',
  usePatch: false,
  patchOptions: { proxy: '', channel: '' },
  headless: true,
  viewport: { width: 1365, height: 768, deviceScaleFactor: 1.25 },
  relayUrl: 'http://127.0.0.1:9224',
  relayToken: '',
  timeoutMs: 30_000,
}

/** One settings path edit accepted by `ConfigForm.mutate`. */
export type SettingsPathOp =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] }

/** Sync snapshot of one Host settings namespace. */
export interface ConfigSnapshot<T> {
  status: 'loading' | 'ready' | 'unavailable'
  value: T | undefined
  base: unknown
  user: unknown
  revision: number | undefined
  writable: boolean
}

/** Host settings form shared through `ctx.configForms.get(entryId)`. */
export interface ConfigForm<T> {
  getSnapshot(): ConfigSnapshot<T>
  subscribe(listener: () => void): () => void
  mutate(ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<boolean>
}

/** Props passed to the page by the client plugin entry. */
export interface BrowserSettingsPageProps {
  form: ConfigForm<BrowserSettingsConfig>
}

/** Editable string draft for the numeric/boolean/string fields. */
export interface BrowserSettingsDraft {
  browserPath: string
  usePatch: boolean
  proxy: string
  channel: string
  headless: boolean
  width: string
  height: string
  deviceScaleFactor: string
  relayUrl: string
  relayToken: string
  timeoutMs: string
}

type DraftKey = keyof BrowserSettingsDraft

export interface BrowserSettingsValidation {
  values?: BrowserSettingsConfig
  errors: Partial<Record<DraftKey, string>>
}

type ConfigPath = readonly string[]

const LEAF_PATHS: readonly ConfigPath[] = [
  ['browserPath'],
  ['usePatch'],
  ['patchOptions', 'proxy'],
  ['patchOptions', 'channel'],
  ['headless'],
  ['viewport', 'width'],
  ['viewport', 'height'],
  ['viewport', 'deviceScaleFactor'],
  ['relayUrl'],
  ['relayToken'],
  ['timeoutMs'],
]

function getPath(value: unknown, path: ConfigPath): unknown {
  let current: unknown = value
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = Reflect.get(current, key)
  }
  return current
}

function hasOwnPath(value: unknown, path: ConfigPath): boolean {
  let current: unknown = value
  for (const key of path) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) return false
    current = Reflect.get(current, key)
  }
  return true
}

function normalizeSettings(value: BrowserSettingsConfig): BrowserSettingsConfig {
  return {
    ...BROWSER_DEFAULT_CONFIG,
    ...value,
    patchOptions: { ...BROWSER_DEFAULT_CONFIG.patchOptions, ...value.patchOptions },
    viewport: { ...BROWSER_DEFAULT_CONFIG.viewport, ...value.viewport },
  }
}

/** Convert resolved Host values into the editable draft. */
export function toBrowserDraft(value: BrowserSettingsConfig): BrowserSettingsDraft {
  const normalized = normalizeSettings(value)
  return {
    browserPath: normalized.browserPath,
    usePatch: normalized.usePatch,
    proxy: normalized.patchOptions.proxy,
    channel: normalized.patchOptions.channel,
    headless: normalized.headless,
    width: String(normalized.viewport.width),
    height: String(normalized.viewport.height),
    deviceScaleFactor: String(normalized.viewport.deviceScaleFactor),
    relayUrl: normalized.relayUrl,
    relayToken: normalized.relayToken,
    timeoutMs: String(normalized.timeoutMs),
  }
}

function parseWhole(raw: string, min: number): { value: number } | { error: string } {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return { error: 'Enter a whole number.' }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed)) return { error: 'Enter a whole number.' }
  if (parsed < min) return { error: `Must be at least ${min}.` }
  return { value: parsed }
}

function isValidProxy(value: string): boolean {
  if (value.length === 0) return true
  try {
    const parsed = new URL(value)
    return ['http:', 'https:', 'socks4:', 'socks5:', 'socks:'].includes(parsed.protocol)
  } catch {
    return false
  }
}

function isValidRelayUrl(value: string): boolean {
  if (value.length === 0) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** Parse and validate the editable draft before writing it to the Host. */
export function validateBrowserDraft(draft: BrowserSettingsDraft): BrowserSettingsValidation {
  const errors: Partial<Record<DraftKey, string>> = {}
  const width = parseWhole(draft.width, 1)
  const height = parseWhole(draft.height, 1)
  const timeoutMs = parseWhole(draft.timeoutMs, 1000)
  const scaleText = draft.deviceScaleFactor.trim()
  const scale = Number(scaleText)
  const scaleError = !/^\d+(?:\.\d+)?$/.test(scaleText) || !Number.isFinite(scale)
    ? 'Enter a positive number.'
    : scale < 0.1
      ? 'Must be at least 0.1.'
      : undefined

  if ('error' in width) errors.width = width.error
  if ('error' in height) errors.height = height.error
  if (scaleError !== undefined) errors.deviceScaleFactor = scaleError
  if ('error' in timeoutMs) errors.timeoutMs = timeoutMs.error

  const browserPath = draft.browserPath.trim()
  const proxy = draft.proxy.trim()
  const channel = draft.channel.trim()
  const relayUrl = draft.relayUrl.trim()
  if (proxy.length > 0 && !isValidProxy(proxy)) {
    errors.proxy = 'Enter an http(s) or socks proxy URL.'
  }
  if (!isValidRelayUrl(relayUrl)) {
    errors.relayUrl = 'Enter a valid http(s) relay URL.'
  }

  if (Object.keys(errors).length > 0) return { errors }
  if ('error' in width || 'error' in height || 'error' in timeoutMs) return { errors }
  return {
    errors,
    values: {
      browserPath,
      usePatch: draft.usePatch,
      patchOptions: { proxy, channel },
      headless: draft.headless,
      viewport: { width: width.value, height: height.value, deviceScaleFactor: scale },
      relayUrl,
      relayToken: draft.relayToken,
      timeoutMs: timeoutMs.value,
    },
  }
}

/** Build only the field paths whose validated value differs from the current Host value. */
export function buildBrowserOps(values: BrowserSettingsConfig, current: BrowserSettingsConfig): SettingsPathOp[] {
  const ops: SettingsPathOp[] = []
  for (const path of LEAF_PATHS) {
    if (!Object.is(getPath(values, path), getPath(current, path))) {
      ops.push({ op: 'set', path: [...path], value: getPath(values, path) })
    }
  }
  return ops
}

/** Collect the leaf config paths the current profile overrides. */
export function overriddenBrowserPaths(user: unknown): string[][] {
  return LEAF_PATHS.filter(path => hasOwnPath(user, path)).map(path => [...path])
}

const STYLES = `
.dsh-br-settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  max-width: 860px;
  color: var(--dsw-alias-label-primary, inherit);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 1.45;
}
.dsh-br-settings * { box-sizing: border-box; }
.dsh-br-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent));
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.25)));
  border-radius: var(--dsw-radius-lg, 16px);
}
.dsh-br-card h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
}
.dsh-br-card p { margin: 0; }
.dsh-br-intro { gap: 6px; }
.dsh-br-muted { color: var(--dsw-alias-label-secondary, inherit); }
.dsh-br-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px 18px;
}
.dsh-br-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-br-field-wide { grid-column: 1 / -1; }
.dsh-br-field label { font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.dsh-br-input {
  width: 100%;
  min-height: 32px;
  padding: 7px 9px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35));
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
}
.dsh-br-input:focus-visible, .dsh-br-button:focus-visible, .dsh-br-check input:focus-visible {
  outline: 2px solid var(--dsw-alias-link, #4d7ef2);
  outline-offset: 1px;
}
.dsh-br-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #d94b4b);
}
.dsh-br-input:disabled, .dsh-br-check input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.dsh-br-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  cursor: pointer;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-br-check input {
  width: 15px;
  height: 15px;
  margin: 2px 0 0;
  accent-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-link, #4d7ef2));
}
.dsh-br-check > span { display: flex; flex-direction: column; gap: 2px; }
.dsh-br-hint { color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; line-height: 1.4; }
.dsh-br-error { color: var(--dsw-alias-state-error-primary, #d94b4b); font-size: 12px; }
.dsh-br-success { color: var(--dsw-alias-state-success-primary, #1f9d55); font-size: 12px; }
.dsh-br-setup {
  padding-top: 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.25));
}
.dsh-br-setup-row {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 10px;
}
.dsh-br-setup-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary, currentColor);
}
.dsh-br-setup-dot-ready { background: var(--dsw-alias-state-success-primary, #1f9d55); }
.dsh-br-setup-dot-warn { background: var(--dsw-alias-state-warning-primary, #d97706); }
.dsh-br-setup-copy {
  display: flex;
  flex: 1 1 260px;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-br-setup-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.dsh-br-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.dsh-br-status { margin-right: auto; min-height: 18px; }
.dsh-br-button {
  padding: 6px 12px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35));
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
.dsh-br-button:disabled { opacity: 0.45; cursor: not-allowed; }
.dsh-br-button-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-link, #3b6cd4));
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
@media (hover: hover) {
  .dsh-br-button:hover:not(:disabled) {
    background: var(--dsw-alias-button-ghost-active-hover, rgba(127, 127, 127, 0.12));
  }
  .dsh-br-button-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #305bb8));
  }
}
`

interface FieldSpec {
  readonly key: 'width' | 'height' | 'deviceScaleFactor' | 'timeoutMs'
  readonly label: string
  readonly hint: string
  readonly min: number
  readonly step: number
}

const VIEWPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'width',
    label: 'Viewport width (px)',
    hint: 'CSS pixel width used for new tabs on spawned browsers.',
    min: 1,
    step: 1,
  },
  {
    key: 'height',
    label: 'Viewport height (px)',
    hint: 'CSS pixel height used for new tabs on spawned browsers.',
    min: 1,
    step: 1,
  },
  {
    key: 'deviceScaleFactor',
    label: 'Device scale factor',
    hint: 'Values above 1 simulate a high-DPI display (default 1.25).',
    min: 0.1,
    step: 0.05,
  },
]

const TIMEOUT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'timeoutMs',
    label: 'Navigation timeout (ms)',
    hint: 'Default timeout for navigation calls on the browser service.',
    min: 1000,
    step: 1,
  },
]

/** Human-readable summary of the current patchright setup state. */
function patchrightStatusText(status: PatchrightSetupStatus): string {
  if (!status.installed) {
    return status.latestVersion === undefined
      ? 'Patchright is not installed in this profile.'
      : `Patchright is not installed in this profile (latest is ${status.latestVersion}).`
  }
  const version = status.version === undefined ? 'Patchright' : `Patchright ${status.version}`
  const update = status.updateAvailable === true && status.latestVersion !== undefined
    ? ` Version ${status.latestVersion} is available.`
    : ''
  if (status.browser.kind === 'channel') {
    return `${version} is installed. The configured browser channel "${status.channel ?? ''}" will be used; no Chromium download is needed.${update}`
  }
  if (status.browser.ready) return `${version} is installed and its Chromium build is ready.${update}`
  return `${version} is installed, but its Chromium build is not downloaded yet.${update}`
}

/**
 * Render the browser service settings page.
 * @param props - Host settings form for the plugin row.
 * @returns Page content for the Settings section or Plugins row page.
 */
export function BrowserSettingsPage({ form }: BrowserSettingsPageProps) {
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const getSnapshot = useCallback(() => form.getSnapshot(), [form])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  const baseId = useId()
  const [draft, setDraft] = useState<BrowserSettingsDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [patchright, setPatchright] = useState<PatchrightSetupStatus | null>(null)
  const [patchrightLoading, setPatchrightLoading] = useState(true)
  const [patchrightBusy, setPatchrightBusy] = useState(false)
  const [patchrightError, setPatchrightError] = useState<string | null>(null)
  const [patchrightNotice, setPatchrightNotice] = useState<string | null>(null)

  const revision = snapshot.revision
  useEffect(() => {
    if (snapshot.status !== 'ready' || snapshot.value === undefined) return
    setDraft(toBrowserDraft(snapshot.value))
  }, [revision, snapshot.status, snapshot.value])

  const refreshPatchright = useCallback(async (): Promise<void> => {
    setPatchrightLoading(true)
    setPatchrightError(null)
    try {
      const response = await fetchPatchrightSetupStatus()
      if (response.ok) setPatchright(response.status)
      else setPatchrightError(response.error)
    } catch (error) {
      setPatchrightError(error instanceof Error ? error.message : String(error))
    } finally {
      setPatchrightLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshPatchright()
  }, [refreshPatchright, revision])

  const installPatchrightSetup = async (version?: string): Promise<void> => {
    if (patchrightBusy) return
    setPatchrightBusy(true)
    setPatchrightError(null)
    setPatchrightNotice(null)
    try {
      const response = await runPatchrightSetup(version)
      if (!response.ok) {
        setPatchrightError(response.error)
        return
      }
      setPatchright(response.result.status)
      setPatchrightNotice(response.result.steps.join(' '))
    } catch (error) {
      setPatchrightError(error instanceof Error ? error.message : String(error))
    } finally {
      setPatchrightBusy(false)
    }
  }

  const validation = useMemo(
    () => draft === null ? { errors: {} } : validateBrowserDraft(draft),
    [draft],
  )
  const currentConfig = snapshot.status === 'ready' && snapshot.value !== undefined
    ? normalizeSettings(snapshot.value)
    : undefined
  const ops = useMemo<SettingsPathOp[]>(
    () => validation.values !== undefined && currentConfig !== undefined
      ? buildBrowserOps(validation.values, currentConfig)
      : [],
    [validation, currentConfig],
  )
  const overridden = useMemo(() => overriddenBrowserPaths(snapshot.user), [snapshot.user])
  const editable = snapshot.status === 'ready' && snapshot.writable && revision !== undefined && !busy
  const canSave = editable && validation.values !== undefined && ops.length > 0
  const canReset = editable && overridden.length > 0

  const setField = <K extends DraftKey>(key: K, value: BrowserSettingsDraft[K]): void => {
    setNotice(null)
    setDraft(current => current === null ? current : { ...current, [key]: value })
  }

  const runMutation = async (operations: SettingsPathOp[], success: string): Promise<void> => {
    if (revision === undefined) return
    setBusy(true)
    setNotice(null)
    try {
      const ok = await form.mutate(operations, revision)
      setNotice(ok
        ? { kind: 'success', text: success }
        : { kind: 'error', text: 'Save was rejected; the latest Host values were reloaded.' })
    } catch (error) {
      setNotice({
        kind: 'error',
        text: `Save failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    } finally {
      setBusy(false)
    }
  }

  const save = (): void => {
    if (canSave) void runMutation(ops, 'Saved. New browser operations use the updated configuration.')
  }

  const reset = (): void => {
    if (!canReset) return
    void runMutation(
      overridden.map(path => ({ op: 'unset', path })),
      'Overrides cleared.',
    )
  }

  if (snapshot.status === 'unavailable') {
    return (
      <div className="dsh-br-settings">
        <style>{STYLES}</style>
        <section className="dsh-br-card" role="status">
          <p>This profile does not expose the browser configuration form. Ensure the plugin is installed and enabled.</p>
        </section>
      </div>
    )
  }

  if (draft === null) {
    return (
      <div className="dsh-br-settings">
        <style>{STYLES}</style>
        <section className="dsh-br-card" role="status">
          <p>Loading configuration…</p>
        </section>
      </div>
    )
  }

  const renderNumericField = (spec: FieldSpec) => {
    const id = `${baseId}-${spec.key}`
    const error = validation.errors[spec.key]
    const hintId = `${id}-hint`
    return (
      <div className="dsh-br-field" key={spec.key}>
        <label htmlFor={id}>{spec.label}</label>
        <input
          id={id}
          className="dsh-br-input"
          type="number"
          inputMode={spec.step < 1 ? 'decimal' : 'numeric'}
          step={spec.step}
          min={spec.min}
          value={draft[spec.key]}
          disabled={!editable}
          aria-invalid={error !== undefined}
          aria-describedby={hintId}
          onChange={(event) => { setField(spec.key, event.target.value) }}
        />
        <p id={hintId} className="dsh-br-hint">{spec.hint}</p>
        {error === undefined ? null : <p className="dsh-br-error" role="alert">{error}</p>}
      </div>
    )
  }

  const renderTextField = (
    key: 'browserPath' | 'proxy' | 'channel' | 'relayUrl' | 'relayToken',
    label: string,
    hint: string,
    options: { wide?: boolean; placeholder?: string; password?: boolean } = {},
  ) => {
    const id = `${baseId}-${key}`
    const error = validation.errors[key]
    const hintId = `${id}-hint`
    return (
      <div className={`dsh-br-field${options.wide ? ' dsh-br-field-wide' : ''}`} key={key}>
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          className="dsh-br-input"
          type={options.password ? 'password' : 'text'}
          autoComplete="off"
          spellCheck={false}
          {...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {})}
          value={draft[key]}
          disabled={!editable}
          aria-invalid={error !== undefined}
          aria-describedby={hintId}
          onChange={(event) => { setField(key, event.target.value) }}
        />
        <p id={hintId} className="dsh-br-hint">{hint}</p>
        {error === undefined ? null : <p className="dsh-br-error" role="alert">{error}</p>}
      </div>
    )
  }

  return (
    <div className="dsh-br-settings">
      <style>{STYLES}</style>
      <section className="dsh-br-card dsh-br-intro">
        <p>Configure the host browser service. Changes apply immediately; changing the backend, viewport, or relay settings closes active browser connections and tabs so the next open uses the new setup. Timeout changes apply to subsequent navigations.</p>
        <p className="dsh-br-muted">
          The model-facing <code>browser</code> tool is installed and mounted with this plugin. This page configures the
          {' '}service behavior and optional Patchright setup.
        </p>
        {snapshot.writable ? null : (
          <p className="dsh-br-error" role="status">This configuration is read-only in the current profile.</p>
        )}
      </section>

      <section className="dsh-br-card" aria-labelledby={`${baseId}-backend`}>
        <h3 id={`${baseId}-backend`}>Browser process</h3>
        <label className="dsh-br-check">
          <input
            type="checkbox"
            checked={draft.headless}
            disabled={!editable}
            onChange={(event) => { setField('headless', event.target.checked) }}
          />
          <span>
            <strong>Headless mode</strong>
            <span className="dsh-br-hint">Run spawned browsers without a visible window (default on).</span>
          </span>
        </label>
        <label className="dsh-br-check">
          <input
            type="checkbox"
            checked={draft.usePatch}
            disabled={!editable}
            onChange={(event) => { setField('usePatch', event.target.checked) }}
          />
          <span>
            <strong>Prefer the patchright backend</strong>
            <span className="dsh-br-hint">
              Use the optional patchright Chromium driver for app.patch requests and default launches when no path or
              CDP URL is given. Install it from the Patchright setup section below.
            </span>
          </span>
        </label>
        <div className="dsh-br-fields">
          {renderTextField(
            'browserPath',
            'Browser executable path',
            'Executable used by app.path and the default launch backend. Leave empty to let Playwright find a browser.',
            { wide: true, placeholder: 'Leave empty to let Playwright find a browser' },
          )}
        </div>
      </section>

      <section className="dsh-br-card" aria-labelledby={`${baseId}-patch`}>
        <h3 id={`${baseId}-patch`}>Patchright backend</h3>
        <p className="dsh-br-hint">Only used when the patch backend is enabled.</p>
        <div className="dsh-br-fields">
          {renderTextField(
            'proxy',
            'Proxy URL',
            'Proxy passed to patchright, e.g. http://user:pass@host:port or socks5://host:port. Leave empty for a direct connection.',
            { placeholder: 'http://host:port' },
          )}
          {renderTextField(
            'channel',
            'Browser channel',
            "Optional distribution channel, e.g. chrome, msedge, or chromium. Leave empty for patchright's bundled build.",
            { placeholder: 'chrome' },
          )}
        </div>
        <div className="dsh-br-setup" role="status" aria-live="polite">
          <div className="dsh-br-setup-row">
            <span
              className={`dsh-br-setup-dot${
                patchright === null || patchrightLoading
                  ? ''
                  : patchright.installed && patchright.browser.ready
                    ? ' dsh-br-setup-dot-ready'
                    : ' dsh-br-setup-dot-warn'
              }`}
              aria-hidden="true"
            />
            <div className="dsh-br-setup-copy">
              <strong>Patchright setup</strong>
              <span className="dsh-br-hint">
                {patchright === null
                  ? (patchrightLoading ? 'Checking local installation…' : 'Status unavailable.')
                  : patchrightStatusText(patchright)}
              </span>
              {patchright?.message === undefined ? null : (
                <span className="dsh-br-hint">{patchright.message}</span>
              )}
              {patchrightBusy ? (
                <span className="dsh-br-hint">Installing the missing pieces. Downloading Chromium can take a minute…</span>
              ) : null}
              {patchrightError === null ? null : <span className="dsh-br-error" role="alert">{patchrightError}</span>}
              {patchrightNotice === null ? null : <span className="dsh-br-success">{patchrightNotice}</span>}
            </div>
            <div className="dsh-br-setup-actions">
              <button
                type="button"
                className="dsh-br-button"
                disabled={patchrightLoading || patchrightBusy}
                onClick={() => { void refreshPatchright() }}
              >
                {patchrightLoading ? 'Checking…' : 'Recheck'}
              </button>
              {patchright === null
                || !patchright.installed
                || (patchright.browser.kind === 'chromium' && !patchright.browser.ready)
                || patchright.updateAvailable === true
                ? (
                  <button
                    type="button"
                    className="dsh-br-button dsh-br-button-primary"
                    disabled={patchrightBusy || patchright?.canInstall !== true}
                    title={patchright?.canInstall === true ? undefined : patchright?.message}
                    onClick={() => {
                      void installPatchrightSetup(
                        patchright?.updateAvailable === true ? patchright.latestVersion : undefined,
                      )
                    }}
                  >
                    {patchrightBusy
                      ? (patchright?.updateAvailable === true ? 'Updating…' : 'Installing…')
                      : patchright !== null && patchright.updateAvailable === true && patchright.latestVersion !== undefined
                        ? `Update to v${patchright.latestVersion}`
                        : patchright !== null && patchright.installed
                          ? 'Download Chromium'
                          : 'Install patchright'}
                  </button>
                )
                : null}
            </div>
          </div>
        </div>
      </section>

      <section className="dsh-br-card" aria-labelledby={`${baseId}-viewport`}>
        <h3 id={`${baseId}-viewport`}>Viewport</h3>
        <p className="dsh-br-hint">Default page viewport for tabs on spawned browsers.</p>
        <div className="dsh-br-fields">
          {VIEWPORT_FIELDS.map(renderNumericField)}
        </div>
      </section>

      <section className="dsh-br-card" aria-labelledby={`${baseId}-relay`}>
        <h3 id={`${baseId}-relay`}>Relay</h3>
        <p className="dsh-br-hint">Local relay endpoint and optional token for driving your own Chrome tabs through the companion extension.</p>
        <div className="dsh-br-fields">
          {renderTextField(
            'relayUrl',
            'Relay URL',
            'Loopback endpoint for the relay and extension (default http://127.0.0.1:9224).',
            { placeholder: 'http://127.0.0.1:9224' },
          )}
          {renderTextField(
            'relayToken',
            'Relay token',
            'Optional shared token the extension must present on /ext. Leave empty to allow any local extension connection.',
            { placeholder: 'Optional', password: true },
          )}
        </div>
      </section>

      <section className="dsh-br-card" aria-labelledby={`${baseId}-timeout`}>
        <h3 id={`${baseId}-timeout`}>Timeouts</h3>
        <div className="dsh-br-fields">
          {TIMEOUT_FIELDS.map(renderNumericField)}
        </div>
      </section>

      <div className="dsh-br-actions">
        <div className="dsh-br-status" role="status" aria-live="polite">
          {notice === null
            ? null
            : <span className={notice.kind === 'error' ? 'dsh-br-error' : 'dsh-br-success'}>{notice.text}</span>}
        </div>
        <button type="button" className="dsh-br-button" disabled={!canReset} onClick={reset}>
          {overridden.length > 0 ? `Reset ${overridden.length} override${overridden.length === 1 ? '' : 's'}` : 'Reset overrides'}
        </button>
        <button type="button" className="dsh-br-button dsh-br-button-primary" disabled={!canSave} onClick={save}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </div>
  )
}
