import type { KookChannel } from './types.js'

/**
 * Channel ID conventions shared across Bot methods and events:
 *
 * - Direct messages: `private:<user_id>` with `channel.type = 1` (DIRECT)
 * - Guild channels: `<channel_id>` with `channel.type = 0` (TEXT), `2` (CATEGORY), or `3` (VOICE)
 */

export const PRIVATE_PREFIX = 'private:'

/** Satori Universal.Channel.Type runtime values */
export const ChannelType = {
  TEXT: 0,
  DIRECT: 1,
  CATEGORY: 2,
  VOICE: 3,
} as const

export interface ChannelTarget {
  isDirect: boolean
  /** User ID for direct chats, or KOOK channel ID for guild channels */
  targetId: string
}

export function privateChannel(userId: string): string {
  return PRIVATE_PREFIX + userId
}

export function isPrivateChannel(channelId: string): boolean {
  return channelId.startsWith(PRIVATE_PREFIX)
}

export function parseChannel(channelId: string): ChannelTarget {
  if (channelId.startsWith(PRIVATE_PREFIX)) {
    return { isDirect: true, targetId: channelId.slice(PRIVATE_PREFIX.length) }
  }
  return { isDirect: false, targetId: channelId }
}

export function kookChannelTypeToSatori(channel: Pick<KookChannel, 'type' | 'is_category'>): number {
  if (channel.is_category === true || channel.is_category === 1 || channel.type === 0) {
    return ChannelType.CATEGORY
  }
  if (channel.type === 2) return ChannelType.VOICE
  return ChannelType.TEXT
}

export function satoriChannelTypeToKook(type?: number): { type?: number; is_category?: number } {
  if (type === ChannelType.CATEGORY) return { is_category: 1 }
  if (type === ChannelType.VOICE) return { type: 2 }
  return { type: 1 }
}

/**
 * Ensures an outbound/inbound HTTP(S) media URL carries no embedded credentials or bot token.
 * Returns undefined for non-http(s) or unparseable URLs.
 */
export function sanitizeMediaUrl(raw: string | undefined, token?: string): string | undefined {
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    url.username = ''
    url.password = ''
    let href = url.href
    if (token && href.includes(token)) href = href.split(token).join('<token>')
    return href
  } catch {
    return undefined
  }
}
