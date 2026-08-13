import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { db, resetDb, seed, onRpc, failWith, daysFromNow } from './support/db'
import { signToken, invalidateUserCache } from '../lib/auth'
import { invalidateSubscriptionCache } from '../lib/subscription'
import handler from '../pages/api/cashier/invoices'

/**
 * Invoices used to write the client's own total, subtotal and VAT straight to
 * the record after validating `items` and then ignoring them — so a till could
 * ring up 500 and post a total of 5, pocket the difference, and file a tax
 * record showing 5. Money is derived from the line items here.
 */

const CASHIER = {
  id: 'u-till', token_version: 1, status: 'active',
  role: 'staff', perms: { sales: true }, bakery_id: 'b1',
}

const token = (over: any = {}) => signToken({
  id: CASHIER.id, tv: CASHIER.token_version, role: CASHIER.role,
  perms: CASHIER.perms, bakery_id: CASHIER.bakery_id, ...over,
})

function mock(body: any, method = 'POST') {
  const req: any = { method, headers: { cookie: `bakex_token=${token()}` }, body, query: {} }
  const res: any = {
    code: 200, body: null, headers: {},
    status(c: number) { res.code = c; return res },
    json(b: any) { res.body = b; return res },
    end() { return res },
    setHeader(k: string, v: any) { res.headers[k] = v; return res },
  }
  return { req, res }
}

beforeEach(() => {
  resetDb()
  invalidateUserCache(CASHIER.id)
  invalidateSubscriptionCache('b1')
  seed('users', [{ ...CASHIER }])
  seed('bakeries', [{ id: 'b1', subscription_status: 'active', trial_ends_at: null, subscription_ends_at: daysFromNow(90) }])
  seed('invoices', [])
  seed('sales', [])
  seed('stock', [{ id: 's1', bakery_id: 'b1', name: 'كرواسون', qty: 20 }])
  onRpc('next_invoice_seq', () => 1)
  onRpc('sell_stock', sellStock)
})

/**
 * Stands in for `sell_stock` from migration 008, with the same semantics: match
 * on the trimmed name, floor at zero, and say what actually happened to each
 * line rather than reporting success for an UPDATE that touched nothing.
 */
function sellStock({ p_bakery_id, p_items }: any) {
  return (p_items || []).map((item: any) => {
    const name = String(item.name ?? '').trim()
    const qty = Number(item.qty)
    if (!name || !(qty > 0)) return { item_name: name, requested: qty || 0, deducted: 0, outcome: 'invalid' }

    const row = (db().tables['stock'] || [])
      .filter((s: any) => s.bakery_id === p_bakery_id && String(s.name).trim() === name)
      .sort((a: any, b: any) => Number(b.name === name) - Number(a.name === name))[0]

    if (!row) return { item_name: name, requested: qty, deducted: 0, outcome: 'missing' }

    const before = Number(row.qty)
    row.qty = Math.max(0, before - qty)
    return {
      item_name: name, requested: qty, deducted: before - row.qty,
      outcome: before >= qty ? 'ok' : 'short',
    }
  })
}

const stockQty = (name: string) =>
  db().tables['stock'].find((s: any) => s.name === name)?.qty

describe('POST /api/cashier/invoices', () => {
  test('computes the total from the items and ignores the one it was sent', async () => {
    const { req, res } = mock({
      items: [{ name: 'كرواسون', qty: 10, price: 12 }, { name: 'كيك', qty: 2, price: 20 }],
      total: 5, subtotal: 5, vat_amount: 0, vat_rate: 0.99,
    })
    await handler(req, res)
    assert.equal(res.code, 200)
    const invoice = db().tables['invoices'][0]
    assert.equal(invoice.total, 160, '10x12 + 2x20 = 160, whatever the caller claimed')
    assert.equal(invoice.subtotal, 160)
  })

  test('the sales rows match the invoice, so the books reconcile with themselves', async () => {
    const { req, res } = mock({ items: [{ name: 'كرواسون', qty: 10, price: 12 }], total: 5 })
    await handler(req, res)
    const invoice = db().tables['invoices'][0]
    const salesTotal = db().tables['sales'].reduce((s: number, r: any) => s + r.total, 0)
    assert.equal(salesTotal, invoice.total)
  })

  test('stores only the item fields it validated', async () => {
    const { req, res } = mock({
      items: [{ name: 'كرواسون', qty: 1, price: 12, cost_override: 0, note: 'x'.repeat(500) }],
    })
    await handler(req, res)
    const item = db().tables['invoices'][0].items[0]
    assert.deepEqual(Object.keys(item).sort(), ['id', 'name', 'price', 'qty'])
  })

  test('rejects a negative price rather than crediting the till', async () => {
    const { req, res } = mock({ items: [{ name: 'x', qty: 1, price: -100 }] })
    await handler(req, res)
    assert.equal(res.code, 400)
    assert.equal(db().tables['invoices'].length, 0)
  })

  test('rejects a non-numeric quantity', async () => {
    const { req, res } = mock({ items: [{ name: 'x', qty: 'many' as any, price: 5 }] })
    await handler(req, res)
    assert.equal(res.code, 400)
  })

  test('rejects an empty basket', async () => {
    const { req, res } = mock({ items: [] })
    await handler(req, res)
    assert.equal(res.code, 400)
  })

  test('refuses a zero total', async () => {
    const { req, res } = mock({ items: [{ name: 'x', qty: 1, price: 0 }] })
    await handler(req, res)
    assert.equal(res.code, 400)
  })

  test('requires the sales permission', async () => {
    seed('users', [{ ...CASHIER, perms: { stock: true } }])
    invalidateUserCache(CASHIER.id)
    const { req, res } = mock({ items: [{ name: 'x', qty: 1, price: 5 }] })
    await handler(req, res)
    assert.equal(res.code, 403)
    assert.equal(db().tables['invoices'].length, 0)
  })

  test('selling takes the goods out of stock', async () => {
    const { req, res } = mock({ items: [{ name: 'كرواسون', qty: 3, price: 12 }] })
    await handler(req, res)
    assert.equal(res.code, 200)
    assert.equal(stockQty('كرواسون'), 17)
    assert.deepEqual(res.body.stock_warnings, [])
  })

  test('deducts through the SQL function, in one call, not a read-then-write', async () => {
    // Two tills selling at once both read the same figure and one deduction was
    // lost, so the whole movement has to be one statement in the database.
    const { req, res } = mock({
      items: [{ name: 'كرواسون', qty: 3, price: 12 }, { name: 'كرواسون', qty: 1, price: 12 }],
    })
    await handler(req, res)
    const moves = db().calls.filter(c => c.target === 'sell_stock')
    assert.equal(moves.length, 1, 'one round trip for the whole basket')
    assert.equal(db().calls.filter(c => c.target === 'adjust_stock_qty').length, 0)
    assert.equal(stockQty('كرواسون'), 16)
  })

  test('a product with no stock row is reported, not silently skipped', async () => {
    // This is the bug. `adjust_stock_qty` is an UPDATE with a WHERE clause, so a
    // recipe that has never been produced matched no rows and returned success:
    // the sale went through, stock never moved, and nothing anywhere said so.
    const { req, res } = mock({ items: [{ name: 'كيك', qty: 2, price: 20 }] })
    await handler(req, res)
    assert.equal(res.code, 200, 'the customer is holding the goods; the sale stands')
    assert.deepEqual(res.body.stock_warnings, [
      { name: 'كيك', requested: 2, deducted: 0, reason: 'missing' },
    ])
  })

  test('selling more than stock says is there floors at zero and says so', async () => {
    seed('stock', [{ id: 's1', bakery_id: 'b1', name: 'كرواسون', qty: 2 }])
    const { req, res } = mock({ items: [{ name: 'كرواسون', qty: 5, price: 12 }] })
    await handler(req, res)
    assert.equal(stockQty('كرواسون'), 0, 'never negative')
    assert.deepEqual(res.body.stock_warnings, [
      { name: 'كرواسون', requested: 5, deducted: 2, reason: 'short' },
    ])
  })

  test('a stray space in the stored name still matches', async () => {
    // The till trims the product name before it reaches the invoice; the stock
    // row is written by produce_recipe with the recipe's name exactly as typed.
    seed('stock', [{ id: 's1', bakery_id: 'b1', name: 'كرواسون ', qty: 20 }])
    const { req, res } = mock({ items: [{ name: ' كرواسون ', qty: 3, price: 12 }] })
    await handler(req, res)
    assert.deepEqual(res.body.stock_warnings, [])
    assert.equal(db().tables['stock'][0].qty, 17)
  })

  test('another bakery\'s stock is not touched', async () => {
    seed('stock', [
      { id: 's1', bakery_id: 'b1', name: 'كرواسون', qty: 20 },
      { id: 's2', bakery_id: 'b2', name: 'كرواسون', qty: 99 },
    ])
    const { req, res } = mock({ items: [{ name: 'كرواسون', qty: 3, price: 12 }] })
    await handler(req, res)
    assert.equal(db().tables['stock'][0].qty, 17)
    assert.equal(db().tables['stock'][1].qty, 99)
  })

  test('a failed deduction still completes the sale, and warns on every line', async () => {
    // The money has changed hands. Failing the checkout for goods the customer
    // is already holding is worse than a completed sale with a warning — but
    // returning a clean receipt, which is what it used to do, is worse still.
    failWith('rpc:sell_stock', 'permission denied for function sell_stock')
    const { req, res } = mock({ items: [{ name: 'كرواسون', qty: 3, price: 12 }] })
    await handler(req, res)
    assert.equal(res.code, 200)
    assert.equal(db().tables['invoices'].length, 1)
    assert.deepEqual(res.body.stock_warnings, [
      { name: 'كرواسون', requested: 3, deducted: 0, reason: 'failed' },
    ])
  })

  test('VAT stays at zero, matching what the cashier has always sent', async () => {
    const { req, res } = mock({ items: [{ name: 'x', qty: 1, price: 100 }], vat_rate: 0.15 })
    await handler(req, res)
    const invoice = db().tables['invoices'][0]
    assert.equal(invoice.vat_rate, 0)
    assert.equal(invoice.vat_amount, 0)
    assert.equal(invoice.total, 100, 'raising VAT is a pricing decision, not something a request can do')
  })
})
