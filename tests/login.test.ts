import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { db, resetDb, seed, onRpc } from './support/db'
import { resetRateLimit } from '../lib/rateLimit'
import { hashPassword } from '../lib/auth'
import login from '../pages/api/auth/login'

/**
 * The admin of a live bakery could not sign in, and the page said only
 * "Invalid credentials".
 *
 * Username matching was `.eq('username', …)`, which Postgres does
 * case-sensitively, and neither login field carried `autoCapitalize="none"` —
 * so iOS capitalised the first letter and a till on an iPad sent `Admin` for an
 * account named `admin`. The same comparison guarded uniqueness at signup, so
 * the two spellings could also exist as two different accounts.
 */

const IP = '10.1.2.3'

const USER = () => ({
  id: 'u-1', username: 'ahmad', name: 'أحمد',
  password_hash: hashPassword('secret123'),
  role: 'admin', perms: { sales: true }, status: 'active',
  email_verified: true, token_version: 2, bakery_id: 'b1',
})

function mock(body: any, method = 'POST') {
  const req: any = { method, body, query: {}, headers: { 'x-forwarded-for': IP }, socket: {} }
  const res: any = {
    code: 200, body: null, headers: {},
    status(c: number) { res.code = c; return res },
    json(b: any) { res.body = b; return res },
    end() { return res },
    setHeader(k: string, v: any) { res.headers[k] = v; return res },
  }
  return { req, res }
}

beforeEach(async () => {
  resetDb()
  seed('users', [USER()])
  seed('bakeries', [{ id: 'b1', name: 'مخبز', access_code: null }])
  onRpc('rate_limit_hit', () => [{ allowed: true, hits: 1, retry_after_sec: 0 }])
  for (const k of [`login:ip:${IP}:ahmad`, `login:ip:${IP}:admin`, 'login:acct:ahmad', 'login:acct:admin']) {
    await resetRateLimit(k)
  }
})

describe('POST /api/auth/login — username matching', () => {
  test('matches whatever case it was typed in', async () => {
    for (const typed of ['ahmad', 'Ahmad', 'AHMAD', '  Ahmad  ']) {
      const { req, res } = mock({ username: typed, password: 'secret123' })
      await login(req, res)
      assert.equal(res.code, 200, `rejected ${JSON.stringify(typed)}`)
      assert.ok(res.headers['Set-Cookie'], 'a successful login sets the cookie')
    }
  })

  test('a wrong password is still refused, whatever the case', async () => {
    const { req, res } = mock({ username: 'AHMAD', password: 'wrong' })
    await login(req, res)
    assert.equal(res.code, 401)
  })

  test('a username nobody holds is refused', async () => {
    const { req, res } = mock({ username: 'nobody', password: 'secret123' })
    await login(req, res)
    assert.equal(res.code, 401)
  })

  test('a wildcard is not a username', async () => {
    // Matching case-insensitively means an ILIKE pattern, and `%` would
    // otherwise match the only account on a one-user bakery.
    for (const pattern of ['%', '_____', 'ahma_']) {
      const { req, res } = mock({ username: pattern, password: 'secret123' })
      await login(req, res)
      assert.equal(res.code, 401, `matched ${pattern}`)
    }
  })
})

describe('POST /api/auth/login — account status', () => {
  test('an active account is let in', async () => {
    const { req, res } = mock({ username: 'ahmad', password: 'secret123' })
    await login(req, res)
    assert.equal(res.code, 200)
  })

  test('a status the page guard would reject never gets a cookie', async () => {
    // The guard accepts `active` and nothing else. Anything login allowed
    // through that was not exactly `active` produced a login that "worked" and
    // was then refused by every page, with no message and no way out.
    for (const status of ['pending', 'rejected', 'suspended', 'approved', '']) {
      seed('users', [{ ...USER(), status }])
      const { req, res } = mock({ username: 'ahmad', password: 'secret123' })
      await login(req, res)
      assert.equal(res.code, 403, `status ${JSON.stringify(status)} was let in`)
      assert.ok(!res.headers['Set-Cookie'], 'no cookie for an account the guard will refuse')
    }
  })

  test('a null status is treated as active, not locked out', async () => {
    seed('users', [{ ...USER(), status: null }])
    const { req, res } = mock({ username: 'ahmad', password: 'secret123' })
    await login(req, res)
    assert.equal(res.code, 200, 'loadUserState reads null as active, so login must agree')
  })
})

describe('POST /api/auth/login — access code', () => {
  test('a bakery with a code gets needs_code and no cookie', async () => {
    seed('bakeries', [{ id: 'b1', name: 'مخبز', access_code: '4242' }])
    const { req, res } = mock({ username: 'ahmad', password: 'secret123' })
    await login(req, res)
    assert.equal(res.code, 200)
    assert.equal(res.body.needs_code, true)
    assert.ok(!res.headers['Set-Cookie'],
      'a 200 here is not a login — the cashier page used to treat it as one and loop forever')
  })

  test('the right code completes the login', async () => {
    seed('bakeries', [{ id: 'b1', name: 'مخبز', access_code: '4242' }])
    const { req, res } = mock({ username: 'ahmad', password: 'secret123', access_code: '4242' })
    await login(req, res)
    assert.equal(res.code, 200)
    assert.ok(!res.body.needs_code)
    assert.ok(res.headers['Set-Cookie'])
  })

  test('a wrong code is refused', async () => {
    seed('bakeries', [{ id: 'b1', name: 'مخبز', access_code: '4242' }])
    const { req, res } = mock({ username: 'ahmad', password: 'secret123', access_code: '0000' })
    await login(req, res)
    assert.equal(res.code, 401)
    assert.ok(!res.headers['Set-Cookie'])
  })
})

describe('POST /api/auth/login — stored password formats', () => {
  test('a plain: password still works and is upgraded to a hash', async () => {
    seed('users', [{ ...USER(), password_hash: 'plain:secret123' }])
    const { req, res } = mock({ username: 'ahmad', password: 'secret123' })
    await login(req, res)
    assert.equal(res.code, 200)
    const stored = db().tables['users'][0].password_hash
    assert.ok(!stored.startsWith('plain:'), 'the plaintext is replaced on first use')
  })
})
