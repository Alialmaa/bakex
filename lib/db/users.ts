import { supabaseAdmin } from '../supabase'
import { hashPassword, invalidateUserCache } from '../auth'

/**
 * `%` and `_` are wildcards to ILIKE, and the pattern here is whatever the
 * visitor typed. Unescaped, a username of `%` matches the only account on a
 * one-user bakery.
 */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`)

/**
 * Finds an account by username, ignoring case and surrounding spaces.
 *
 * Matching used to be `.eq('username', username)`, which is case-sensitive in
 * Postgres. iOS capitalises the first letter of a text input that does not say
 * otherwise, so a cashier typing `ahmad` on an iPad sent `Ahmad` and was told
 * the credentials were invalid — with no way to tell why. The same comparison
 * guarded uniqueness at signup, so `Ahmad` and `ahmad` could both exist as
 * separate accounts with separate passwords.
 *
 * Every lookup and the uniqueness check now go through this one function, so
 * the two can no longer disagree about what counts as the same username.
 */
export async function findUserByUsername(username: string) {
  const name = username.trim()
  if (!name) return null
  const { data } = await supabaseAdmin
    .from('users')
    .select('*')
    .ilike('username', likeEscape(name))
    .limit(1)
    .maybeSingle()
  return data
}

/** @deprecated Use findUserByUsername — this one is case-sensitive. */
export async function getUserByUsername(username: string) {
  return findUserByUsername(username)
}

export async function listUsers(bakery_id: string) {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('id, name, username, role, perms, status, created_at')
    .eq('bakery_id', bakery_id)
    .order('created_at')
  if (error) throw error
  return data
}

export async function listPendingUsers(bakery_id: string) {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('id, name, username, role, perms, status, created_at')
    .eq('bakery_id', bakery_id)
    .eq('status', 'pending')
    .order('created_at')
  if (error) throw error
  return data
}

export async function countPendingUsers(bakery_id: string | null) {
  let q = supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).eq('status', 'pending')
  if (bakery_id) q = q.eq('bakery_id', bakery_id)
  const { count } = await q
  return count ?? 0
}

export async function updateUser(id: string, bakery_id: string, actor_id: string, update: {
  role?: string; perms?: object; status?: string
}) {
  const { data: cur } = await supabaseAdmin
    .from('users').select('token_version, role').eq('id', id).eq('bakery_id', bakery_id).single()
  if (!cur) throw new Error('User not found')

  // deleteUser has always refused to touch an admin; updating one was left open,
  // so any manager holding the `users` permission could set the owner's status
  // to 'rejected' — which also bumps token_version — and lock them out of their
  // own bakery for good.
  if (cur.role === 'admin') throw new Error('Cannot modify admin')

  // Editing yourself here is never legitimate: the only reachable outcomes are
  // granting yourself permissions or locking yourself out.
  if (id === actor_id) throw new Error('Cannot modify your own account')

  const payload: any = { ...update }
  // Bump token_version so the change lands on active sessions immediately
  // rather than whenever the old token happens to expire.
  if (cur.token_version !== undefined && cur.token_version !== null) {
    payload.token_version = cur.token_version + 1
  }

  const { data, error } = await supabaseAdmin
    .from('users')
    .update(payload)
    .eq('id', id)
    .eq('bakery_id', bakery_id)
    .select()
    .maybeSingle()
  if (error) throw error
  if (!data) throw new Error('User not found')

  invalidateUserCache(id)
}

export async function deleteUser(id: string, bakery_id: string, actor_id: string) {
  const { data: target } = await supabaseAdmin
    .from('users')
    .select('role')
    .eq('id', id)
    .eq('bakery_id', bakery_id)
    .maybeSingle()
  if (!target) throw new Error('User not found')
  if (target.role === 'admin') throw new Error('Cannot delete admin')
  if (id === actor_id) throw new Error('Cannot delete your own account')
  const { error } = await supabaseAdmin
    .from('users')
    .delete()
    .eq('id', id)
    .eq('bakery_id', bakery_id)
  if (error) throw error

  invalidateUserCache(id)
}

export async function createUser(params: {
  name: string; username: string; password: string
  role: string; perms: object; bakery_id: string; status: string
}) {
  // Case-insensitively, so `Ahmad` can no longer be registered alongside
  // `ahmad` as a second account that login may or may not pick.
  const existing = await findUserByUsername(params.username)
  if (existing) throw new Error('Username already taken')

  const { data, error } = await supabaseAdmin
    .from('users')
    .insert({
      name: params.name,
      // Trimmed at the source: a trailing space is invisible in the admin's
      // form and makes the account unreachable by the name they think it has.
      username: params.username.trim(),
      password_hash: hashPassword(params.password),
      role: params.role,
      perms: params.perms,
      bakery_id: params.bakery_id,
      status: params.status,
    })
    .select()
    .single()
  if (error) throw error
  return data
}

export async function requestUser(params: {
  name: string; username: string; password: string; bakery_id: string
}) {
  return createUser({ ...params, role: 'staff', perms: {}, status: 'pending' })
}
