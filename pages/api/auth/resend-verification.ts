import type { NextApiRequest, NextApiResponse } from 'next'
import { supabaseAdmin } from '../../../lib/supabase'
import { sendVerificationEmail } from '../../../lib/email'
import { appUrl } from '../../../lib/appUrl'
import { checkRateLimit, RATE_LIMITS } from '../../../lib/rateLimit'
import { clientIp } from '../../../lib/clientIp'
import { newVerificationToken } from '../../../lib/emailVerification'

/**
 * Sends the verification email again.
 *
 * This route is the missing half of registration. `create-bakery.ts` swallowed
 * a failed send with the comment "user can request resend later" — and no such
 * path was ever built, so a send that failed for any reason (a wrong key, an
 * unverified sending domain, a mistyped address, a provider hiccup) left an
 * account that existed, could not log in, could not be registered again because
 * the username was taken, and had no way to ask for another email. The only
 * repair was editing the database by hand.
 *
 * The reply never says whether the address is registered. Answering that
 * question truthfully turns this into a way to enumerate customers, and the
 * person who genuinely owns the address learns the answer from their inbox.
 */

const ALWAYS = { ok: true } as const

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).end()
  }

  const raw = (req.body ?? {}).email
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!email || email.length > 200) return res.status(400).json({ error: 'البريد الإلكتروني مطلوب' })

  // Each attempt sends a billable email, so this is limited like a password
  // reset — per address as well as per IP, or one address can be flooded from
  // a rotating source.
  const byIp = await checkRateLimit(`resendverify:ip:${clientIp(req)}`, RATE_LIMITS.passwordReset)
  if (!byIp.allowed) {
    return res.status(429).json({ error: `محاولات كثيرة. حاول بعد ${byIp.retryAfterSec} ثانية.` })
  }
  const byEmail = await checkRateLimit(`resendverify:email:${email}`, RATE_LIMITS.passwordReset)
  if (!byEmail.allowed) return res.status(200).json(ALWAYS)

  try {
    const { data: user, error } = await supabaseAdmin
      .from('users')
      .select('id, email, email_verified')
      .ilike('email', email)
      .maybeSingle()

    if (error) {
      console.error('[resend-verification] lookup failed', error)
      return res.status(500).json({ error: 'تعذّر إرسال الرسالة. حاول لاحقاً.' })
    }

    // Unknown address, or one that is already verified: nothing to send, and
    // the response is the same either way.
    if (!user || user.email_verified || !user.email) return res.status(200).json(ALWAYS)

    // A fresh token replaces the old one, so a link from an earlier email stops
    // working the moment a new one is issued.
    const token = newVerificationToken()
    const { error: updateError } = await supabaseAdmin
      .from('users')
      .update({ email_verification_token: token, email_verification_sent_at: new Date().toISOString() })
      .eq('id', user.id)

    if (updateError) {
      console.error('[resend-verification] could not store the token', user.id, updateError)
      return res.status(500).json({ error: 'تعذّر إرسال الرسالة. حاول لاحقاً.' })
    }

    await sendVerificationEmail(user.email, appUrl(`/api/auth/verify-email?token=${token}`))
    return res.status(200).json(ALWAYS)
  } catch (e) {
    // Loudly, unlike registration: a send that fails here is the failure the
    // user is actively trying to recover from.
    console.error('[resend-verification] send failed', e)
    return res.status(500).json({ error: 'تعذّر إرسال الرسالة. تأكد من البريد أو راسلنا.' })
  }
}
