/** Browser-side calls to the Host plugin self-update route. */

import {
  UPDATE_RELATIVE_URL,
  type PluginUpdateCheckResponse,
  type PluginUpdateInstallResponse,
  type PluginUpdateStatusResponse,
} from '../update-protocol.ts'

type PageTransportFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

interface PageTransportGlobal {
  __DSH_TRANSPORT__?: { fetch?: PageTransportFetch }
}

function carrier(): PageTransportFetch {
  return (globalThis as PageTransportGlobal).__DSH_TRANSPORT__?.fetch
    ?? ((input, init) => fetch(input, init))
}

async function requestJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await carrier()(new URL(url, document.baseURI), init)
  const text = await response.text()
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`Unexpected update response (HTTP ${String(response.status)})`)
  }
  if (typeof payload !== 'object' || payload === null || typeof (payload as { ok?: unknown }).ok !== 'boolean') {
    throw new Error(`Unexpected update response (HTTP ${String(response.status)})`)
  }
  return payload
}

/**
 * Read the Host's cached update status without checking the registry.
 * @param signal - optional cancellation for the status request.
 * @returns the decoded Host response.
 */
export async function fetchPluginUpdateStatus(signal?: AbortSignal): Promise<PluginUpdateStatusResponse> {
  const payload = await requestJson(UPDATE_RELATIVE_URL, {
    method: 'GET',
    headers: { accept: 'application/json' },
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  })
  return payload as PluginUpdateStatusResponse
}

/**
 * Ask the Host to check the registry for newer versions.
 * @param signal - optional cancellation for the check request.
 * @returns the decoded Host response.
 */
export async function checkPluginUpdates(signal?: AbortSignal): Promise<PluginUpdateCheckResponse> {
  const payload = await requestJson(UPDATE_RELATIVE_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'check' }),
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  })
  return payload as PluginUpdateCheckResponse
}

/**
 * Ask the Host to install one newer version.
 * @param version - exact semver to install.
 * @param signal - optional cancellation for the install request.
 * @returns the decoded Host response.
 */
export async function installPluginUpdate(version: string, signal?: AbortSignal): Promise<PluginUpdateInstallResponse> {
  const payload = await requestJson(UPDATE_RELATIVE_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'install', version }),
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  })
  return payload as PluginUpdateInstallResponse
}
