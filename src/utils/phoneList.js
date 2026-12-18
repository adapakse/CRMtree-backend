'use strict';

// Kilka numerów wpisanych w jedno pole ("+48 58 346 17 00, +48 58 751 11 00") —
// z pliku importu albo wpisanych ręcznie po przecinku. Dzieli tylko po przecinku,
// średniku i nowej linii, i tylko gdy każda część wygląda na pełny numer
// (co najmniej 7 cyfr): "58 346 17 00, wew. 12" zostaje jednym numerem.
// Powtórzony numer (te same cyfry) wypada. Zwraca [] dla pustej wartości.
const PHONE_SEPARATORS = /[,;\n]+/;
const MIN_PHONE_DIGITS = 7;

function phoneDigits(value) {
  return value == null ? '' : String(value).replace(/\D/g, '');
}

function splitPhoneNumbers(value) {
  const text = value == null ? '' : String(value).trim();
  if (!text) return [];
  const parts = text.split(PHONE_SEPARATORS).map(part => part.trim()).filter(Boolean);
  if (parts.length < 2 || parts.some(part => phoneDigits(part).length < MIN_PHONE_DIGITS)) return [text];

  const seen = new Set();
  return parts.filter(part => {
    const digits = phoneDigits(part);
    if (seen.has(digits)) return false;
    seen.add(digits);
    return true;
  });
}

module.exports = { splitPhoneNumbers, phoneDigits, MIN_PHONE_DIGITS };
