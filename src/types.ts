/** KOOK Bot API v3 and Gateway v3 wire types. */

export const MessageType = {
  TEXT: 1,
  IMAGE: 2,
  VIDEO: 3,
  FILE: 4,
  AUDIO: 8,
  KMARKDOWN: 9,
  CARD: 10,
  SYSTEM: 255,
} as const

export type MessageTypeValue = (typeof MessageType)[keyof typeof MessageType]

export const GatewaySignal = {
  EVENT: 0,
  HELLO: 1,
  PING: 2,
  PONG: 3,
  RESUME: 4,
  RECONNECT: 5,
  RESUME_ACK: 6,
} as const

export type GatewaySignalValue = (typeof GatewaySignal)[keyof typeof GatewaySignal]

/** Standard KOOK HTTP API envelope */
export interface KookResponse<T = unknown> {
  code: number
  message: string
  data: T
}

export interface KookListMeta {
  page: number
  page_total: number
  page_size: number
  total: number
}

export interface KookListData<T> {
  items: T[]
  meta?: KookListMeta
  sort?: Record<string, number>
}

export interface KookUser {
  id: string
  username: string
  nickname?: string
  identify_num?: string
  online?: boolean
  os?: string
  bot?: boolean
  status?: number
  avatar?: string
  vip_avatar?: string
  banner?: string
  mobile_verified?: boolean
  roles?: number[]
  is_sys?: boolean
  joined_at?: number
  active_time?: number
}

export interface KookRole {
  role_id: number
  name: string
  color?: number
  position?: number
  hoist?: number
  mentionable?: number
  permissions?: number
}

export interface KookGuild {
  id: string
  name: string
  topic?: string
  user_id?: string
  icon?: string
  notify_type?: number
  region?: string
  enable_open?: boolean
  open_id?: string
  default_channel_id?: string
  welcome_channel_id?: string
  roles?: KookRole[]
  channels?: KookChannel[]
}

export interface KookChannel {
  id: string
  name: string
  user_id?: string
  guild_id?: string
  topic?: string
  is_category?: boolean | number
  parent_id?: string
  level?: number
  slow_mode?: number
  /** 1: text, 2: voice, 0: category */
  type: number
  permission_sync?: number
  has_password?: boolean
}

export interface KookAttachment {
  type: string
  url: string
  name?: string
  size?: number
  file_type?: string
  duration?: number
  width?: number
  height?: number
}

export interface KookQuote {
  id: string
  type?: number
  content?: string
  create_at?: number
  author?: KookUser
}

export interface KookEmoji {
  id: string
  name?: string
}

export interface KookMentionPart {
  id: string
  username: string
  full_name?: string
  avatar?: string
}

export interface KookMentionRolePart {
  role_id: number
  name: string
  color?: number
  position?: number
  hoist?: number
  mentionable?: number
  permissions?: number
}

export interface KookKMarkdownInfo {
  raw_content?: string
  mention_part?: KookMentionPart[]
  mention_role_part?: KookMentionRolePart[]
}

export interface KookMessageItem {
  id: string
  type: number
  content: string
  mention?: string[]
  mention_all?: boolean
  mention_roles?: number[]
  mention_here?: boolean
  embeds?: unknown[]
  attachments?: KookAttachment | null
  create_at: number
  updated_at?: number
  reactions?: Array<{ emoji: KookEmoji; count: number; me?: boolean }>
  author: KookUser
  image_name?: string
  read_status?: boolean
  quote?: KookQuote | null
  mention_info?: {
    mention_part?: KookMentionPart[]
    mention_role_part?: KookMentionRolePart[]
  }
}

export interface KookCreateMessageResult {
  msg_id: string
  msg_timestamp: number
  nonce?: string
}

export interface KookUserChat {
  code: string
  last_read_time?: number
  latest_msg_time?: number
  unread_count?: number
  is_friend?: boolean
  is_blocked?: boolean
  is_target_blocked?: boolean
  target_info?: KookUser
}

export interface KookGatewayIndex {
  url: string
}

export interface KookAssetResult {
  url: string
}

export interface KookMessageExtra {
  type: number
  guild_id?: string
  channel_name?: string
  code?: string
  mention?: string[]
  mention_all?: boolean
  mention_roles?: number[]
  mention_here?: boolean
  author?: KookUser
  attachments?: KookAttachment | null
  quote?: KookQuote | null
  kmarkdown?: KookKMarkdownInfo
}

export interface KookSystemExtra {
  type: string
  body: Record<string, any>
}

export interface KookEvent {
  channel_type: 'GROUP' | 'PERSON' | 'BROADCAST'
  type: number
  target_id: string
  author_id: string
  content: string
  msg_id: string
  msg_timestamp: number
  nonce?: string
  extra: KookMessageExtra | KookSystemExtra
}

export interface GatewayPacket {
  s: number
  d?: any
  sn?: number
}

export interface CardText {
  type: 'plain-text' | 'kmarkdown'
  content: string
  emoji?: boolean
}

export interface CardImage {
  type: 'image'
  src: string
  alt?: string
  size?: 'sm' | 'lg'
  circle?: boolean
}

export interface CardButton {
  type: 'button'
  theme?: 'primary' | 'success' | 'danger' | 'warning' | 'info' | 'secondary'
  value: string
  click?: 'link' | 'return-val'
  text: CardText
}

export type CardModule =
  | { type: 'header'; text: CardText }
  | { type: 'section'; text: CardText; mode?: 'left' | 'right'; accessory?: CardImage | CardButton }
  | { type: 'image-group'; elements: CardImage[] }
  | { type: 'container'; elements: CardImage[] }
  | { type: 'action-group'; elements: CardButton[] }
  | { type: 'context'; elements: Array<CardText | CardImage> }
  | { type: 'divider' }
  | { type: 'file' | 'audio' | 'video'; src: string; title?: string; cover?: string }

export interface CardObject {
  type: 'card'
  theme?: 'primary' | 'success' | 'danger' | 'warning' | 'info' | 'secondary' | 'none'
  color?: string
  size?: 'sm' | 'lg'
  modules: CardModule[]
}
