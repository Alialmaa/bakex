import crypto from 'crypto'

/**
 * The rules a verification link follows.
 *
 * Kept out of the routes so the expiry the email promises and the expiry the
 * server enforces are the same constant. They were not: the message said the
 * link lasted 24 hours and nothing ever checked, so a token worked forever.
 */

export const VERIFICATION_TTL_HOURS = 24
const TTL_MS = VERIFICATION_TTL_HOURS * 3_600_000

export const newVerificationToken = () => crypto.randomBytes(32).toString('hex')

export type TokenState = 'valid' | 'expired'

/**
 * `sentAt` is null for tokens issued before the column existed. Those are
 * treated as valid rather than expiring live accounts retroactively — the
 * point of the change is to stop locking people out, not to lock more out.
 */
export function tokenState(sentAt: string | null | undefined, now: Date = new Date()): TokenState {
  if (!sentAt) return 'valid'
  const issued = Date.parse(sentAt)
  if (Number.isNaN(issued)) return 'valid'
  return now.getTime() - issued > TTL_MS ? 'expired' : 'valid'
}
