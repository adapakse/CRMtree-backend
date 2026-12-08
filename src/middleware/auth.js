"use strict";

const jwt      = require("jsonwebtoken");
const crypto   = require("crypto");
const passport = require("passport");
const { Strategy: SamlStrategy } = require("passport-saml");
const config   = require("../config");
const db       = require("../config/database");
const logger   = require("../utils/logger");
const { matchTenantSlug, resolveRequestHost } = require("../config/tenantHost");

// ─── SAML Strategy ─────────────────────────────────────────────────────────
// Inicjalizowana TYLKO gdy SAML_IDP_CERT jest ustawiony (środowisko produkcyjne).
// Na lokalnym dev (NODE_ENV=development) cert nie jest ustawiony → strategia
// nie jest rejestrowana → passport.authenticate('saml') zwróciłby błąd,
// ale route /api/auth/saml na dev jest obsługiwany przez stub w routes/auth.js.

const samlCert = config.saml?.idpCert;

if (samlCert && samlCert.length > 10) {
  logger.info("[SAML] Inicjalizacja strategii SAML", {
    entryPoint:  config.saml.entryPoint,
    issuer:      config.saml.issuer,
    callbackUrl: config.saml.callbackUrl,
  });

  // passport-saml v3+ wymaga certyfikatu w formacie PEM z nagłówkami.
  // Google Workspace dostarcza go jako gołe base64 — zawijamy w nagłówki PEM.
  const rawCert = samlCert.replace(/\s+/g, "");
  const pemCert = rawCert.startsWith("-----BEGIN CERTIFICATE-----")
    ? rawCert
    : [
        "-----BEGIN CERTIFICATE-----",
        ...rawCert.match(/.{1,64}/g),
        "-----END CERTIFICATE-----",
      ].join("\n");

  logger.info("[SAML] Certyfikat przygotowany", {
    pem_length:  pemCert.length,
    cert_starts: rawCert.slice(0, 20),
  });

  passport.use(
    new SamlStrategy(
      {
        entryPoint:                   config.saml.entryPoint,
        issuer:                       config.saml.issuer,
        callbackUrl:                  config.saml.callbackUrl,
        cert:                         pemCert,
        // Google Workspace podpisuje element <Response>, nie <Assertion>.
        // wantAssertionsSigned: true powoduje "Invalid signature" — Google
        // nie umieszcza podpisu na poziomie Assertion, tylko na Response.
        wantAssertionsSigned:         false,
        disableRequestedAuthnContext: true,
        // Wyłącz walidację InResponseTo — Google czasem nie zwraca tego pola
        validateInResponseTo:         'never',
      },
      async (profile, done) => {
        try {
          // ── Wyciągnij email z atrybutów SAML ─────────────────────────────
          const email =
            profile.email ||
            profile["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"] ||
            profile.nameID;

          if (!email) {
            logger.warn("[SAML] Brak atrybutu email w profilu SAML", { nameID: profile.nameID });
            return done(new Error("SAML: brak atrybutu email"));
          }

          // ── Ogranicz dostęp do domeny @worktrips.com ──────────────────────
          if (!email.toLowerCase().endsWith("@worktrips.com")) {
            logger.warn("[SAML] Próba logowania spoza domeny", { email });
            return done(new Error("SAML: konto spoza domeny @worktrips.com"));
          }

          // ── Znajdź istniejącego użytkownika — NIE twórz nowych ───────────
          // Tylko administratorzy mogą dodawać nowych użytkowników przez panel.
          const { rows } = await db.query(
            `SELECT id, email, first_name, last_name, display_name,
                    is_admin, is_active, crm_role, tenant_id, is_super_admin
             FROM users
             WHERE lower(email) = lower($1)
             LIMIT 1`,
            [email]
          );

          if (!rows.length) {
            logger.warn("[SAML] Użytkownik nie istnieje w systemie", { email });
            return done(new Error("SAML: konto nie zostało jeszcze dodane do systemu"));
          }

          const user = rows[0];

          if (!user.is_active) {
            logger.warn("[SAML] Konto nieaktywne", { email });
            return done(new Error("Account inactive"));
          }

          // ── Zaktualizuj last_login_at i saml_subject ─────────────────────
          await db.query(
            `UPDATE users
             SET last_login_at = NOW(),
                 saml_subject  = $1,
                 updated_at    = NOW()
             WHERE id = $2`,
            [profile.nameID, user.id]
          );

          logger.info("[SAML] Pomyślne uwierzytelnienie", { email, userId: user.id });
          return done(null, user);
        } catch (err) {
          logger.error("[SAML] Błąd strategii", { err: err.message });
          return done(err);
        }
      }
    )
  );
} else {
  logger.info("[SAML] Strategia SAML nieaktywna (brak SAML_IDP_CERT) — tryb deweloperski");
}

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
  try {
    const { rows } = await db.query(
      `SELECT id, email, first_name, last_name, display_name,
              is_admin, is_active, crm_role, tenant_id, is_super_admin
       FROM users WHERE id = $1`,
      [id]
    );
    done(null, rows[0] || null);
  } catch (err) {
    done(err);
  }
});

// ─── JWT helpers ────────────────────────────────────────────────────────────
// Mobile access tokens are short-lived: signing a phone out (DELETE
// /auth/devices) or a password change revokes only its refresh token, so the
// access token's lifetime is how long a lost phone keeps working. Web keeps
// the configured lifetime (default 8h).
const MOBILE_ACCESS_TOKEN_TTL = "15m";

function signAccessToken(user, { client = "web" } = {}) {
  const expiresIn = client === "mobile" ? MOBILE_ACCESS_TOKEN_TTL : config.jwt.expiresIn;
  return jwt.sign(
    {
      sub:            user.id,
      email:          user.email,
      name:           user.display_name,
      is_admin:       user.is_admin,
      tenant_id:      user.tenant_id   ?? null,
      is_super_admin: user.is_super_admin ?? false,
    },
    config.jwt.secret,
    { expiresIn, algorithm: "HS256" }
  );
}

function signRefreshToken(user) {
  const token = crypto.randomBytes(64).toString("hex");
  const hash  = crypto.createHash("sha256").update(token).digest("hex");
  return { token, hash };
}

const REFRESH_TTL_DAYS = { web: 7, mobile: 60 };

// Mobile tokens (ADR 001 §4) are bound to one device and live longer —
// biometric unlock replaces typing the password — which is also why reusing
// a rotated one revokes the whole device family (see POST /auth/refresh).
async function saveRefreshToken(userId, tenantId, hash, { client = "web", deviceId = null, deviceName = null } = {}) {
  const expiresAt = new Date(Date.now() + REFRESH_TTL_DAYS[client] * 24 * 3600 * 1000);
  await db.query(
    `INSERT INTO refresh_tokens (user_id, tenant_id, token_hash, expires_at, client, device_id, device_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [userId, tenantId, hash, expiresAt, client, deviceId, deviceName]
  );
}

// An external account (users.is_external) takes part in projects only. Besides
// the Projects API it may reach its own session, its own profile, and the
// tenant settings the web app reads at start-up (writes there are admin-only).
const EXTERNAL_USER_API_PREFIXES = ["/api/projects", "/api/auth", "/api/profile", "/api/admin/settings"];

function isAllowedForExternalUser(originalUrl) {
  const path = originalUrl.split("?")[0];
  if (/^\/api\/entity-attachments\/(project|project-task)\//.test(path)) return true;
  return EXTERNAL_USER_API_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

// ─── requireAuth middleware ──────────────────────────────────────────────────
async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "No token provided" });
  }
  const token = authHeader.slice(7);
  try {
    const decoded = jwt.verify(token, config.jwt.secret, { algorithms: ["HS256"] });
    // Tokens with an audience belong to one narrow use (MCP access tokens for
    // AI assistants, OAuth consent tickets) and must never open a session.
    if (decoded.aud !== undefined) {
      return res.status(401).json({ error: "Invalid token" });
    }
    const { rows } = await db.query(
      `SELECT id, email, first_name, last_name, display_name,
              is_admin, is_active, crm_role, tenant_id, is_super_admin,
              is_external, can_create_projects, can_view_ksef_invoices
       FROM users WHERE id = $1`,
      [decoded.sub]
    );
    if (!rows.length || !rows[0].is_active) {
      return res.status(401).json({ error: "User not found or inactive" });
    }
    req.user     = rows[0];
    req.tenantId = rows[0].tenant_id ?? null;
    if (rows[0].is_external && !isAllowedForExternalUser(req.originalUrl)) {
      return res.status(403).json({ error: "Konto zewnętrzne ma dostęp tylko do modułu Projekty." });
    }
    if (req.tenantId) {
      const { rows: tRows } = await db.query(
        `SELECT dwh_schema_prefix, deleted_at FROM tenants WHERE id = $1`,
        [req.tenantId]
      );
      // Re-checked on every request (not cached in the JWT) — a tenant
      // soft-deleted after this token was issued locks its users out
      // immediately, on their very next call, with no token revocation needed.
      if (tRows[0]?.deleted_at) {
        return res.status(401).json({ error: "User not found or inactive" });
      }
      req.dwhPrefix = tRows[0]?.dwh_schema_prefix ?? 'crmtree_gold';
    } else {
      req.dwhPrefix = 'crmtree_gold';
    }

    // ── Tenant-subdomain isolation guard ────────────────────────────────────
    // When the request lands on a recognized tenant-subdomain SHAPE
    // (acme.crmtree.pl), the session's tenant must match the tenant that
    // subdomain actually resolves to — refused otherwise. This covers two
    // cases identically: (a) the subdomain belongs to a DIFFERENT, real
    // tenant (hostTenantId set, but not this session's), and (b) the
    // subdomain doesn't match any active tenant at all (hostTenantId is
    // null — users.tenant_id is NOT NULL for every authenticated user, so
    // it can never equal a null hostTenantId). Neither should be usable
    // with a live session; a session from tenant A must not work on tenant
    // B's subdomain, and no session should work on a nonexistent one.
    // app.crmtree.pl (and any unrecognized/reserved host) never matches a
    // slug, so it stays the universal fallback login for every tenant.
    const requestHost = resolveRequestHost(req);
    const hostSlug = matchTenantSlug(requestHost);
    if (hostSlug) {
      const { rows: hostTenantRows } = await db.query(
        "SELECT id FROM tenants WHERE slug = $1 AND is_active = true AND deleted_at IS NULL LIMIT 1",
        [hostSlug]
      );
      const hostTenantId = hostTenantRows[0]?.id ?? null;
      if (hostTenantId !== req.tenantId) {
        logger.warn("[auth] tenant host/session mismatch", {
          host: requestHost, hostTenantId, sessionTenantId: req.tenantId, userId: req.user.id,
        });
        return res.status(403).json({
          error: "To konto nie należy do organizacji pod tym adresem.",
          code: "TENANT_HOST_MISMATCH",
        });
      }
    }

    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({ error: "Token expired", code: "TOKEN_EXPIRED" });
    }
    return res.status(401).json({ error: "Invalid token" });
  }
}

// ─── requireAdmin middleware ─────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (!req.user?.is_admin) {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

// ─── requireSuperAdmin middleware ────────────────────────────────────────────
function requireSuperAdmin(req, res, next) {
  if (!req.user?.is_super_admin) {
    return res.status(403).json({ error: "Super admin access required" });
  }
  next();
}

module.exports = {
  passport,
  requireAuth,
  requireAdmin,
  requireSuperAdmin,
  signAccessToken,
  signRefreshToken,
  saveRefreshToken,
};
