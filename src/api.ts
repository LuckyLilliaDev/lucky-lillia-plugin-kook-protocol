import type { Http } from '@luckylillia-dev/plugin-sdk'
import type { KookAssetResult, KookResponse } from './types.js'

export interface FetchedFile {
  data: ArrayBuffer
  type: string
  filename: string
}

export async function fetchHttpFile(http: Http, url: string, signal?: AbortSignal): Promise<FetchedFile> {
  const response = await http(url, { method: 'GET', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const type = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  let filename = ''
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd)
    const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd)
    filename = utf8 ? decodeURIComponent(utf8[1]) : (plain?.[1]?.trim() ?? '')
  }
  if (!filename && !url.startsWith('data:')) {
    try {
      const seg = new URL(url).pathname.split('/').pop() ?? ''
      filename = decodeURIComponent(seg)
    } catch {}
  }
  const data = await response.arrayBuffer()
  return { data, type, filename }
}

/** Auth-related KOOK HTTP / business error codes */
const AUTH_ERROR_CODES = new Set([401, 40100, 40101, 40102, 40103])

/** 429 answers up to this many seconds away are waited out and retried */
const MAX_RETRY_AFTER = 30

/** What KOOK API v3 answered with a non-zero `code` or non-2xx status */
export class KookError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly code: number,
    readonly description: string,
    readonly httpStatus: number,
    readonly retryAfter?: number,
  ) {
    super(`KOOK ${method} ${path} 失败 (${code}): ${description}`)
    this.name = 'KookError'
  }

  get isAuthError(): boolean {
    return this.httpStatus === 401 || AUTH_ERROR_CODES.has(this.code)
  }
}

export interface ApiOptions {
  token: string
  /** Origin such as `https://www.kookapp.cn` (trailing `/` or `/api/v3` normalized) */
  endpoint: string
}

export interface RequestOptions {
  params?: Record<string, string | number | boolean | undefined>
  data?: Record<string, unknown> | FormData
  signal?: AbortSignal
}

/** Strips trailing slashes and any duplicate `/api/v3` suffix */
export function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '').replace(/\/api\/v3$/i, '')
}

export function redactSecret(text: string, secret: string): string {
  if (!secret || !text.includes(secret)) return text
  return text.split(secret).join('<token>')
}

/**
 * KOOK Bot API v3 client over `ctx.http`, so the builtin「代理」plugin applies automatically.
 * The Bot Token is sent via `Authorization: Bot <token>` and redacted from all error messages.
 */
export class KookApi {
  readonly baseUrl: string

  constructor(private readonly http: Http, private readonly options: ApiOptions) {
    this.baseUrl = `${normalizeEndpoint(options.endpoint)}/api/v3`
  }

  get<T = any>(path: string, params?: Record<string, string | number | boolean | undefined>, signal?: AbortSignal): Promise<T> {
    return this.request<T>('GET', path, { params, signal })
  }

  post<T = any>(path: string, data?: Record<string, unknown> | FormData, signal?: AbortSignal): Promise<T> {
    return this.request<T>('POST', path, { data, signal })
  }

  async request<T = any>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options: RequestOptions = {}): Promise<T> {
    const cleanPath = path.startsWith('/') ? path : `/${path}`
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, cleanPath, options)
      } catch (e) {
        if (e instanceof KookError && (e.httpStatus === 429 || e.code === 429) && e.retryAfter !== undefined
          && e.retryAfter <= MAX_RETRY_AFTER && attempt < 3 && !options.signal?.aborted) {
          await sleep(Math.max(0, e.retryAfter) * 1000, options.signal)
          continue
        }
        throw e
      }
    }
  }

  /** Uploads a binary file via `POST /api/v3/asset/create` and returns its KOOK CDN URL */
  async uploadAsset(file: Blob, filename: string, signal?: AbortSignal): Promise<string> {
    const form = new FormData()
    form.append('file', file, filename || 'file')
    const result = await this.post<KookAssetResult>('/asset/create', form, signal)
    if (!result?.url) throw new KookError('POST', '/asset/create', 500, '上传资源未返回 URL', 200)
    return result.url
  }

  private async once<T>(method: string, path: string, options: RequestOptions): Promise<T> {
    const url = new URL(this.baseUrl + path)
    if (options.params) {
      for (const [key, value] of Object.entries(options.params)) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
    }

    const headers: Record<string, string> = {
      authorization: `Bot ${this.options.token}`,
    }
    let payload: unknown
    if (options.data instanceof FormData) {
      const encoded = new Response(options.data)
      const ct = encoded.headers.get('content-type')
      if (ct) headers['content-type'] = ct
      payload = await encoded.arrayBuffer()
    } else if (options.data !== undefined && method !== 'GET' && method !== 'HEAD') {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(withoutUndefined(options.data))
    }

    let response: Response
    try {
      response = await this.http(url, {
        method,
        headers,
        ...(payload !== undefined ? { data: payload } : {}),
        signal: options.signal,
      })
    } catch (e) {
      throw this.redactError(e)
    }

    const retryAfter = parseRetryAfter(response.headers)
    let body: KookResponse<T>
    try {
      body = await response.json() as KookResponse<T>
    } catch {
      throw new KookError(method, path, response.status, response.statusText || '返回的不是 JSON', response.status, retryAfter)
    }

    if (response.ok && body && body.code === 0) {
      return body.data
    }
    const code = typeof body?.code === 'number' && body.code !== 0 ? body.code : response.status
    const message = redactSecret(body?.message || response.statusText || '未知错误', this.options.token)
    throw new KookError(method, path, code, message, response.status, retryAfter)
  }

  private redactError(err: unknown): unknown {
    if (!(err instanceof Error)) return err
    const { token } = this.options
    let current: Error | undefined = err
    const seen = new Set<unknown>()
    while (current && !seen.has(current)) {
      seen.add(current)
      current.message = redactSecret(current.message, token)
      current = current.cause instanceof Error ? current.cause : undefined
    }
    return err
  }
}

function parseRetryAfter(headers: Headers): number | undefined {
  const reset = headers.get('x-rate-limit-reset')
  if (reset !== null) {
    const seconds = Number(reset)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds
  }
  const header = headers.get('retry-after')
  if (header !== null) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds
  }
  return undefined
}

function withoutUndefined(data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}
