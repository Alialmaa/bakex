import type { NextApiRequest, NextApiResponse } from 'next'
import { supabaseAdmin } from '../../../lib/supabase'
import { tokenState } from '../../../lib/emailVerification'

/**
 * Turns a link from the verification email into a verified account.
 *
 * Three things were wrong with the version this replaces, and together they
 * produced the worst possible outcome: a page that said the address was
 * confirmed while the database still said it was not.
 *
 *   * Neither query's error was checked. A failed UPDATE still redirected to
 *     the success page, so the only signal anything went wrong was the user
 *     being refused at the login screen afterwards, with no way to tell why.
 *   * The token was cleared on success, so clicking the same link twice — a
 *     mail client prefetching it, a forwarded message, a second tap — found no
 *     row and reported "invalid link" for an account that was perfectly fine.
 *     The "already verified" branch existed but could never be reached.
 *   * The 24-hour expiry the email promised was never enforced.
 *
 * The token is deliberately left in place after verification. It is inert once
 * `email_verified` is true, because that is checked first, and keeping it means
 * a repeat click can still tell the difference between "already done" and
 * "never valid".
 */

const REDIRECT = {
  ok: '/verify-email?success=1',
  already: '/verify-email?success=already',
  invalid: '/verify-email?error=invalid',
  expired: '/verify-email?error=expired',
  failed: '/verify-email?error=failed',
} as const

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return res.status(405).end()

  const raw = req.query.token
  const token = typeof raw === 'string' ? raw.trim() : Array.isArray(raw) ? raw[0]?.trim() : ''
  if (!token) return res.redirect(REDIRECT.invalid)

  const { data: user, error: lookupError } = await supabaseAdmin
    .from('users')
    .select('id, email_verified, email_verification_sent_at')
    .eq('email_verification_token', token)
    .maybeSingle()

  if (lookupError) {
    // A database problem is not the visitor's fault and must not be reported as
    // a bad link — that sends them off to request another one that will fail
    // exactly the same way.
    console.error('[verify-email] lookup failed', lookupError)
    return res.redirect(REDIRECT.failed)
  }

  if (!user) return res.redirect(REDIRECT.invalid)
  if (user.email_verified) return res.redirect(REDIRECT.already)
  if (tokenState(user.email_verification_sent_at) === 'expired') return res.redirect(REDIRECT.expired)

  const { error: updateError } = await supabaseAdmin
    .from('users')
    .update({ email_verified: true })
    .eq('id', user.id)

  if (updateError) {
    console.error('[verify-email] could not mark verified', user.id, updateError)
    return res.redirect(REDIRECT.failed)
  }

  return res.redirect(REDIRECT.ok)
}
