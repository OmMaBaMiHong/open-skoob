-- Book save previously fire-and-forgot expert team registration. Fence late inserts too.
CREATE OR REPLACE FUNCTION reject_deleted_work_asset() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE book_slug TEXT;
BEGIN
  IF TG_TABLE_NAME='asset' THEN
    IF NEW.type<>'book' THEN RETURN NEW; END IF;
    book_slug := NEW.slug;
  ELSE
    IF NEW.origin NOT LIKE 'book:%' THEN RETURN NEW; END IF;
    book_slug := substr(NEW.origin,6);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('skoob:book-write'),hashtext(book_slug));
  IF EXISTS(SELECT 1 FROM book_deletion WHERE slug=book_slug)
    AND NOT EXISTS(SELECT 1 FROM tianwang_source WHERE source_id=book_slug)
    AND NOT EXISTS(SELECT 1 FROM book_catalog WHERE slug=book_slug) THEN
    RAISE EXCEPTION 'BOOK_DELETED';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS deleted_work_asset ON asset;
CREATE TRIGGER deleted_work_asset BEFORE INSERT ON asset FOR EACH ROW EXECUTE FUNCTION reject_deleted_work_asset();
DROP TRIGGER IF EXISTS deleted_work_agent ON agent;
CREATE TRIGGER deleted_work_agent BEFORE INSERT ON agent FOR EACH ROW EXECUTE FUNCTION reject_deleted_work_asset();
