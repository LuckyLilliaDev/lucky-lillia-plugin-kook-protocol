import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Http } from '@luckylillia-dev/plugin-sdk'
import { fetchHttpFile } from './api.js'

const MB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'application/pdf': '.pdf',
}

export interface MediaItem {
  url: string
  name?: string
  size?: number
}

/**
 * Optionally downloads inbound KOOK media into `ctx.storage.dir('bot', sid)/media` as `file://` URLs,
 * capping per-file size and expiring old files periodically.
 */
export class MediaStore {
  /** sha256(url) prefix → file name on disk */
  private known?: Map<string, string>
  private pending = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly http: Http,
    private readonly directory: () => Promise<string>,
    private readonly maxSizeMb: number,
    private readonly warn: (message: string) => void,
  ) {}

  private async dir(): Promise<string> {
    const dir = path.join(await this.directory(), 'media')
    if (!this.known) {
      await mkdir(dir, { recursive: true })
      this.known = new Map()
      for (const name of await readdir(dir)) this.known.set(stem(name), name)
    }
    return dir
  }

  /** Downloads `item.url` if within limit, returning a `file://` URL or `undefined` on skip/failure */
  async url(item: MediaItem): Promise<string | undefined> {
    if (this.maxSizeMb <= 0) return undefined
    if (item.size !== undefined && item.size > this.maxSizeMb * MB) return undefined
    const id = keyOf(item.url)
    let task = this.pending.get(id)
    if (!task) {
      task = this.download(id, item).finally(() => this.pending.delete(id))
      this.pending.set(id, task)
    }
    return task
  }

  private async download(id: string, item: MediaItem): Promise<string | undefined> {
    const dir = await this.dir()
    const cached = this.known!.get(id)
    if (cached) return pathToFileURL(path.join(dir, cached)).href
    try {
      const data = await fetchHttpFile(this.http, item.url)
      if (data.data.byteLength > this.maxSizeMb * MB) return undefined
      const ext = extOf(item.name) || extFromUrl(item.url) || extOf(data.filename) || MIME_EXT[data.type.split(';')[0].trim().toLowerCase()] || ''
      const fileName = id + ext
      await writeFile(path.join(dir, fileName), Buffer.from(data.data))
      this.known!.set(id, fileName)
      return pathToFileURL(path.join(dir, fileName)).href
    } catch (e) {
      this.warn(`下载媒体 ${item.name ?? id} 失败: ${(e as Error).message}`)
      return undefined
    }
  }

  /** Removes files older than `days` days */
  async cleanup(days: number): Promise<void> {
    const dir = await this.dir()
    const before = Date.now() - days * DAY
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.mtimeMs >= before) continue
      await rm(full, { force: true })
      this.known!.delete(stem(name))
    }
  }
}

function keyOf(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 32)
}

function stem(name: string): string {
  const ext = path.extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

function extOf(name?: string): string {
  return name ? path.extname(name).replace(/[^.\w]/g, '') : ''
}

function extFromUrl(raw: string): string {
  try {
    return extOf(new URL(raw).pathname)
  } catch {
    return ''
  }
}
