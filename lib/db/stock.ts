import { supabaseAdmin } from '../supabase'

export async function listStock(bakery_id: string | null) {
  let query = supabaseAdmin.from('stock').select('*').order('name')
  if (bakery_id) query = query.eq('bakery_id', bakery_id)
  const { data, error } = await query
  if (error) throw error
  return data
}

export async function addStockItem(bakery_id: string | null, item: {
  name: string; qty: number; unit: string; min_qty: number; price_per_unit: number
}) {
  const { data, error } = await supabaseAdmin
    .from('stock')
    .insert({
      name: item.name,
      qty: item.qty,
      unit: item.unit,
      min_qty: item.min_qty,
      price_per_unit: item.price_per_unit,
      bakery_id,
    })
    .select()
    .single()
  if (error) throw error
  return data
}

export async function updateStockItem(id: string, bakery_id: string | null, update: {
  qty?: number; min_qty?: number; price_per_unit?: number
}) {
  let q = supabaseAdmin.from('stock').update(update).eq('id', id)
  if (bakery_id) q = q.eq('bakery_id', bakery_id)
  const { data, error } = await q
    .select()
    .single()
  if (error) throw error
  return data
}

export async function deleteStockItem(id: string, bakery_id: string | null) {
  let q = supabaseAdmin.from('stock').delete().eq('id', id)
  if (bakery_id) q = q.eq('bakery_id', bakery_id)
  const { error } = await q
  if (error) throw error
}

export async function getStockByName(name: string, bakery_id: string | null) {
  let q = supabaseAdmin.from('stock').select('*').eq('name', name)
  if (bakery_id) q = q.eq('bakery_id', bakery_id)
  const { data } = await q.single()
  return data
}

export async function adjustStockQty(name: string, bakery_id: string, delta: number, newPrice?: number) {
  // Done in one statement. Reading the quantity and writing back qty + delta
  // meant two purchases recorded at the same moment both read the old value,
  // and one of the increments was silently lost.
  const { error } = await supabaseAdmin.rpc('adjust_stock_qty', {
    p_bakery_id: bakery_id,
    p_name: name,
    p_delta: delta,
    p_new_price: newPrice ?? null,
  })
  if (error) throw error
}

/**
 * What one invoice line did to stock.
 *
 * `missing` is the common one and the reason this reports at all: a product
 * with no stock row — never produced, or renamed since it was — used to be
 * indistinguishable from a clean deduction, because an UPDATE that matches no
 * rows is not an error.
 */
export type StockSaleOutcome = 'ok' | 'short' | 'missing' | 'invalid'

export interface StockSaleLine {
  item_name: string
  requested: number
  deducted: number
  outcome: StockSaleOutcome
}

/**
 * Takes the goods an invoice sold out of stock, in one transaction.
 *
 * One call rather than a statement per line: the rows are locked together, so
 * a second till cannot interleave, and the caller gets back what each line
 * actually did instead of having to assume it worked.
 */
export async function sellStock(
  bakery_id: string,
  items: { name: string; qty: number }[],
): Promise<StockSaleLine[]> {
  if (!items.length) return []
  const { data, error } = await supabaseAdmin.rpc('sell_stock', {
    p_bakery_id: bakery_id,
    p_items: items.map(i => ({ name: i.name, qty: i.qty })),
  })
  if (error) throw error
  // NUMERIC comes back as a string over PostgREST.
  return ((data as any[]) || []).map(r => ({
    item_name: String(r.item_name ?? ''),
    requested: Number(r.requested) || 0,
    deducted: Number(r.deducted) || 0,
    outcome: r.outcome as StockSaleOutcome,
  }))
}

/** Count of materials below their minimum, counted in Postgres. */
export async function getLowStockCount(bakery_id: string): Promise<number> {
  const { data, error } = await supabaseAdmin.rpc('low_stock_count', { p_bakery_id: bakery_id })
  if (error) throw error
  return Number(data) || 0
}

/**
 * The few materials below their minimum, for the dashboard alert list.
 *
 * Goes through a function because `qty < min_qty` compares two columns, which
 * the query builder cannot express — the alternative was fetching a slice of
 * the table and filtering it here.
 */
export async function listLowStock(bakery_id: string, limit = 4) {
  const { data, error } = await supabaseAdmin.rpc('low_stock_items', {
    p_bakery_id: bakery_id, p_limit: limit,
  })
  if (error) throw error
  return (data as any[]) || []
}
