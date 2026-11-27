-- Platform prices replace word/entity tiers. Existing grants and payment history remain intact.
ALTER TABLE asset ADD COLUMN IF NOT EXISTS unlock_price_yuan numeric(12,2) NOT NULL DEFAULT 0
  CHECK (unlock_price_yuan >= 0);

-- Public book assets cannot become private through another API or a background refresh.
CREATE OR REPLACE FUNCTION keep_public_book_asset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.type = 'book' AND OLD.visibility = 'public' AND NEW.visibility <> 'public' THEN
    RAISE EXCEPTION 'A public book asset cannot become private' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER asset_public_book_irreversible BEFORE UPDATE OF visibility ON asset
  FOR EACH ROW EXECUTE FUNCTION keep_public_book_asset();
