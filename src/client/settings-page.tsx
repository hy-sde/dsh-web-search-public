/**
 * Management page for the credential-free public web search provider. Renders
 * the Host settings form for the plugin row and writes only fields whose value
 * changed; the Host validates each write and applies it live.
 */

import { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { PluginUpdateCard } from './plugin-update-card.tsx'

/** Resolved form values for the plugin row's live Config fields. */
export interface WebSearchConfig {
  timeoutMs: number
  engines: string[]
  userAgent: string
  softDeadlineMs: number
  hardDeadlineMs: number
  publicDeadlineMs: number
  browserFallback: boolean
  browserFallbackTimeoutMs: number
  maxRetries: number
  retryDelayMs: number
  failureCooldownMs: number
  engineBackoffMs: number
  maxEngineBackoffMs: number
  relaxPositiveConstraints: boolean
  maxConcurrentPerEngine: number
  snippetMaxChars: number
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
export interface WebSearchSettingsPageProps {
  form: ConfigForm<WebSearchConfig>
}

interface EngineOption {
  readonly id: string
  readonly label: string
}

const ENGINE_OPTIONS: readonly EngineOption[] = [
  { id: 'startpage', label: 'Startpage' },
  { id: 'duckduckgo', label: 'DuckDuckGo' },
  { id: 'ecosia', label: 'Ecosia' },
  { id: 'google', label: 'Google' },
  { id: 'mojeek', label: 'Mojeek' },
]

type NumericKey =
  | 'timeoutMs'
  | 'softDeadlineMs'
  | 'hardDeadlineMs'
  | 'publicDeadlineMs'
  | 'browserFallbackTimeoutMs'
  | 'maxRetries'
  | 'retryDelayMs'
  | 'failureCooldownMs'
  | 'engineBackoffMs'
  | 'maxEngineBackoffMs'
  | 'maxConcurrentPerEngine'
  | 'snippetMaxChars'

interface NumericSpec {
  readonly key: NumericKey
  readonly label: string
  readonly hint: string
  readonly min: number
}

const DEADLINE_FIELDS: readonly NumericSpec[] = [
  {
    key: 'timeoutMs',
    label: 'Per-engine timeout (ms)',
    hint: 'Transport timeout for each engine request.',
    min: 1000,
  },
  {
    key: 'softDeadlineMs',
    label: 'Soft deadline (ms)',
    hint: 'Return once all engines settle, or when this budget passes with at least one successful engine.',
    min: 1,
  },
  {
    key: 'hardDeadlineMs',
    label: 'Hard deadline (ms)',
    hint: 'Overall budget across both search lanes, retries, and backoff. Must be at least the soft deadline.',
    min: 1,
  },
  {
    key: 'publicDeadlineMs',
    label: 'Public lane deadline (ms)',
    hint: 'Upper bound for the public-engine lane before the browser fallback can run. The hard deadline still caps it.',
    min: 1,
  },
]

const FALLBACK_FIELDS: readonly NumericSpec[] = [
  {
    key: 'browserFallbackTimeoutMs',
    label: 'Browser fallback timeout (ms)',
    hint: 'Time budget for the browser-only fallback lane after the public lane fails. The remaining hard deadline caps it.',
    min: 1,
  },
]

const RETRY_FIELDS: readonly NumericSpec[] = [
  {
    key: 'maxRetries',
    label: 'Max retries',
    hint: 'Whole-fan-out retries after retryable transport failures. 0 disables.',
    min: 0,
  },
  {
    key: 'retryDelayMs',
    label: 'Retry delay (ms)',
    hint: 'Base delay before the first retry; doubles per attempt.',
    min: 1,
  },
  {
    key: 'failureCooldownMs',
    label: 'Failure cooldown (ms)',
    hint: 'Fast-fail window after every engine fails. 0 disables.',
    min: 0,
  },
  {
    key: 'engineBackoffMs',
    label: 'Engine backoff (ms)',
    hint: 'Base circuit-breaker window for a challenging or rate-limiting engine. 0 disables.',
    min: 0,
  },
  {
    key: 'maxEngineBackoffMs',
    label: 'Max engine backoff (ms)',
    hint: 'Cap for the doubled breaker window. Must be at least the engine backoff.',
    min: 0,
  },
  {
    key: 'maxConcurrentPerEngine',
    label: 'Max concurrent per engine',
    hint: 'In-flight operations allowed per engine across concurrent searches. 0 disables the limiter.',
    min: 0,
  },
]

const OUTPUT_FIELDS: readonly NumericSpec[] = [
  {
    key: 'snippetMaxChars',
    label: 'Max snippet characters',
    hint: 'Cap each returned source snippet (including the trailing ellipsis) to save model tokens. 0 disables truncation.',
    min: 0,
  },
]

const ALL_NUMERIC_FIELDS: readonly NumericSpec[] = [...DEADLINE_FIELDS, ...FALLBACK_FIELDS, ...RETRY_FIELDS, ...OUTPUT_FIELDS]

const FIELD_KEYS: readonly (keyof WebSearchConfig)[] = [
  'engines',
  'userAgent',
  'timeoutMs',
  'softDeadlineMs',
  'hardDeadlineMs',
  'publicDeadlineMs',
  'browserFallback',
  'browserFallbackTimeoutMs',
  'maxRetries',
  'retryDelayMs',
  'failureCooldownMs',
  'engineBackoffMs',
  'maxEngineBackoffMs',
  'relaxPositiveConstraints',
  'maxConcurrentPerEngine',
  'snippetMaxChars',
]

interface Draft {
  engines: string[]
  userAgent: string
  relaxPositiveConstraints: boolean
  browserFallback: boolean
  timeoutMs: string
  softDeadlineMs: string
  hardDeadlineMs: string
  publicDeadlineMs: string
  browserFallbackTimeoutMs: string
  maxRetries: string
  retryDelayMs: string
  failureCooldownMs: string
  engineBackoffMs: string
  maxEngineBackoffMs: string
  maxConcurrentPerEngine: string
  snippetMaxChars: string
}

interface Validation {
  values?: WebSearchConfig
  errors: Partial<Record<keyof WebSearchConfig, string>>
}

function toDraft(value: WebSearchConfig): Draft {
  return {
    engines: [...value.engines],
    userAgent: value.userAgent,
    relaxPositiveConstraints: value.relaxPositiveConstraints,
    browserFallback: value.browserFallback,
    timeoutMs: String(value.timeoutMs),
    softDeadlineMs: String(value.softDeadlineMs),
    hardDeadlineMs: String(value.hardDeadlineMs),
    publicDeadlineMs: String(value.publicDeadlineMs),
    browserFallbackTimeoutMs: String(value.browserFallbackTimeoutMs),
    maxRetries: String(value.maxRetries),
    retryDelayMs: String(value.retryDelayMs),
    failureCooldownMs: String(value.failureCooldownMs),
    engineBackoffMs: String(value.engineBackoffMs),
    maxEngineBackoffMs: String(value.maxEngineBackoffMs),
    maxConcurrentPerEngine: String(value.maxConcurrentPerEngine),
    snippetMaxChars: String(value.snippetMaxChars),
  }
}

/** Parse and cross-validate the editable draft before writing it to the Host. */
function validate(draft: Draft): Validation {
  const errors: Partial<Record<keyof WebSearchConfig, string>> = {}
  const numbers = {} as Record<NumericKey, number>
  for (const spec of ALL_NUMERIC_FIELDS) {
    const raw = draft[spec.key].trim()
    if (!/^\d+$/.test(raw)) {
      errors[spec.key] = 'Enter a whole number.'
      continue
    }
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed)) {
      errors[spec.key] = 'Enter a whole number.'
      continue
    }
    if (parsed < spec.min) {
      errors[spec.key] = `Must be at least ${spec.min}.`
      continue
    }
    numbers[spec.key] = parsed
  }
  if (draft.engines.length === 0) errors.engines = 'Select at least one engine.'
  if (draft.userAgent.trim().length === 0) errors.userAgent = 'Enter a User-Agent value.'

  const hard = numbers.hardDeadlineMs
  const soft = numbers.softDeadlineMs
  if (hard !== undefined && soft !== undefined && hard < soft) {
    errors.hardDeadlineMs = 'Must be at least the soft deadline.'
  }
  const maxBackoff = numbers.maxEngineBackoffMs
  const backoff = numbers.engineBackoffMs
  if (maxBackoff !== undefined && backoff !== undefined && maxBackoff < backoff) {
    errors.maxEngineBackoffMs = 'Must be at least the engine backoff.'
  }
  if (Object.keys(errors).length > 0) return { errors }
  return {
    errors,
    values: {
      engines: [...draft.engines],
      userAgent: draft.userAgent.trim(),
      relaxPositiveConstraints: draft.relaxPositiveConstraints,
      browserFallback: draft.browserFallback,
      timeoutMs: numbers.timeoutMs,
      softDeadlineMs: numbers.softDeadlineMs,
      hardDeadlineMs: numbers.hardDeadlineMs,
      publicDeadlineMs: numbers.publicDeadlineMs,
      browserFallbackTimeoutMs: numbers.browserFallbackTimeoutMs,
      maxRetries: numbers.maxRetries,
      retryDelayMs: numbers.retryDelayMs,
      failureCooldownMs: numbers.failureCooldownMs,
      engineBackoffMs: numbers.engineBackoffMs,
      maxEngineBackoffMs: numbers.maxEngineBackoffMs,
      maxConcurrentPerEngine: numbers.maxConcurrentPerEngine,
      snippetMaxChars: numbers.snippetMaxChars,
    },
  }
}

function buildOps(values: WebSearchConfig, current: WebSearchConfig): SettingsPathOp[] {
  const ops: SettingsPathOp[] = []
  for (const key of FIELD_KEYS) {
    const left = values[key]
    const right = current[key]
    const same = Array.isArray(left) && Array.isArray(right)
      ? left.length === right.length && left.every((item, index) => item === right[index])
      : left === right
    if (!same) ops.push({ op: 'set', path: [key], value: left })
  }
  return ops
}

const STYLES = `
.dsh-wsp-settings {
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
.dsh-wsp-settings * { box-sizing: border-box; }
.dsh-wsp-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent));
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.25)));
  border-radius: var(--dsw-radius-lg, 16px);
}
.dsh-wsp-card h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
}
.dsh-wsp-card p { margin: 0; }
.dsh-wsp-intro { gap: 6px; }
.dsh-wsp-muted { color: var(--dsw-alias-label-secondary, inherit); }
.dsh-wsp-engines {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
}
.dsh-wsp-check {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-wsp-check input {
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-link, #4d7ef2));
}
.dsh-wsp-check code {
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 11px;
}
.dsh-wsp-check-wide { align-items: flex-start; }
.dsh-wsp-check-wide input { margin-top: 2px; }
.dsh-wsp-check-wide > span { display: flex; flex-direction: column; gap: 2px; }
.dsh-wsp-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px 18px;
}
.dsh-wsp-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-wsp-field-wide { grid-column: 1 / -1; }
.dsh-wsp-field label { font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.dsh-wsp-input, .dsh-wsp-field textarea {
  width: 100%;
  min-height: 32px;
  padding: 7px 9px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35));
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
}
.dsh-wsp-field textarea {
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
.dsh-wsp-input:focus-visible, .dsh-wsp-field textarea:focus-visible, .dsh-wsp-button:focus-visible, .dsh-wsp-check input:focus-visible {
  outline: 2px solid var(--dsw-alias-link, #4d7ef2);
  outline-offset: 1px;
}
.dsh-wsp-input[aria-invalid="true"], .dsh-wsp-field textarea[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #d94b4b);
}
.dsh-wsp-input:disabled, .dsh-wsp-field textarea:disabled, .dsh-wsp-check input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.dsh-wsp-hint { color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; line-height: 1.4; }
.dsh-wsp-error { color: var(--dsw-alias-state-error-primary, #d94b4b); font-size: 12px; }
.dsh-wsp-success { color: var(--dsw-alias-state-success-primary, #1f9d55); font-size: 12px; }
.dsh-wsp-order { color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; }
.dsh-wsp-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.dsh-wsp-status { margin-right: auto; min-height: 18px; }
.dsh-wsp-button {
  padding: 6px 12px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35));
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
.dsh-wsp-button:disabled { opacity: 0.45; cursor: not-allowed; }
.dsh-wsp-button-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-link, #3b6cd4));
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
@media (hover: hover) {
  .dsh-wsp-button:hover:not(:disabled) {
    background: var(--dsw-alias-button-ghost-active-hover, rgba(127, 127, 127, 0.12));
  }
  .dsh-wsp-button-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #305bb8));
  }
}
`

/**
 * Render the Public web search settings page.
 * @param props - Host settings form for the plugin row.
 * @returns Page content for the Settings section or Plugins row page.
 */
export function WebSearchSettingsPage({ form }: WebSearchSettingsPageProps) {
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const getSnapshot = useCallback(() => form.getSnapshot(), [form])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  const baseId = useId()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  const revision = snapshot.revision
  useEffect(() => {
    if (snapshot.status !== 'ready' || snapshot.value === undefined) return
    setDraft(toDraft(snapshot.value))
  }, [revision, snapshot.status, snapshot.value])

  const validation = useMemo<Validation>(
    () => draft === null ? { errors: {} } : validate(draft),
    [draft],
  )
  const currentConfig = snapshot.status === 'ready' ? snapshot.value : undefined
  const ops = useMemo<SettingsPathOp[]>(
    () => validation.values !== undefined && currentConfig !== undefined
      ? buildOps(validation.values, currentConfig)
      : [],
    [validation, currentConfig],
  )
  const overridden = useMemo(() => {
    const user = snapshot.user
    if (typeof user !== 'object' || user === null || Array.isArray(user)) return []
    return FIELD_KEYS.filter(key => Object.hasOwn(user, key))
  }, [snapshot.user])
  const editable = snapshot.status === 'ready' && snapshot.writable && revision !== undefined && !busy
  const canSave = editable && validation.values !== undefined && ops.length > 0
  const canReset = editable && overridden.length > 0

  const setField = <K extends keyof Draft>(key: K, value: Draft[K]): void => {
    setNotice(null)
    setDraft(current => current === null ? current : { ...current, [key]: value })
  }

  const toggleEngine = (id: string, checked: boolean): void => {
    setNotice(null)
    setDraft(current => {
      if (current === null) return current
      if (checked) {
        return current.engines.includes(id) ? current : { ...current, engines: [...current.engines, id] }
      }
      return { ...current, engines: current.engines.filter(engine => engine !== id) }
    })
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
    if (canSave) void runMutation(ops, 'Saved. New searches use the updated configuration.')
  }

  const reset = (): void => {
    if (!canReset) return
    void runMutation(
      overridden.map(key => ({ op: 'unset', path: [key] })),
      'Overrides cleared.',
    )
  }

  if (snapshot.status === 'unavailable') {
    return (
      <div className="dsh-wsp-settings">
        <style>{STYLES}</style>
        <section className="dsh-wsp-card" role="status">
          <p>This profile does not expose the web-search-public configuration form. Ensure the plugin is installed and enabled.</p>
        </section>
        <PluginUpdateCard />
      </div>
    )
  }

  if (draft === null) {
    return (
      <div className="dsh-wsp-settings">
        <style>{STYLES}</style>
        <section className="dsh-wsp-card" role="status">
          <p>Loading configuration…</p>
        </section>
      </div>
    )
  }

  const renderNumericField = (spec: NumericSpec) => {
    const id = `${baseId}-${spec.key}`
    const error = validation.errors[spec.key]
    const hintId = `${id}-hint`
    return (
      <div className="dsh-wsp-field" key={spec.key}>
        <label htmlFor={id}>{spec.label}</label>
        <input
          id={id}
          className="dsh-wsp-input"
          type="number"
          inputMode="numeric"
          step={1}
          min={spec.min}
          value={draft[spec.key]}
          disabled={!editable}
          aria-invalid={error !== undefined}
          aria-describedby={hintId}
          onChange={(event) => { setField(spec.key, event.target.value) }}
        />
        <p id={hintId} className="dsh-wsp-hint">{spec.hint}</p>
        {error === undefined ? null : <p className="dsh-wsp-error" role="alert">{error}</p>}
      </div>
    )
  }

  return (
    <div className="dsh-wsp-settings">
      <style>{STYLES}</style>
      <section className="dsh-wsp-card dsh-wsp-intro">
        <p>Configure the credential-free public web search provider. Changes apply to the next search; in-flight searches finish with the previous configuration.</p>
        <p className="dsh-wsp-muted">
          To route <code>web_search</code> through this provider, select <strong>Public web search</strong> under
          {' '}<strong>Plugins → Built-in plugin settings → Web search and fetch</strong>.
        </p>
        {snapshot.writable ? null : (
          <p className="dsh-wsp-error" role="status">This configuration is read-only in the current profile.</p>
        )}
      </section>

      <section className="dsh-wsp-card" aria-labelledby={`${baseId}-engines`}>
        <h3 id={`${baseId}-engines`}>Search engines</h3>
        <p className="dsh-wsp-hint">Selected engines are queried in parallel. Their order breaks consensus ties; at least one is required.</p>
        <div className="dsh-wsp-engines" role="group" aria-label="Search engines">
          {ENGINE_OPTIONS.map(option => (
            <label key={option.id} className="dsh-wsp-check">
              <input
                type="checkbox"
                checked={draft.engines.includes(option.id)}
                disabled={!editable}
                onChange={(event) => { toggleEngine(option.id, event.target.checked) }}
              />
              <span>{option.label}</span>
              <code>{option.id}</code>
            </label>
          ))}
        </div>
        <p className="dsh-wsp-order">
          Fan-out order: {draft.engines.length > 0
            ? draft.engines.map(id => ENGINE_OPTIONS.find(option => option.id === id)?.label ?? id).join(' → ')
            : 'none'}
        </p>
        {validation.errors.engines === undefined ? null : <p className="dsh-wsp-error" role="alert">{validation.errors.engines}</p>}
      </section>

      <section className="dsh-wsp-card" aria-labelledby={`${baseId}-deadlines`}>
        <h3 id={`${baseId}-deadlines`}>Aggregate deadlines</h3>
        <div className="dsh-wsp-fields">
          {DEADLINE_FIELDS.map(renderNumericField)}
        </div>
      </section>

      <section className="dsh-wsp-card" aria-labelledby={`${baseId}-fallback`}>
        <h3 id={`${baseId}-fallback`}>Browser fallback</h3>
        <label className="dsh-wsp-check dsh-wsp-check-wide">
          <input
            type="checkbox"
            checked={draft.browserFallback}
            disabled={!editable}
            onChange={(event) => { setField('browserFallback', event.target.checked) }}
          />
          <span>
            <strong>Fall back to the host browser when public search fails</strong>
            <span className="dsh-wsp-hint">
              When every public engine fails (or the public lane is cooling down), retry through the mounted
              ctx.browser service. Requires the browser row to be enabled.
            </span>
          </span>
        </label>
        <div className="dsh-wsp-fields">
          {FALLBACK_FIELDS.map(renderNumericField)}
        </div>
      </section>

      <section className="dsh-wsp-card" aria-labelledby={`${baseId}-retries`}>
        <h3 id={`${baseId}-retries`}>Retries and circuit breaker</h3>
        <div className="dsh-wsp-fields">
          {RETRY_FIELDS.map(renderNumericField)}
        </div>
      </section>

      <section className="dsh-wsp-card" aria-labelledby={`${baseId}-output`}>
        <h3 id={`${baseId}-output`}>Result output</h3>
        <div className="dsh-wsp-fields">
          {OUTPUT_FIELDS.map(renderNumericField)}
        </div>
      </section>

      <section className="dsh-wsp-card" aria-labelledby={`${baseId}-behavior`}>
        <h3 id={`${baseId}-behavior`}>Query behavior</h3>
        <label className="dsh-wsp-check dsh-wsp-check-wide">
          <input
            type="checkbox"
            checked={draft.relaxPositiveConstraints}
            disabled={!editable}
            onChange={(event) => { setField('relaxPositiveConstraints', event.target.checked) }}
          />
          <span>
            <strong>Relax positive constraints</strong>
            <span className="dsh-wsp-hint">
              When site:, inurl:, intitle:, intext:, or filetype: would remove every result, keep matches and report the
              relaxation in result notices. Negative filters are never relaxed.
            </span>
          </span>
        </label>
        <div className="dsh-wsp-field dsh-wsp-field-wide">
          <label htmlFor={`${baseId}-userAgent`}>User-Agent</label>
          <textarea
            id={`${baseId}-userAgent`}
            rows={2}
            value={draft.userAgent}
            disabled={!editable}
            aria-invalid={validation.errors.userAgent !== undefined}
            onChange={(event) => { setField('userAgent', event.target.value) }}
          />
          <p className="dsh-wsp-hint">Sent with each request to the public engines.</p>
          {validation.errors.userAgent === undefined
            ? null
            : <p className="dsh-wsp-error" role="alert">{validation.errors.userAgent}</p>}
        </div>
      </section>

      <div className="dsh-wsp-actions">
        <div className="dsh-wsp-status" role="status" aria-live="polite">
          {notice === null
            ? null
            : <span className={notice.kind === 'error' ? 'dsh-wsp-error' : 'dsh-wsp-success'}>{notice.text}</span>}
        </div>
        <button type="button" className="dsh-wsp-button" disabled={!canReset} onClick={reset}>
          {overridden.length > 0 ? `Reset ${overridden.length} override${overridden.length === 1 ? '' : 's'}` : 'Reset overrides'}
        </button>
        <button type="button" className="dsh-wsp-button dsh-wsp-button-primary" disabled={!canSave} onClick={save}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </div>

      <PluginUpdateCard />
    </div>
  )
}
