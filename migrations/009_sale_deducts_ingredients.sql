-- 009 — Selling can take the raw materials out instead of the finished goods
-- ════════════════════════════════════════════════════════════
-- Run one step at a time in Supabase → SQL Editor. Apply 008 first.
--
-- 008 made the deduction reliable and made its failures visible. It also made
-- plain how often it reports `missing`: a bakery that does not record
-- production has no finished-goods row for anything, so every sale warns and
-- inventory still never moves.
--
-- That is not a bug in the deduction, it is the wrong model for that bakery.
-- There are two honest ones:
--
--   'finished'    — bake, record the production (materials come out then, and
--                   the finished goods go in), sell, the finished goods come
--                   out. Stock shows what is on the shelf.
--   'ingredients' — no production step. Selling one croissant takes its share
--                   of flour, butter and sugar straight out of stock. Stock
--                   shows raw materials only.
--
-- Running both at once takes the same flour out twice, so this is a setting,
-- not a fallback. It is stored on the bakery and read by the function itself —
-- one place, so the API and the database cannot disagree about which model is
-- in force.

-- ────────────────────────────────────────────────────────────
-- STEP 1 — the setting
-- ────────────────────────────────────────────────────────────

ALTER TABLE bakeries
  ADD COLUMN IF NOT EXISTS sale_deducts TEXT NOT NULL DEFAULT 'ingredients';

ALTER TABLE bakeries DROP CONSTRAINT IF EXISTS bakeries_sale_deducts_ck;
ALTER TABLE bakeries ADD CONSTRAINT bakeries_sale_deducts_ck
  CHECK (sale_deducts IN ('finished', 'ingredients'));


-- ────────────────────────────────────────────────────────────
-- STEP 2 — pick each existing bakery's model from what it actually does
-- ────────────────────────────────────────────────────────────
-- A bakery with production records is already tracking finished goods, and
-- deducting ingredients on top of that would double-count every sale. One that
-- has never produced has nothing to deduct from under the old model, which is
-- exactly the complaint this fixes. The default for a new bakery is
-- 'ingredients' because that is the state every bakery starts in.

UPDATE bakeries b
   SET sale_deducts = 'finished'
 WHERE EXISTS (SELECT 1 FROM production_log p WHERE p.bakery_id = b.id);


-- ────────────────────────────────────────────────────────────
-- STEP 3 — teach sell_stock both models
-- ────────────────────────────────────────────────────────────
-- Same signature as 008, so nothing calling it has to change.
--
-- The rows it returns are one per *thing that moved*: the product in
-- 'finished' mode, one per material in 'ingredients' mode. The caller only
-- shows the ones that are not 'ok', and in ingredients mode the name a cashier
-- needs to see is the material that ran out, not the cake.

CREATE OR REPLACE FUNCTION sell_stock(
  p_bakery_id UUID,
  p_items     JSONB   -- [{"id": "<recipe uuid|null>", "name": "كيك", "qty": 3}, …]
)
RETURNS TABLE (item_name TEXT, requested NUMERIC, deducted NUMERIC, outcome TEXT)
LANGUAGE plpgsql
AS $sell$
DECLARE
  v_mode     TEXT;
  v_item     JSONB;
  v_name     TEXT;
  v_qty      NUMERIC;
  v_recipe_id UUID;
  v_recipe   RECORD;
  v_units    NUMERIC;
  v_ing      JSONB;
  v_target   TEXT;
  v_need     NUMERIC;
  v_id       UUID;
  v_before   NUMERIC;
  v_after    NUMERIC;
BEGIN
  SELECT b.sale_deducts INTO v_mode FROM bakeries b WHERE b.id = p_bakery_id;
  v_mode := COALESCE(v_mode, 'ingredients');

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

    -- ── finished goods: one row, the product itself ────────────
    IF v_mode = 'finished' THEN
      -- Reset first: SELECT INTO leaves the previous iteration's values in
      -- place when it finds nothing, which would charge this line's sale to
      -- the row matched by the line before it.
      v_id := NULL; v_before := NULL;

      SELECT s.id, s.qty INTO v_id, v_before
        FROM stock s
       WHERE s.bakery_id = p_bakery_id AND btrim(s.name) = v_name
       ORDER BY (s.name = v_name) DESC
       LIMIT 1
       FOR UPDATE;

      IF v_id IS NULL THEN
        -- No finished-goods row: this product has never been produced, or was
        -- renamed after it was.
        item_name := v_name; requested := v_qty;
        deducted  := 0;      outcome   := 'not_produced';
        RETURN NEXT;
        CONTINUE;
      END IF;

      v_after := GREATEST(0, v_before - v_qty);
      UPDATE stock SET qty = v_after WHERE id = v_id;

      item_name := v_name;
      requested := v_qty;
      deducted  := v_before - v_after;
      outcome   := CASE WHEN v_before >= v_qty THEN 'ok' ELSE 'short' END;
      RETURN NEXT;
      CONTINUE;
    END IF;

    -- ── raw materials: one row per ingredient ──────────────────
    -- Resolved to an id first and fetched after. Testing `v_recipe.id` on a
    -- record that no SELECT has assigned raises "record is not assigned yet",
    -- and one of these two lookups is skipped whenever the till sends an id.
    v_recipe_id := NULL;

    -- By id when the till sent one, by name otherwise: an invoice keeps the
    -- product's name for the receipt, and a recipe renamed since the sale
    -- should still resolve.
    IF COALESCE(v_item ->> 'id', '') <> '' THEN
      BEGIN
        SELECT r.id INTO v_recipe_id FROM recipes r
         WHERE r.bakery_id = p_bakery_id AND r.id = (v_item ->> 'id')::UUID;
      EXCEPTION WHEN OTHERS THEN
        v_recipe_id := NULL;   -- not a uuid; fall through to the name
      END;
    END IF;

    IF v_recipe_id IS NULL THEN
      SELECT r.id INTO v_recipe_id FROM recipes r
       WHERE r.bakery_id = p_bakery_id AND btrim(r.name) = v_name
       ORDER BY (r.name = v_name) DESC
       LIMIT 1;
    END IF;

    IF v_recipe_id IS NULL THEN
      item_name := v_name; requested := v_qty;
      deducted  := 0;      outcome   := 'no_recipe';
      RETURN NEXT;
      CONTINUE;
    END IF;

    SELECT * INTO v_recipe FROM recipes r WHERE r.id = v_recipe_id;

    -- Ingredient amounts are per batch; a batch yields units_per_batch units.
    -- Never zero, or the division below takes the whole store out for one bun.
    v_units := COALESCE(NULLIF(v_recipe.units_per_batch, 0), NULLIF(v_recipe.output_qty, 0), 1);

    IF jsonb_array_length(COALESCE(v_recipe.ingredients, '[]'::jsonb)) = 0 THEN
      item_name := v_name; requested := v_qty;
      deducted  := 0;      outcome   := 'no_ingredients';
      RETURN NEXT;
      CONTINUE;
    END IF;

    FOR v_ing IN SELECT * FROM jsonb_array_elements(v_recipe.ingredients)
    LOOP
      v_target := btrim(COALESCE(v_ing ->> 'material', ''));

      BEGIN
        v_need := (v_ing ->> 'amount')::NUMERIC * v_qty / v_units;
      EXCEPTION WHEN OTHERS THEN
        v_need := NULL;
      END;

      IF v_target = '' OR v_need IS NULL OR v_need <= 0 THEN
        item_name := v_target; requested := COALESCE(v_need, 0);
        deducted  := 0;        outcome   := 'invalid';
        RETURN NEXT;
        CONTINUE;
      END IF;

      v_id := NULL; v_before := NULL;

      SELECT s.id, s.qty INTO v_id, v_before
        FROM stock s
       WHERE s.bakery_id = p_bakery_id AND btrim(s.name) = v_target
       ORDER BY (s.name = v_target) DESC
       LIMIT 1
       FOR UPDATE;

      IF v_id IS NULL THEN
        -- A misspelt material costs nothing and deducts nothing — the same
        -- silent understatement buildReport has for recipe costs, so it is
        -- reported here rather than absorbed.
        item_name := v_target; requested := v_need;
        deducted  := 0;        outcome   := 'missing';
        RETURN NEXT;
        CONTINUE;
      END IF;

      v_after := GREATEST(0, v_before - v_need);
      UPDATE stock SET qty = v_after WHERE id = v_id;

      item_name := v_target;
      requested := v_need;
      deducted  := v_before - v_after;
      outcome   := CASE WHEN v_before >= v_need THEN 'ok' ELSE 'short' END;
      RETURN NEXT;
    END LOOP;
  END LOOP;
END;
$sell$;


-- ────────────────────────────────────────────────────────────
-- STEP 4 — the grant, again
-- ────────────────────────────────────────────────────────────
-- CREATE OR REPLACE keeps the existing privileges, so this is belt and braces —
-- but a call that fails with "permission denied for function" stops deducting
-- entirely, which is the failure this whole pair of migrations is about.

REVOKE ALL ON FUNCTION sell_stock(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sell_stock(UUID, JSONB) TO service_role;


-- ────────────────────────────────────────────────────────────
-- STEP 5 — check it took
-- ────────────────────────────────────────────────────────────

SELECT b.name, b.sale_deducts,
       (SELECT count(*) FROM production_log p WHERE p.bakery_id = b.id) AS production_records
  FROM bakeries b
 ORDER BY b.name;


-- ────────────────────────────────────────────────────────────
-- STEP 6 — materials a sale will not find (diagnostic, read-only)
-- ────────────────────────────────────────────────────────────
-- Every ingredient named by a sellable recipe that has no stock row. These
-- deduct nothing, and they also understate that recipe's cost in the reports.

SELECT DISTINCT r.name AS recipe, btrim(i ->> 'material') AS material
  FROM recipes r
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.ingredients, '[]'::jsonb)) AS i
 WHERE r.sell_price > 0
   AND NOT EXISTS (
     SELECT 1 FROM stock s
      WHERE s.bakery_id = r.bakery_id AND btrim(s.name) = btrim(i ->> 'material')
   )
 ORDER BY 1, 2;
