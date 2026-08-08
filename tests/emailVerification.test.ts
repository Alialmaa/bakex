import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { db, resetDb, seed, failWith, outbox, resetOutbox, failMail } from './support/db'
import { tokenState, newVerificationToken, VERIFICATION_TTL_HOURS } from '../lib/emailVerification'
import { resetRateLimit } from '../lib/rateLimit'
import verify from '../pages/api/auth/verify-email'
import resend from '../pages/api/auth/resend-verification'

/**
 * The failure this covers had already happened: an account was created, the
 * link was clicked, the page said the address was confirmed, and the database
 * still said it was not — because neither query's error was ever checked. A
 * customer in that state cannot log in, cannot register again because the
 * username is taken, and had no way to ask for another email.
 */

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

const IP = '10.0.0.1'
const EMAIL = 'ali@example.com'

function mock(method: string, opts: { query?: any; body?: any } = {}) {
  const req: any = {
    method, query: opts.query ?? {}, body: opts.body,
    headers: { 'x-forwarded-for': IP }, socket: {},
  }
  const res: any = {
    code: 200, body: null, location: null as string | null, headers: {},
    status(c: number) { res.code = c; return res },
    json(b: any) { res.body = b; return res },
    redirect(url: string) { res.location = url; res.code = 307; return res },
    end() { return res },
    setHeader(k: string, v: any) { res.headers[k] = v; return res },
  }
  return { req, res }
}

describe('tokenState', () => {
  test('a fresh token is valid', () => {
    assert.equal(tokenState(hoursAgo(1)), 'valid')
  })

  test('expires at the hour the email promises', () => {
    assert.equal(tokenState(hoursAgo(VERIFICATION_TTL_HOURS - 1)), 'valid')
    assert.equal(tokenState(hoursAgo(VERIFICATION_TTL_HOURS + 1)), 'expired')
  })

  test('a token issued before the column existed is not expired retroactively', () => {
    // The point of the change is to stop locking people out, not to lock more.
    assert.equal(tokenState(null), 'valid')
    assert.equal(tokenState(undefined), 'valid')
    assert.equal(tokenState('not a date'), 'valid')
  })
})

describe('newVerificationToken', () => {
  test('is long enough that guessing is not a threat', () => {
    assert.equal(newVerificationToken().length, 64)
  })

  test('does not repeat', () => {
    const seen = new Set(Array.from({ length: 200 }, newVerificationToken))
    assert.equal(seen.size, 200)
  })
})

const USER = () => ({
  id: 'u1', name: 'علي', email: 'ali@example.com',
  email_verified: false,
  email_verification_token: 'tok-abc',
  email_verification_sent_at: hoursAgo(1),
})

beforeEach(async () => {
  resetDb()
  resetOutbox()
  seed('users', [USER()])
  // With no rpc stub the limiter falls back to an in-process counter, which
  // outlives a test. Left alone, the sixth resend in this file gets a 429 and
  // the failure looks like a bug in the route.
  await resetRateLimit(`resendverify:ip:${IP}`)
  await resetRateLimit(`resendverify:email:${EMAIL}`)
})

describe('GET /api/auth/verify-email', () => {
  test('marks the address verified', async () => {
    const { req, res } = mock('GET', { query: { token: 'tok-abc' } })
    await verify(req, res)
    assert.equal(res.location, '/verify-email?success=1')
    assert.equal(db().tables['users'][0].email_verified, true)
  })

  test('a second click says "already", not "invalid"', async () => {
    // The token is kept after verification for exactly this reason. Clearing it
    // meant a prefetching mail client, a forwarded message or a second tap
    // reported a broken link for a perfectly good account.
    const first = mock('GET', { query: { token: 'tok-abc' } })
    await verify(first.req, first.res)
    const second = mock('GET', { query: { token: 'tok-abc' } })
    await verify(second.req, second.res)
    assert.equal(second.res.location, '/verify-email?success=already')
  })

  test('a token nobody holds is invalid', async () => {
    const { req, res } = mock('GET', { query: { token: 'made-up' } })
    await verify(req, res)
    assert.equal(res.location, '/verify-email?error=invalid')
    assert.equal(db().tables['users'][0].email_verified, false)
  })

  test('a missing token is invalid rather than a crash', async () => {
    for (const query of [{}, { token: '' }, { token: '   ' }]) {
      const { req, res } = mock('GET', { query })
      await verify(req, res)
      assert.equal(res.location, '/verify-email?error=invalid', JSON.stringify(query))
    }
  })

  test('a link older than the promised window is expired, not invalid', async () => {
    // Two different problems with two different answers: one is "ask for
    // another", the other is "this never worked".
    seed('users', [{ ...USER(), email_verification_sent_at: hoursAgo(VERIFICATION_TTL_HOURS + 2) }])
    const { req, res } = mock('GET', { query: { token: 'tok-abc' } })
    await verify(req, res)
    assert.equal(res.location, '/verify-email?error=expired')
    assert.equal(db().tables['users'][0].email_verified, false)
  })

  test('a database failure never reports success', async () => {
    // This is the bug itself: the update error was discarded and the page
    // announced a confirmation that had not happened.
    failWith('users:update', 'connection reset')
    const { req, res } = mock('GET', { query: { token: 'tok-abc' } })
    await verify(req, res)
    assert.equal(res.location, '/verify-email?error=failed')
    assert.equal(db().tables['users'][0].email_verified, false)
  })

  test('a failed lookup is our failure, not a bad link', async () => {
    failWith('users:select', 'timeout')
    const { req, res } = mock('GET', { query: { token: 'tok-abc' } })
    await verify(req, res)
    assert.equal(res.location, '/verify-email?error=failed',
      'telling them the link is bad sends them to fetch another that fails the same way')
  })

  test('POST is not a way in', async () => {
    const { req, res } = mock('POST', { query: { token: 'tok-abc' } })
    await verify(req, res)
    assert.equal(res.code, 405)
  })
})

describe('POST /api/auth/resend-verification', () => {
  test('issues a new token, which retires the old link', async () => {
    const before = db().tables['users'][0].email_verification_token
    const { req, res } = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(req, res)
    assert.equal(res.code, 200)
    const after = db().tables['users'][0].email_verification_token
    assert.notEqual(after, before)
    assert.equal(after.length, 64)
  })

  test('the old link stops working once a new one is issued', async () => {
    const r = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(r.req, r.res)
    const { req, res } = mock('GET', { query: { token: 'tok-abc' } })
    await verify(req, res)
    assert.equal(res.location, '/verify-email?error=invalid')
  })

  test('the new link works', async () => {
    const r = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(r.req, r.res)
    const token = db().tables['users'][0].email_verification_token
    const { req, res } = mock('GET', { query: { token } })
    await verify(req, res)
    assert.equal(res.location, '/verify-email?success=1')
  })

  test('matches the address whatever case it was typed in', async () => {
    const { req, res } = mock('POST', { body: { email: '  ALI@Example.com ' } })
    await resend(req, res)
    assert.equal(res.code, 200)
    assert.notEqual(db().tables['users'][0].email_verification_token, 'tok-abc')
  })

  test('an unknown address gets the same answer as a known one', async () => {
    // Otherwise this becomes a way to find out who your customers are.
    const known = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(known.req, known.res)
    const unknown = mock('POST', { body: { email: 'nobody@example.com' } })
    await resend(unknown.req, unknown.res)
    assert.equal(unknown.res.code, known.res.code)
    assert.deepEqual(unknown.res.body, known.res.body)
  })

  test('an already verified address is left alone', async () => {
    seed('users', [{ ...USER(), email_verified: true }])
    const { req, res } = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(req, res)
    assert.equal(res.code, 200)
    assert.equal(db().tables['users'][0].email_verification_token, 'tok-abc', 'unchanged')
  })

  test('rejects a request with no address', async () => {
    for (const body of [{}, { email: '' }, { email: 123 }]) {
      const { req, res } = mock('POST', { body })
      await resend(req, res)
      assert.equal(res.code, 400, JSON.stringify(body))
    }
  })

  test('GET is not a way in', async () => {
    const { req, res } = mock('GET', { body: { email: 'ali@example.com' } })
    await resend(req, res)
    assert.equal(res.code, 405)
  })

  test('a database failure is reported rather than silently claimed as sent', async () => {
    failWith('users:update', 'write failed')
    const { req, res } = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(req, res)
    assert.equal(res.code, 500)
    assert.equal(outbox().length, 0)
  })

  test('actually sends, to the stored address, with the new link', async () => {
    const { req, res } = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(req, res)
    assert.equal(outbox().length, 1)
    const mail = outbox()[0]
    assert.equal(mail.kind, 'verification')
    assert.equal(mail.to, 'ali@example.com')
    assert.ok(mail.link.includes(db().tables['users'][0].email_verification_token))
  })

  test('a failed send is reported, not reported as sent', async () => {
    // A wrong API key, an unverified sending domain, a provider outage. This is
    // the failure the whole route exists to let people recover from, so it must
    // not answer with a cheerful 200.
    failMail('domain not verified')
    const { req, res } = mock('POST', { body: { email: 'ali@example.com' } })
    await resend(req, res)
    assert.equal(res.code, 500)
  })
})
