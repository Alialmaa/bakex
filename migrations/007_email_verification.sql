-- ============================================================
-- Bakex Migration 007 — Make email verification recoverable
-- Apply in: Supabase Dashboard → SQL Editor
--
-- Run the numbered steps in order, ONE AT A TIME. Pasting the whole file into
-- the web editor at once is what truncated it the first time; each step below
-- is small enough that a partial paste fails visibly instead of half-applying.
-- ============================================================
--
-- The verification email claims the link is valid for 24 hours. Nothing
-- enforced that: there was no timestamp to measure against, so a token worked
-- forever. This adds the column the claim needs.
--
-- It also fixes a dead end. A failed send left an account that could never log
-- in and had no way to ask for another email, because no resend route existed —
-- the comment in create-bakery.ts said "user can request resend later" and no
-- such path was ever built.
--
-- `email_verified` defaults to TRUE, which is why the 15 accounts created
-- through the join flow (which never sets it) pass the login check while the
-- five created through the registration flow — which sets it to FALSE
-- explicitly — are the only ones the gate applies to. That default is left
-- alone here: changing it would lock out every existing account created the
-- other way. Deciding whether verification should be mandatory for everyone is
-- a product decision, not a migration.


-- ─── STEP 1 — when the current token was issued ─────────────
-- NULL means "issued before this column existed"; the route treats that as
-- still valid rather than expiring accounts retroactively.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email_verification_sent_at TIMESTAMPTZ;


-- ─── STEP 2 — find a pending token quickly ──────────────────
-- The verify route looks a user up by token alone, on every click of every
-- link. Without this it is a sequential scan of the table.
CREATE INDEX IF NOT EXISTS idx_users_email_verification_token
  ON users (email_verification_token)
  WHERE email_verification_token IS NOT NULL;


-- ─── STEP 3 — resends are looked up by address ──────────────
-- Case-insensitive, because the address is stored lowercased on registration
-- but a person retyping it in the resend form will not be so careful.
CREATE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (LOWER(email))
  WHERE email IS NOT NULL;


-- ─── STEP 4 — verify ────────────────────────────────────────
-- Expect one row.
SELECT column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_name = 'users' AND column_name = 'email_verification_sent_at';

-- Anyone currently stuck: verified false, still holding a token. Each of these
-- is an account that cannot log in. After deploying, they can use the resend
-- button on /verify-email themselves.
--
-- SELECT id, name, email, created_at, email_verification_sent_at
--   FROM users
--  WHERE email_verified = false
--  ORDER BY created_at DESC;
