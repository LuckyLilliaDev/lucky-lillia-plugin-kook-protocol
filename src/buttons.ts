import { randomBytes } from 'node:crypto'

/** Callback value prefixes distinguishing command buttons from generic action buttons */
const INLINE = 'llb:i:'
const KEPT = 'llb:k:'
const LIMIT = 128
/** Maximum number of long command texts kept in memory; oldest evicted first */
const KEEP = 2000

/**
 * Maps Satori command buttons onto KOOK CardMessage `return-val` button values.
 * Clicking a command button emits a `message-created` event as if the user sent that command.
 */
export class CommandButtons {
  private kept = new Map<string, string>()

  encode(text: string): string {
    const inline = INLINE + text
    if (Buffer.byteLength(inline) <= LIMIT) return inline
    for (const [key, value] of this.kept) if (value === text) return KEPT + key
    const key = randomBytes(9).toString('base64url')
    this.kept.set(key, text)
    if (this.kept.size > KEEP) this.kept.delete(this.kept.keys().next().value!)
    return KEPT + key
  }

  /** Returns the command text for a command button value, or undefined for other/expired buttons */
  decode(value: string | undefined): string | undefined {
    if (!value) return undefined
    if (value.startsWith(INLINE)) return value.slice(INLINE.length)
    if (value.startsWith(KEPT)) return this.kept.get(value.slice(KEPT.length))
    return undefined
  }

  /** Whether the button value belongs to a command button */
  isCommand(value: string | undefined): boolean {
    return !!value && (value.startsWith(INLINE) || value.startsWith(KEPT))
  }
}
