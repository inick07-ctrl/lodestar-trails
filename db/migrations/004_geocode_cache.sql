-- 004: cache for the Nominatim geocode proxy (api/geocode.js). Applied by ensureSchema().
-- Cached so we stay within Nominatim's 1 request/second policy and don't repeat the same lookups.
CREATE TABLE IF NOT EXISTS geocode_cache (
  q text PRIMARY KEY,
  results jsonb NOT NULL,
  fetched bigint NOT NULL
);
