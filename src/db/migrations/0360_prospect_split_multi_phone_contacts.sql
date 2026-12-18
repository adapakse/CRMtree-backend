-- Kilka numerów wpisanych w jedno pole telefonu prospektu
-- ("+48583461700, +48587511100") → pierwszy numer zostaje w polu, kolejne stają
-- się osobnymi kontaktami (prośba Adama z 17.12.2026: „dodaj kolejny kontakt”).
-- Dotyczy osoby decyzyjnej (decision_maker_phone) i telefonów na liście key_contacts.
--
-- Ta sama reguła co splitPhoneNumbers() w src/utils/phoneList.js: dzielimy po
-- przecinku, średniku i nowej linii, tylko gdy każda część ma co najmniej 7 cyfr
-- ("58 346 17 00, wew. 12" zostaje bez zmian); numer, który już jest na liście
-- (te same cyfry), nie dubluje się. Nowe kontakty mają source = 'manual', więc
-- wzbogacenie i Re-process ich nie usuwają.

CREATE FUNCTION pg_temp.split_phones(value text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $fn$
  WITH parts AS (
    SELECT btrim(part, E' \t\r\n') AS part, ord
      FROM regexp_split_to_table(COALESCE(value, ''), '[,;\n]+') WITH ORDINALITY AS t(part, ord)
     WHERE btrim(part, E' \t\r\n') <> ''
  )
  SELECT CASE
    WHEN (SELECT count(*) FROM parts) < 2 THEN NULL
    WHEN EXISTS (SELECT 1 FROM parts WHERE length(regexp_replace(part, '\D', '', 'g')) < 7) THEN NULL
    ELSE (SELECT array_agg(part ORDER BY ord) FROM parts)
  END
$fn$;

DO $mig$
DECLARE
  r              RECORD;
  dm_parts       text[];
  new_dm_phone   text;
  item           RECORD;
  contact        jsonb;
  parts          text[];
  result         jsonb;
  extra_phones   text[];
  known          text[];
  extra          text;
  digits         text;
BEGIN
  FOR r IN
    SELECT id, decision_maker_phone, key_contacts
      FROM prospect_companies
     WHERE pg_temp.split_phones(decision_maker_phone) IS NOT NULL
        OR (jsonb_typeof(key_contacts) = 'array' AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(key_contacts) AS c(contact)
               WHERE pg_temp.split_phones(c.contact->>'phone') IS NOT NULL))
  LOOP
    dm_parts     := pg_temp.split_phones(r.decision_maker_phone);
    new_dm_phone := COALESCE(dm_parts[1], r.decision_maker_phone);
    result       := '[]'::jsonb;
    extra_phones := ARRAY[]::text[];
    known        := ARRAY[regexp_replace(COALESCE(new_dm_phone, ''), '\D', '', 'g')];

    -- Każdy kontakt zostaje przy pierwszym numerze; kolejne idą na koniec listy.
    FOR item IN
      SELECT c.contact
        FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(r.key_contacts) = 'array' THEN r.key_contacts ELSE '[]'::jsonb END
             ) WITH ORDINALITY AS c(contact, position)
       ORDER BY c.position
    LOOP
      contact := item.contact;
      parts   := pg_temp.split_phones(contact->>'phone');
      IF parts IS NOT NULL THEN
        contact      := jsonb_set(contact, '{phone}', to_jsonb(parts[1]));
        extra_phones := extra_phones || parts[2:array_length(parts, 1)];
      END IF;
      result := result || jsonb_build_array(contact);
      known  := known || regexp_replace(COALESCE(contact->>'phone', ''), '\D', '', 'g');
    END LOOP;

    IF dm_parts IS NOT NULL THEN
      extra_phones := extra_phones || dm_parts[2:array_length(dm_parts, 1)];
    END IF;

    FOREACH extra IN ARRAY extra_phones LOOP
      digits := regexp_replace(extra, '\D', '', 'g');
      CONTINUE WHEN digits = '' OR digits = ANY(known);
      result := result || jsonb_build_array(jsonb_build_object(
        'name', NULL, 'title', NULL, 'email', NULL, 'phone', extra, 'role', NULL, 'source', 'manual'));
      known  := known || digits;
    END LOOP;

    UPDATE prospect_companies
       SET decision_maker_phone = new_dm_phone,
           key_contacts = CASE WHEN result = '[]'::jsonb THEN key_contacts ELSE result END
     WHERE id = r.id;
  END LOOP;
END
$mig$;
