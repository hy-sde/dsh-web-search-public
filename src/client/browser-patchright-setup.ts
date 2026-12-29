/** Browser-side calls to the Host patchright setup route. */

import {
  PATCHRIGHT_SETUP_RELATIVE_URL,
  type PatchrightInstallResponse,
  type PatchrightStatusResponse,
} from '../browser/patchright-protocol.ts'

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
    throw new Error(`Unexpected setup response (HTTP ${String(response.status)})`)
  }
  if (typeof payload !== 'object' || payload === null || typeof (payload as { ok?: unknown }).ok !== 'boolean') {
    throw new Error(`Unexpected setup response (HTTP ${String(response.status)})`)
  }
  return payload
}

/**
 * Ask the Host whether patchright and its browser target are already present.
 * @param signal - optional cancellation for the status request.
 * @returns the decoded Host response.
 */
export async function fetchPatchrightSetupStatus(signal?: AbortSignal): Promise<PatchrightStatusResponse> {
  const payload = await requestJson(PATCHRIGHT_SETUP_RELATIVE_URL, {
    method: 'GET',
    headers: { accept: 'application/json' },
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  })
  return payload as PatchrightStatusResponse
}

/**
 * Ask the Host to install missing patchright pieces, or upgrade to a specific version.
 * @param version - exact patchright version to install/upgrade to; omitted installs only what is missing.
 * @param signal - optional cancellation for the request.
 * @returns the decoded Host response.
 */
export async function runPatchrightSetup(version?: string, signal?: AbortSignal): Promise<PatchrightInstallResponse> {
  const payload = await requestJson(PATCHRIGHT_SETUP_RELATIVE_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: version === undefined ? '{}' : JSON.stringify({ version }),
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  })
  return payload as PatchrightInstallResponse
}
