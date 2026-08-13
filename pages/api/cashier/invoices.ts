import type { NextApiRequest, NextApiResponse } from 'next'
import { requireAuth } from '../../../lib/auth'
import { supabaseAdmin } from '../../../lib/supabase'
import { createSales } from '../../../lib/db/sales'
import { sellStock } from '../../../lib/db/stock'
import { apiError } from '../../../lib/apiError'
import { businessToday, dayStart, dayEnd, monthStart as monthStartOf, isOnDay } from '../../../lib/businessDay'

const MAX_ITEMS = 200
const MAX_QTY = 1_000_000
const MAX_PRICE = 1_000_000
const PAYMENT_METHODS = ['cash', 'card', 'transfer']

/**
 * VAT rate applied to every invoice, as a fraction.
 *
 * Deliberately 0: the cashier has always posted vat_rate: 0, so every invoice
 * ever issued treats the entered price as final. Switching this on is a pricing
 * decision (it raises what customers pay by 15%), not a security fix — flip it
 * to 0.15 only alongside the cashier UI showing VAT as a separate line.
 */
const VAT_RATE = 0

const round2 = (n: number) => Math.round(n * 100) / 100

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const user = await requireAuth(req, res)
  if (!user) return

  const bakery_id = user.bakery_id
  if (!bakery_id) return res.status(403).json({ error: 'No bakery assigned to this account. Please log out and log in again.' })

  if (req.method === 'GET') {
    const { from, to, limit = '50' } = req.query
    let query = supabaseAdmin
      .from('invoices')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(1, Number(limit) || 50), 200))

    if (bakery_id) query = query.eq('bakery_id', bakery_id)
    if (from) query = query.gte('created_at', from as string)
    if (to) query = query.lte('created_at', to as string)

    const { data, error } = await query
    if (error) return apiError(res, error, 'invoices')
    return res.status(200).json(data)
  }

  if (req.method === 'POST') {
    // `cashier` used to be tested here too, but it is absent from ALLOWED_PERMS
    // in the user routes, so it could never be granted and the check was dead.
    if (!user.perms?.sales) return res.status(403).json({ error: 'Forbidden' })
    const { customer_name, items, payment_method } = req.body

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items must be a non-empty array' })
    }
    if (items.length > MAX_ITEMS) {
      return res.status(400).json({ error: `items must contain at most ${MAX_ITEMS} entries` })
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()) {
        return res.status(400).json({ error: `items[${i}].name is required` })
      }
      if (item.name.length > 200) {
        return res.status(400).json({ error: `items[${i}].name is too long` })
      }
      if (typeof item.qty !== 'number' || !Number.isFinite(item.qty) || item.qty <= 0 || item.qty > MAX_QTY) {
        return res.status(400).json({ error: `items[${i}].qty must be a positive number` })
      }
      if (typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price < 0 || item.price > MAX_PRICE) {
        return res.status(400).json({ error: `items[${i}].price must be a non-negative number` })
      }
    }

    if (customer_name !== undefined && customer_name !== null &&
        (typeof customer_name !== 'string' || customer_name.length > 200)) {
      return res.status(400).json({ error: 'customer_name is invalid' })
    }
    if (payment_method !== undefined && !PAYMENT_METHODS.includes(payment_method)) {
      return res.status(400).json({ error: 'payment_method is invalid' })
    }

    // Money is derived from `items` here and the client's own total / subtotal /
    // vat figures are ignored entirely. They used to be written straight to the
    // invoice, so a cashier could ring up 500 SAR of items, post total: 5, pocket
    // the difference, and file a tax record showing 5.
    const subtotal = round2(items.reduce((s: number, i: any) => s + i.price * i.qty, 0))
    const vat_amount = round2(subtotal * VAT_RATE)
    const total = round2(subtotal + vat_amount)

    if (!(total > 0)) return res.status(400).json({ error: 'Invoice total must be greater than zero' })

    // Store only the fields we validated — an item object may carry anything else.
    const safeItems = items.map((i: any) => ({
      id: typeof i.id === 'string' ? i.id : null,
      name: i.name.trim(),
      qty: i.qty,
      price: i.price,
    }))

    // Generate invoice number: INV-YYYYMMDD-XXXX
    // Uses an atomic DB counter (next_invoice_seq) so concurrent sales never collide.
    // The bakery's date: an invoice printed at 1am used to carry yesterday's
    // number, and the daily sequence reset three hours after the day did.
    const dateStr = businessToday().replace(/-/g, '')

    const { data: seqNum, error: seqErr } = await supabaseAdmin
      .rpc('next_invoice_seq', { p_bakery_id: bakery_id, p_date_key: dateStr })
    if (seqErr) return apiError(res, seqErr, 'invoices')
    const invoice_number = `INV-${dateStr}-${String(seqNum).padStart(4, '0')}`

    // 1. Create invoice record
    const { data: invoice, error: invoiceErr } = await supabaseAdmin
      .from('invoices')
      .insert({
        bakery_id,
        invoice_number,
        customer_name: customer_name?.trim() || null,
        items: safeItems,
        subtotal,
        subtotal_excl_vat: subtotal,
        vat_rate: VAT_RATE,
        vat_amount,
        total,
        payment_method: payment_method || 'cash',
      })
      .select()
      .single()

    if (invoiceErr || !invoice) return apiError(res, invoiceErr, 'invoices')

    // 2. Record sales entries (syncs with bakery dashboard + reports)
    try {
      const salesEntries = safeItems.map(item => ({
        recipe_id: item.id,
        recipe_name: item.name,
        qty: item.qty,
        unit_price: item.price,
      }))
      await createSales(bakery_id, salesEntries, user.id)
    } catch (e) {
      // Sales sync failed — invoice was created, log but don't fail the request
      console.error('Sales sync error:', e)
    }

    // 3. Take the finished goods out of stock.
    //
    //    This used to be a loop of `adjust_stock_qty` calls whose result nobody
    //    looked at, and the common case did nothing: that function is an UPDATE
    //    with a WHERE clause, so a product with no stock row — one that has
    //    never been produced, or was renamed after it was — matched nothing and
    //    returned success. Sales passed straight through inventory and the till
    //    printed a receipt that gave no hint of it.
    //
    //    The invoice itself is never rolled back over this. The money has
    //    already changed hands; the honest outcome is a completed sale plus a
    //    warning, not a failed checkout for goods the customer is holding.
    let stock_warnings: {
      name: string; requested: number; deducted: number; reason: string
    }[] = []

    try {
      const lines = await sellStock(bakery_id, safeItems.map(i => ({ name: i.name, qty: i.qty })))
      stock_warnings = lines
        .filter(l => l.outcome !== 'ok')
        .map(l => ({ name: l.item_name, requested: l.requested, deducted: l.deducted, reason: l.outcome }))
      if (stock_warnings.length) {
        console.warn('[invoices] stock not fully deducted', invoice.invoice_number, stock_warnings)
      }
    } catch (e) {
      console.error('[invoices] stock deduction failed', invoice.invoice_number, e)
      stock_warnings = safeItems.map(i => ({
        name: i.name, requested: i.qty, deducted: 0, reason: 'failed',
      }))
    }

    return res.status(200).json({ ...invoice, stock_warnings })
  }

  res.status(405).end()
}
