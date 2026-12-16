"use strict";

// logo_url on leads and partners is a path inside the shared blob container,
// read back by GET /:id/logo-img. The only paths the app itself creates are
// enrichment uploads: "logos/<timestamp>_<name>.<ext>". A client may set such a
// path, clear the logo, or send back the value the record already has; any
// other value could point at another company's document in the same container.
const LOGO_PATH_RE = /^logos\/[A-Za-z0-9_.-]+$/;

function isAllowedLogoUpdate(next, current) {
  if (next === null || next === "") return true;
  if (typeof next !== "string") return false;
  if (current !== undefined && current !== null && next === current) return true;
  return LOGO_PATH_RE.test(next) && !next.includes("..");
}

module.exports = { isAllowedLogoUpdate };
