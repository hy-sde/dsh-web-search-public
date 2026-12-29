/**
 * Self-update card for the Public web search settings page. Shows the
 * installed version, checks the npm registry through the Host route, and
 * installs a newer compatible version through DSH's plugin manager (or the
 * profile package manager on older DSH builds).
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { PluginUpdateStatus, PluginUpdateVersion } from '../update-protocol.ts'
import {
  checkPluginUpdates,
  fetchPluginUpdateStatus,
  installPluginUpdate,
} from './plugin-update.ts'

const UPDATE_STYLES = `
.dsh-wsp-update-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.dsh-wsp-update-row label {
  min-width: 120px;
  font-weight: 600;
}
.dsh-wsp-update select {
  min-width: 220px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.35));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  font: inherit;
}
.dsh-wsp-update-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
`

function versionLabel(version: PluginUpdateVersion): string {
  const tags = version.tags.length > 0 ? ` (${version.tags.join(', ')})` : ''
  const incompatible = version.incompatible === undefined ? '' : ' — incompatible'
  const deprecated = version.deprecated === undefined ? '' : ' — deprecated'
  const bundle = version.bundle ? '' : ' — not a bundle'
  return `v${version.version}${tags}${incompatible}${deprecated}${bundle}`
}

/** Render the plugin self-update card. */
export function PluginUpdateCard() {
  const selectId = useId()
  const [status, setStatus] = useState<PluginUpdateStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [checking, setChecking] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [selectedVersion, setSelectedVersion] = useState('')
  const autoChecked = useRef(false)

  const loadStatus = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const response = await fetchPluginUpdateStatus()
      if (response.ok) {
        setStatus(response.status)
        setError(null)
      } else {
        setError(response.error)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  const runCheck = useCallback(async (): Promise<void> => {
    setChecking(true)
    setError(null)
    setNotice(null)
    try {
      const response = await checkPluginUpdates()
      if (response.status !== undefined) setStatus(response.status)
      if (response.ok) setNotice('Checked for updates.')
      else setError(response.error)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  useEffect(() => {
    if (autoChecked.current || status === null) return
    if (!status.canUpdate || status.lastCheckAt !== undefined) return
    autoChecked.current = true
    void runCheck()
  }, [status, runCheck])

  useEffect(() => {
    if (status === null) return
    const compatible = status.versions.filter(version => version.bundle && version.incompatible === undefined && version.deprecated === undefined)
    if (compatible.length === 0) {
      setSelectedVersion('')
      return
    }
    setSelectedVersion(current => compatible.some(version => version.version === current)
      ? current
      : (status.latest ?? compatible[0]!.version))
  }, [status])

  const selected = status?.versions.find(version => version.version === selectedVersion)
  const canInstall = selected !== undefined
    && selected.bundle
    && selected.incompatible === undefined
    && selected.deprecated === undefined
    && !checking
    && !updating

  const runInstall = async (): Promise<void> => {
    if (!canInstall || selectedVersion.length === 0) return
    setUpdating(true)
    setError(null)
    setNotice(null)
    try {
      const response = await installPluginUpdate(selectedVersion)
      if ('already' in response) {
        setNotice('An update is already in progress.')
        return
      }
      if (response.ok) {
        const result = response.result
        setStatus((current) => {
          if (current === null) return current
          const { latest: _latest, lastCheckAt: _lastCheckAt, ...rest } = current
          return {
            ...rest,
            installedVersion: result.to,
            restartRequired: result.restartRequired,
            versions: [],
            message: result.message,
          }
        })
        setNotice(result.message)
        return
      }
      setError(response.error)
      if (response.result !== undefined) {
        const result = response.result
        setStatus(current => current === null ? current : {
          ...current,
          installedVersion: result.to,
          restartRequired: result.restartRequired,
          message: result.message,
        })
      }
    } catch (caught) {
      setError(`Update request failed: ${caught instanceof Error ? caught.message : String(caught)}. If the plugin reloaded, reload this page to see the new version.`)
    } finally {
      setUpdating(false)
    }
  }

  return (
    <section className="dsh-wsp-card dsh-wsp-update" aria-labelledby={`${selectId}-title`}>
      <style>{UPDATE_STYLES}</style>
      <h3 id={`${selectId}-title`}>Plugin updates</h3>
      <p className="dsh-wsp-hint">
        Update <code>@hy-sde-org/dsh-web-search-public</code> from the npm registry. DSH&apos;s plugin manager handles
        compatibility checks and rollback when available.
      </p>
      {loading && status === null ? <p className="dsh-wsp-hint">Loading update status…</p> : null}
      {status === null ? null : (
        <div className="dsh-wsp-update-body">
          <div className="dsh-wsp-update-row">
            <span>Installed</span>
            <code>v{status.installedVersion}</code>
          </div>
          {status.restartRequired ? (
            <p className="dsh-wsp-error" role="status">
              Running v{status.runningVersion}; restart DSH to finish the update.
            </p>
          ) : null}
          {!status.canUpdate ? (
            <p className="dsh-wsp-hint">{status.message ?? 'This profile does not expose a plugin update mechanism.'}</p>
          ) : (
            <>
              {status.versions.length > 0 ? (
                <div className="dsh-wsp-update-row">
                  <label htmlFor={selectId}>Newer version</label>
                  <select
                    id={selectId}
                    value={selectedVersion}
                    disabled={checking || updating}
                    onChange={(event) => { setSelectedVersion(event.target.value) }}
                  >
                    {status.versions.map(version => (
                      <option
                        key={version.version}
                        value={version.version}
                        disabled={!version.bundle || version.incompatible !== undefined || version.deprecated !== undefined}
                      >
                        {versionLabel(version)}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              {status.versions.length === 0 && status.lastCheckAt !== undefined && error === null ? (
                <p className="dsh-wsp-hint">{status.message ?? 'No newer version is available.'}</p>
              ) : null}
              {status.versions.length > 0 && status.latest === undefined ? (
                <p className="dsh-wsp-hint">Newer versions exist, but none is compatible with this DSH version.</p>
              ) : null}
              <div className="dsh-wsp-update-actions">
                <button
                  type="button"
                  className="dsh-wsp-button"
                  disabled={checking || updating}
                  onClick={() => { void runCheck() }}
                >
                  {checking ? 'Checking…' : 'Check for updates'}
                </button>
                {status.latest === undefined ? null : (
                  <button
                    type="button"
                    className="dsh-wsp-button dsh-wsp-button-primary"
                    disabled={!canInstall}
                    onClick={() => { void runInstall() }}
                  >
                    {updating ? 'Updating…' : `Update to v${selectedVersion || status.latest}`}
                  </button>
                )}
              </div>
            </>
          )}
          {status.lastCheckAt === undefined ? null : (
            <p className="dsh-wsp-hint">Last checked {new Date(status.lastCheckAt).toLocaleString()}.</p>
          )}
        </div>
      )}
      {error === null ? null : <p className="dsh-wsp-error" role="alert">{error}</p>}
      {notice === null ? null : <p className="dsh-wsp-success" role="status">{notice}</p>}
    </section>
  )
}
