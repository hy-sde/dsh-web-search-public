/**
 * Shared anonymous HTML fetch used by the credential-free engines.
 * @module @hy-sde-org/dsh-web-search-public/engines/http
 */

import { EngineSearchFailure } from '../types.ts'

/** Maximum decoded response bytes accepted from one plain-fetch engine request. */
export const MAX_HTML_BYTES = 2 * 1024 * 1024

/**
 * Decode an HTML body honoring the declared charset (Content-Type header,
 * then, for HTML or untyped bodies, a cheap `<meta charset>` sniff), falling
 * back to UTF-8. A JSON/text payload quoting a `<meta charset>` tag is never
 * re-decoded from that quoted markup.
 */
export function decodeHtmlBody(bytes: Uint8Array, contentType: string | null): string {
  let label = contentType === null ? undefined : /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType)?.[1]
  if (label === undefined && (contentType === null || contentType.trim() === '' || /html/i.test(contentType))) {
    // All charsets we can decode are ASCII-compatible in the prefix, so a
    // latin1 view of the first 2KB is enough to find a <meta charset>.
    label = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(
      new TextDecoder('latin1').decode(bytes.subarray(0, 2048)),
    )?.[1]
  }
  if (label !== undefined && !/^utf-?8$/i.test(label)) {
    try {
      return new TextDecoder(label).decode(bytes)
    } catch {
      // Unknown/unsupported label — fall back to UTF-8.
    }
  }
  // TextDecoder drops a leading BOM and defaults to UTF-8.
  return new TextDecoder().decode(bytes)
}

/** Read one response body without buffering more than {@link MAX_HTML_BYTES}. */
export async function readHtmlResponse(response: Response): Promise<string> {
  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null && Number(declaredLength) > MAX_HTML_BYTES) {
    await response.body?.cancel()
    throw new EngineSearchFailure(
      'invalidResponse',
      `response exceeded the ${MAX_HTML_BYTES}-byte HTML limit`,
    )
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  // One buffer grown up to the cap: a body delivered as many tiny (or empty)
  // chunks must not retain one object per chunk.
  let buffer = new Uint8Array(Math.min(MAX_HTML_BYTES, 64 * 1024))
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const accepted = Math.min(value.byteLength, MAX_HTML_BYTES - length)
      if (length + accepted > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(MAX_HTML_BYTES, Math.max(length + accepted, buffer.byteLength * 2)))
        grown.set(buffer.subarray(0, length))
        buffer = grown
      }
      buffer.set(value.subarray(0, accepted), length)
      length += accepted
      if (accepted < value.byteLength) {
        await reader.cancel()
        throw new EngineSearchFailure(
          'invalidResponse',
          `response exceeded the ${MAX_HTML_BYTES}-byte HTML limit`,
        )
      }
    }
  } finally {
    reader.releaseLock()
  }
  return decodeHtmlBody(buffer.subarray(0, length), response.headers.get('content-type'))
}

/**
 * A fetched response: body text plus the classification inputs (status,
 * `cf-mitigated` and `content-type` headers) the challenge scanner needs.
 */
export interface FetchedHtml {
  html: string
  status: number
  /** `cf-mitigated` header value, or `null` when the response had none. */
  cfMitigated: string | null
  /** `content-type` header value, or `null` when the response had none. */
  contentType: string | null
}

export interface FetchHtmlOptions {
  url: string
  method?: 'GET' | 'POST'
  /** Form-encoded request body (POST only). */
  body?: string
  /** Extra headers merged over the base set. */
  headers?: Readonly<Record<string, string>>
  userAgent: string
  signal?: AbortSignal | undefined
}

/**
 * Fetch and return the response body text plus classification metadata.
 * Redirects are rejected before any `Location` target is contacted (the
 * web-package AGENTS.md rule). The body is read BEFORE status is judged so
 * callers can classify non-2xx pages (challenge walls are non-2xx bodies):
 * use {@link isOkStatus} and the engines/challenge.ts scanner on the
 * returned {@link FetchedHtml}; a plain non-2xx without challenge evidence
 * fails with an {@link EngineSearchFailure} carrying the status (4xx
 * hard-blocks that engine, 5xx is retryable). Redirect rejections and network
 * failures propagate as `TypeError`s — the provider's legacy signatures
 * classify them as retryable transport problems.
 */
export async function fetchHtml(options: FetchHtmlOptions): Promise<FetchedHtml> {
  const headers: Record<string, string> = {
    'user-agent': options.userAgent,
    accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
    'accept-language': 'en-US,en;q=0.8',
    ...options.headers,
  }
  if (options.method === 'POST' && options.body !== undefined && !('content-type' in headers)) {
    headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
  }
  const init: RequestInit = { method: options.method ?? 'GET', headers, redirect: 'error' }
  if (options.body !== undefined) init.body = options.body
  if (options.signal !== undefined) init.signal = options.signal
  const response = await fetch(options.url, init)
  return {
    html: await readHtmlResponse(response),
    status: response.status,
    cfMitigated: response.headers.get('cf-mitigated'),
    contentType: response.headers.get('content-type'),
  }
}

/** Whether a response status counts as successful (2xx). */
export function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300
}
