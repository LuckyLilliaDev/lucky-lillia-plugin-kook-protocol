import type { Context } from '@luckylillia-dev/plugin-sdk'
import { MessageType, type KookEvent, type KookSystemExtra } from './types.js'

type Logger = ReturnType<Context['logger']>

/** Messages older than 5 minutes before plugin startup are dropped so stale commands are not answered */
export const STALE_AFTER = 5 * 60
const STALE_AFTER_MS = STALE_AFTER * 1000

/**
 * Returns the event timestamp (ms) if the event is subject to the stale cutoff,
 * or `undefined` for interactive/request events that must always be delivered (e.g. button clicks).
 */
export function staleTimestampOf(event: KookEvent): number | undefined {
  if (event.type === MessageType.SYSTEM) {
    const sys = event.extra as KookSystemExtra | undefined
    if (sys?.type === 'message_btn_click') return undefined
  }
  return typeof event.msg_timestamp === 'number' && event.msg_timestamp > 0 ? event.msg_timestamp : undefined
}

/**
 * Serializes incoming KOOK events one by one so plugins observe messages in strict order.
 * Skips offline backlog messages older than STALE_AFTER before startup while keeping button clicks.
 */
export class UpdateQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly since: number
  private skipped = 0

  constructor(
    private readonly handler: (event: KookEvent) => Promise<void>,
    private readonly logger: Logger,
    startedAt = Date.now(),
  ) {
    this.since = startedAt - STALE_AFTER_MS
  }

  push(event: KookEvent) {
    const timestamp = staleTimestampOf(event)
    if (timestamp !== undefined && timestamp < this.since) {
      if (!this.skipped++) this.logger.info('跳过机器人离线期间超过 %d 分钟的旧消息', STALE_AFTER / 60)
      return
    }
    this.tail = this.tail.then(() => this.handler(event)).catch((e) => {
      this.logger.warn('处理事件 %s 失败: %s', event.msg_id || 'unknown', (e as Error).message)
    })
  }

  /** Resolves once all currently queued events have been processed */
  idle(): Promise<void> {
    return this.tail
  }
}
