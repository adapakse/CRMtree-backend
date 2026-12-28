'use strict';

// Lista kontaktów prospektu (prospect_companies.key_contacts) — reguły wspólne dla
// edycji w panelu, importu z pliku, wzbogacenia AI i Re-process.
//
// Kontakt dopisany ręcznie albo z pliku importu ma source = 'manual' / 'import'
// i przeżywa wzbogacenie oraz Re-process — AI podmienia tylko swoje kontakty
// (te bez source). Wcześniej każde przetworzenie kasowało całą listę, razem z
// kontaktami dopisanymi przez handlowca.

const { phoneDigits } = require('../utils/phoneList');

const KEPT_CONTACT_SOURCES = ['manual', 'import'];

function keptSource(source) {
  return KEPT_CONTACT_SOURCES.includes(source) ? source : null;
}

// Każdy numer jako osobny kontakt, bez numerów, które już mają knownContacts
// (porównanie po cyfrach). Z person przechodzi imię i stanowisko osoby, do której
// numery wpisano: kontakt ma jedno pole telefonu, więc drugi numer tej samej osoby
// to jej drugi wpis. E-mail się nie powtarza, rola osoby decyzyjnej też nie.
function phoneContactsToAdd(knownContacts, phones, source, person = {}) {
  const knownDigits = new Set(knownContacts.map(c => phoneDigits(c?.phone)).filter(Boolean));
  const added = [];
  for (const phone of phones) {
    const digits = phoneDigits(phone);
    if (!digits || knownDigits.has(digits)) continue;
    knownDigits.add(digits);
    added.push({ name: person.name || null, title: person.title || null, email: null, phone, role: null, source });
  }
  return added;
}

// SQL value for `key_contacts = ...` in an UPDATE of prospect_companies: the contacts
// from foundContactsSql (jsonb array from AI, or NULL) followed by the row's kept
// contacts. A found contact with the same e-mail or phone digits as a kept one is
// dropped. Empty result → NULL, as a prospect without contacts always had.
function keyContactsMergeSql(foundContactsSql) {
  const sources = KEPT_CONTACT_SOURCES.map(s => `'${s}'`).join(', ');
  return `(
    WITH kept AS (
      SELECT contact, position
        FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(key_contacts) = 'array' THEN key_contacts ELSE '[]'::jsonb END
             ) WITH ORDINALITY AS item(contact, position)
       WHERE contact->>'source' IN (${sources})
    ),
    found AS (
      SELECT contact, position
        FROM jsonb_array_elements(COALESCE(${foundContactsSql}::jsonb, '[]'::jsonb))
             WITH ORDINALITY AS item(contact, position)
       WHERE NOT EXISTS (
         SELECT 1 FROM kept
          WHERE (kept.contact->>'email' IS NOT NULL
                 AND lower(kept.contact->>'email') = lower(item.contact->>'email'))
             OR (regexp_replace(COALESCE(kept.contact->>'phone', ''), '\\D', '', 'g') <> ''
                 AND regexp_replace(COALESCE(kept.contact->>'phone', ''), '\\D', '', 'g')
                   = regexp_replace(COALESCE(item.contact->>'phone', ''), '\\D', '', 'g')
                 -- Ten sam numer (np. centrala) nie wyrzuca osoby od AI z imieniem lub e-mailem,
                 -- gdy zachowany kontakt to sam numer bez imienia.
                 AND (COALESCE(kept.contact->>'name', '') <> ''
                      OR (COALESCE(item.contact->>'name', '') = '' AND COALESCE(item.contact->>'email', '') = ''))))
    )
    SELECT jsonb_agg(contact ORDER BY grp, position)
      FROM (SELECT contact, position, 1 AS grp FROM found
            UNION ALL
            SELECT contact, position, 2 AS grp FROM kept) AS merged
  )`;
}

module.exports = { KEPT_CONTACT_SOURCES, keptSource, phoneContactsToAdd, keyContactsMergeSql };
