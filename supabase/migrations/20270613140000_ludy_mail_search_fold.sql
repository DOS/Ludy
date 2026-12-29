-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail search without accents, by word start, domain and recipient (#13745, Refs #13355).
-- ludy_mail.message.search_tsv held only the words as written ('simple'), so "bao gia" missed "Báo giá", an address was one
-- word, and To/Cc were not indexed. It now also holds the folded words of ludy_kernel.search_vector (#673), which
-- ludy_kernel.search_query matches by prefix. The words as written stay: folding drops every non-Latin script.
-- Bcc is left out on purpose. Idempotent; no column, table grant or policy changes.
SET LOCAL lock_timeout = '2s';

-- One definition for the trigger and the backfill. Pure: reads no table and no setting.
CREATE OR REPLACE FUNCTION ludy_mail.message_search_vector(
  p_subject text,
  p_from_address text,
  p_from_name text,
  p_to_addresses jsonb,
  p_cc_addresses jsonb,
  p_body_text text
) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.setweight(
           pg_catalog.to_tsvector('pg_catalog.simple'::pg_catalog.regconfig, s.subject) || ludy_kernel.search_vector(s.subject), 'A')
      || pg_catalog.setweight(
           pg_catalog.to_tsvector('pg_catalog.simple'::pg_catalog.regconfig, s.people) || ludy_kernel.search_vector(s.people), 'B')
      || pg_catalog.setweight(
           pg_catalog.to_tsvector('pg_catalog.simple'::pg_catalog.regconfig, s.body) || ludy_kernel.search_vector(s.body), 'C')
    FROM (
      SELECT COALESCE(p_subject, '') AS subject,
             COALESCE(p_from_address, '') || ' ' || COALESCE(p_from_name, '') || ' '
               || pg_catalog.left(COALESCE(r.recipients, ''), 32768) AS people,
             pg_catalog.left(COALESCE(p_body_text, ''), 65536) AS body
        FROM (
          -- An entry is {"email", "name"}, or a bare address in older rows.
          SELECT pg_catalog.string_agg(
                   CASE pg_catalog.jsonb_typeof(e.entry)
                     WHEN 'object' THEN COALESCE(e.entry ->> 'email', '') || ' ' || COALESCE(e.entry ->> 'name', '')
                     WHEN 'string' THEN e.entry #>> '{}'
                   END,
                   ' ' ORDER BY e.n
                 ) AS recipients
            FROM pg_catalog.jsonb_array_elements(
                   COALESCE(p_to_addresses, '[]'::jsonb) || COALESCE(p_cc_addresses, '[]'::jsonb)
                 ) WITH ORDINALITY AS e(entry, n)
        ) r
    ) s
$$;

-- The trigger runs as the writer of the row, so every role that writes messages (all members of ludy_tenant) needs it.
REVOKE ALL ON FUNCTION ludy_mail.message_search_vector(text, text, text, jsonb, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_mail.message_search_vector(text, text, text, jsonb, jsonb, text) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_mail.message_refresh_search_tsv()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.search_tsv := ludy_mail.message_search_vector(
    NEW.subject, NEW.from_address, NEW.from_name, NEW.to_addresses, NEW.cc_addresses, NEW.body_text
  );
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_mail.message_refresh_search_tsv() FROM PUBLIC;

-- To and Cc are in the list so that an edited or erased recipient leaves the index too.
CREATE OR REPLACE TRIGGER a_message_refresh_search_tsv
  BEFORE INSERT OR UPDATE OF subject, from_address, from_name, to_addresses, cc_addresses, body_text
  ON ludy_mail.message
  FOR EACH ROW EXECUTE FUNCTION ludy_mail.message_refresh_search_tsv();

-- Emails already stored. search_tsv is not in the trigger's column list, so this does not compute it twice.
UPDATE ludy_mail.message
   SET search_tsv = ludy_mail.message_search_vector(
         subject, from_address, from_name, to_addresses, cc_addresses, body_text
       );
