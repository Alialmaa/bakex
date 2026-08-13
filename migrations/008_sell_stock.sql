-- 008 — Selling actually takes the goods out of stock
-- ════════════════════════════════════════════════════════════
-- Run one step at a time in Supabase → SQL Editor.
--
-- Issuing an invoice was supposed to deduct the finished goods it sold. It
-- often did nothing at all, and never said so:
--
--   * `adjust_stock_qty` is an UPDATE with a WHERE clause. When no stock row
--     carries the product's name — a recipe that has never been produced, or
--     one renamed after it was — the statement matches zero rows and returns
--     success. Nothing was deducted and nothing was reported.
--   * The route called it inside `try { … } catch { console.error(…) }`, so
--     even a real failure left the invoice returning 200 with no sign anything
--     had gone wrong.
--   * `GREATEST(0, qty + delta)` silently clamps: selling ten of something with
--     three in stock deducted three and looked identical to a clean sale.
--   * The name had to match byte for byte. The cashier trims the product name
--     before storing it on the invoice; `produce_recipe` writes the stock row
--     with the recipe's name exactly as typed, trailing space and all.
--
-- This replaces the per-item round trip with one call that reports, for every
-- line, what it actually did. The route can then hand the till a warning
-- instead of a clean receipt for a sale inventory never saw.

-- ────────────────────────────────────────────────────────────
-- STEP 1 — the function
-- ────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION sell_stock(
  p_bakery_id UUID,
  p_items     JSONB   -- [{"name": "خبز صامولي", "qty": 3}, …]
)
RETURNS TABLE (item_name TEXT, requested NUMERIC, deducted NUMERIC, outcome TEXT)
LANGUAGE plpgsql
AS $sell$
DECLARE
  v_item   JSONB;
  v_name   TEXT;
  v_qty    NUMERIC;
  v_id     UUID;
  v_before NUMERIC;
  v_after  NUMERIC;
BEGIN
  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb))
  LOOP
    v_name := btrim(COALESCE(v_item ->> 'name', ''));

    BEGIN
      v_qty := (v_item ->> 'qty')::NUMERIC;
    EXCEPTION WHEN OTHERS THEN
      v_qty := NULL;
    END;

    IF v_name = '' OR v_qty IS NULL OR v_qty <= 0 THEN
      item_name := v_name; requested := COALESCE(v_qty, 0);
      deducted  := 0;      outcome   := 'invalid';
      RETURN NEXT;
      CONTINUE;
    END IF;

    -- Reset before the lookup: SELECT INTO leaves the previous iteration's
    -- values in place when it finds nothing, which would charge one product's
    -- sale to the row matched by the line before it.
    v_id := NULL; v_before := NULL;

    -- FOR UPDATE holds the row until this function's transaction ends, so two
    -- tills selling the same product at the same moment cannot both read the
    -- same quantity and lose one of the deductions.
    --
    -- Matched on the trimmed name, preferring an exact match, because the two
    -- sides of this comparison are written by different code paths and only one
    -- of them trims.
    SELECT s.id, s.qty INTO v_id, v_before
      FROM stock s
     WHERE s.bakery_id = p_bakery_id AND btrim(s.name) = v_name
     ORDER BY (s.name = v_name) DESC
     LIMIT 1
     FOR UPDATE;

    IF v_id IS NULL THEN
      -- Nothing by that name. Almost always a product that has never been
      -- produced, so no finished-goods row exists to take it out of.
      item_name := v_name; requested := v_qty;
      deducted  := 0;      outcome   := 'missing';
      RETURN NEXT;
      CONTINUE;
    END IF;

    v_after := GREATEST(0, v_before - v_qty);
    UPDATE stock SET qty = v_after WHERE id = v_id;

    item_name := v_name;
    requested := v_qty;
    deducted  := v_before - v_after;
    -- 'short' means the sale was larger than what stock said was there. The
    -- goods left the shelf either way, so the quantity floors at zero rather
    -- than going negative — but the discrepancy is now reported instead of
    -- being absorbed.
    outcome   := CASE WHEN v_before >= v_qty THEN 'ok' ELSE 'short' END;
    RETURN NEXT;
  END LOOP;
END;
$sell$;


-- ────────────────────────────────────────────────────────────
-- STEP 2 — lock it down
-- ────────────────────────────────────────────────────────────
-- Postgres grants EXECUTE on a new function to PUBLIC. The grant back to
-- service_role is not optional: without it every call fails with "permission
-- denied for function" and selling stops deducting again, the same way.

REVOKE ALL ON FUNCTION sell_stock(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sell_stock(UUID, JSONB) TO service_role;


-- ────────────────────────────────────────────────────────────
-- STEP 3 — check it took
-- ────────────────────────────────────────────────────────────

SELECT proname,
       has_function_privilege('service_role', oid, 'EXECUTE') AS service_role_can_call
  FROM pg_proc
 WHERE pronamespace = 'public'::regnamespace AND proname = 'sell_stock';


-- ────────────────────────────────────────────────────────────
-- STEP 4 — which products cannot be deducted from (diagnostic, read-only)
-- ────────────────────────────────────────────────────────────
-- Every recipe on sale that has no stock row to take from. These are the sales
-- that were silently passing through inventory untouched.

SELECT r.name AS product, r.sell_price
  FROM recipes r
 WHERE r.sell_price > 0
   AND NOT EXISTS (
     SELECT 1 FROM stock s
      WHERE s.bakery_id = r.bakery_id AND btrim(s.name) = btrim(r.name)
   )
 ORDER BY r.name;
