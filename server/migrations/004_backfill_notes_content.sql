-- 003 introduced content, but its predicate skipped rows whose new column was NULL.
-- Keep 003 immutable because it may already be recorded in deployed databases.
UPDATE notes SET content = body WHERE content IS NULL;
