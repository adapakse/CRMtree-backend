"use strict";

require("dotenv").config({ path: ".env.local", override: false });
require("dotenv").config({ override: false });

function required(name) {
  const v = process.env[name];
  if (!v && process.env.NODE_ENV === "production") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v || "";
}

function optional(name, defaultValue = "") {
  return process.env[name] || defaultValue;
}

const config = {
  env: optional("NODE_ENV", "development"),
  port: parseInt(optional("PORT", "3000")),
  appUrl: optional("APP_URL", "http://localhost:3000"),
  frontendUrl: optional("FRONTEND_URL", "http://localhost:4200"),
  isDev: optional("NODE_ENV", "development") === "development",
  isProd: optional("NODE_ENV", "development") === "production",

  db: {
    host: optional("DB_HOST", "localhost"),
    port: parseInt(optional("DB_PORT", "5432")),
    database: optional("DB_NAME", "worktrips_doc"),
    user: optional("DB_USER", "postgres"),
    password: optional("DB_PASSWORD", ""),
    ssl: optional("DB_SSL", "false") === "true",
    poolMax: parseInt(optional("DB_POOL_MAX", "20")),
    idleTimeoutMillis: parseInt(optional("DB_POOL_IDLE_TIMEOUT", "30000")),
    connectionTimeoutMillis: parseInt(
      optional("DB_POOL_CONNECTION_TIMEOUT", "10000"),
    ),
  },

  jwt: {
    secret: optional(
      "JWT_SECRET",
      "dev_secret_change_in_production_min_64_chars_xxxxxxxxxxxxxxxxxxxx",
    ),
    expiresIn: optional("JWT_EXPIRES_IN", "8h"),
    refreshExpiresIn: optional("JWT_REFRESH_EXPIRES_IN", "7d"),
  },

  saml: {
    entryPoint: optional("SAML_ENTRY_POINT"),
    issuer: optional("SAML_ISSUER", "worktrips-doc"),
    callbackUrl: optional("SAML_CALLBACK_URL"),
    idpCert: optional("SAML_IDP_CERT"),
  },

  storage: {
    accountName: optional("AZURE_STORAGE_ACCOUNT_NAME"),
    accountKey: optional("AZURE_STORAGE_ACCOUNT_KEY"),
    connectionString: optional("AZURE_STORAGE_CONNECTION_STRING"),
    container: optional("AZURE_STORAGE_CONTAINER", "documents"),
  },

  // System e-mails (reminders, daily digest, project notifications) go out
  // through ZeptoMail (Zoho's transactional service) over SMTP. Host and the
  // Send Mail token come from the Mail Agent's SMTP tab in ZeptoMail; the
  // host differs per Zoho data centre, so it has no default.
  email: {
    from: optional("EMAIL_FROM", "noreply@crmtree.pl"),
    fromName: optional("EMAIL_FROM_NAME", "CRMtree"),
    smtp: {
      host: optional("EMAIL_SMTP_HOST", ""),
      port: parseInt(optional("EMAIL_SMTP_PORT", "587"), 10),
      user: optional("EMAIL_SMTP_USER", "emailapikey"),
      password: optional("EMAIL_SMTP_PASSWORD", ""),
    },
    // Development environments (local, INT) only log e-mails unless this is on.
    sendInDev: optional("EMAIL_SEND_IN_DEV", "false") === "true",
    // The SMTP credentials belong to a ZeptoMail sandbox Mail Agent: mails go
    // through ZeptoMail (visible in its logs, bounces can be simulated) but are
    // never delivered. Lets test environments run the real sending path even
    // though their database holds real people's addresses.
    sandbox: optional("EMAIL_SANDBOX", "false") === "true",
    // "smtp" (default) or "api" — ZeptoMail's HTTP API with the same Send Mail
    // token (EMAIL_SMTP_PASSWORD). The API works where ZeptoMail refuses the SMTP
    // login (seen on 2026-12-02 for a sandbox agent of an account under review).
    transport: optional("EMAIL_TRANSPORT", "smtp"),
    apiUrl: optional("EMAIL_API_URL", "https://api.zeptomail.eu/v1.1/email"),
  },

  // ─── Google Workspace / Gmail API ─────────────────────────────────────────
  // Dwa tryby autoryzacji (można stosować jeden lub oba równolegle):
  //
  // [A] Service Account z Domain-Wide Delegation — wysyłka "w imieniu" skrzynki
  //     GOOGLE_SERVICE_ACCOUNT_JSON  — cała zawartość pliku JSON (env secrets)
  //     GOOGLE_SERVICE_ACCOUNT_FILE  — ścieżka do pliku JSON (lokalnie)
  //
  // [B] OAuth2 per-user — każdy handlowiec autoryzuje własne konto Google
  //     Wymagane: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI
  //     Opcjonalne: GOOGLE_PUBSUB_TOPIC — do odbierania push-notyfikacji Gmail
  //
  google: {
    // [A] Service Account
    serviceAccountJson: optional("GOOGLE_SERVICE_ACCOUNT_JSON"),
    serviceAccountFile: optional("GOOGLE_SERVICE_ACCOUNT_FILE"),
    impersonateEmail: optional(
      "GOOGLE_IMPERSONATE_EMAIL",
      "noreply@worktrips.com",
    ),
    sendInDev: optional("GOOGLE_SEND_IN_DEV", "false") === "true",

    // API key (Drive Picker widget)
    apiKey: optional("GOOGLE_API_KEY"),

    // [B] OAuth2 per-user
    clientId:    optional("GOOGLE_CLIENT_ID"),
    clientSecret: optional("GOOGLE_CLIENT_SECRET"),
    // "Sign in with Google" (routes/auth.js /google) — own callback URL on the
    // same OAuth client, e.g. https://app.int.crmtree.pl/api/auth/google/callback.
    // Unset = the routes answer 503.
    loginRedirectUri: optional("GOOGLE_LOGIN_REDIRECT_URI"),
    redirectUri:  optional(
      "GOOGLE_REDIRECT_URI",
      "http://localhost:3000/api/crm/gmail/oauth/callback",
    ),
    // SEObot — Search Console uses its own OAuth client in CRMtree's own GCP
    // project. The shared GOOGLE_CLIENT_ID above belongs to a Worktrips GCP
    // project CRMtree can't administer (can't add test users, so the consent
    // screen 403s). Falls back to the shared client only so an environment
    // keeps working until its GOOGLE_GSC_CLIENT_* secrets are set. The pair
    // falls back together — a new ID with the old secret would never auth.
    ...(optional("GOOGLE_GSC_CLIENT_ID") && optional("GOOGLE_GSC_CLIENT_SECRET")
      ? { gscClientId: optional("GOOGLE_GSC_CLIENT_ID"), gscClientSecret: optional("GOOGLE_GSC_CLIENT_SECRET") }
      : { gscClientId: optional("GOOGLE_CLIENT_ID"), gscClientSecret: optional("GOOGLE_CLIENT_SECRET") }),
    gscRedirectUri: optional(
      "GOOGLE_GSC_REDIRECT_URI",
      "http://localhost:3000/api/crm/seo/gsc/oauth/callback",
    ),
    // Pub/Sub topic (format: projects/<project>/topics/<topic>)
    // Wymagany do rejestracji Gmail watch (gmail.users.watch).
    pubsubTopic: optional("GOOGLE_PUBSUB_TOPIC"),
    // Pub/Sub subskrypcja pull (format: projects/<project>/subscriptions/<name>)
    // Zastępuje push webhook — aplikacja sama odpytuje kolejkę.
    pubsubSubscription: optional("GOOGLE_PUBSUB_SUBSCRIPTION"),
  },

  // ─── Microsoft / Outlook (Microsoft Graph API) ────────────────────────────
  // OAuth2 per-user — each user authorizes their own Outlook/M365 account.
  // azure_tenant_id in tenant_email_providers.extra_config overrides tenantId.
  microsoft: {
    clientId:     optional("MICROSOFT_CLIENT_ID"),
    clientSecret: optional("MICROSOFT_CLIENT_SECRET"),
    redirectUri:  optional(
      "MICROSOFT_REDIRECT_URI",
      "http://localhost:3000/api/crm/outlook/oauth/callback",
    ),
    tenantId:     optional("MICROSOFT_TENANT_ID", "common"),
  },

  // ─── Zoho Mail API ────────────────────────────────────────────────────────
  // OAuth2 per-user — each user authorizes their own Zoho Mail account.
  // accounts_server received in callback is stored per-user (multi-DC support).
  // Auth URL targets EU DC; other DCs work automatically via accounts_server.
  zoho: {
    clientId:    optional("ZOHO_CLIENT_ID"),
    clientSecret: optional("ZOHO_CLIENT_SECRET"),
    redirectUri:  optional(
      "ZOHO_REDIRECT_URI",
      "http://localhost:3001/api/crm/zoho/oauth/callback",
    ),
  },

  // ─── Yandex Mail ──────────────────────────────────────────────────────────
  // OAuth2 per-user. Yandex has no public mail REST API — reading and sending go
  // over IMAP/SMTP with XOAUTH2 — but a single set of endpoints serves every
  // regional mailbox (@yandex.by, @yandex.ru, @yandex.com), so unlike Zoho there
  // is no per-account data centre to resolve.
  yandex: {
    clientId:     optional("YANDEX_CLIENT_ID"),
    clientSecret: optional("YANDEX_CLIENT_SECRET"),
    redirectUri:  optional(
      "YANDEX_REDIRECT_URI",
      "http://localhost:3001/api/crm/yandex/oauth/callback",
    ),
  },

  signus: {
    baseUrl: optional("SIGNUS_API_BASE_URL", "https://api.signus.eu/v1"),
    apiKey: optional("SIGNUS_API_KEY"),
    webhookSecret: optional("SIGNUS_WEBHOOK_SECRET"),
  },

  rateLimit: {
    windowMs: parseInt(optional("RATE_LIMIT_WINDOW_MS", "900000")),
    // Per signed-in user (see middleware/api-rate-limit.js); the dashboard alone polls every minute.
    max: parseInt(optional("RATE_LIMIT_MAX", "1000")),
  },

  upload: {
    maxSizeMb: parseInt(optional("MAX_FILE_SIZE_MB", "50")),
    allowedMimeTypes: optional(
      "ALLOWED_MIME_TYPES",
      "application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword",
    ).split(","),
  },

  htcd: {
    apiUrl: optional("HTCD_API_URL", "https://api-htcd.worktrips.com"),
    apiKey: optional("HTCD_API_KEY"),
  },

  // NOTE: unused since migration 0327 (2026-10-08) — every AI call now runs on
  // the tenant's own key (tenant_ai_config). Kept for one release so a code
  // rollback still finds its configuration; remove it, and the Key Vault secret
  // reference, afterwards.
  anthropic: {
    apiKey: optional("ANTHROPIC_API_KEY"),
  },

  pexels: {
    apiKey: optional("PEXELS_API_KEY"),
  },

  // IndexNow key — not a secret (it's published as crmtree.pl/<key>.txt from
  // the crmtree-landing repo). Unset = IndexNow pings disabled, which is what
  // local dev and INT should be: only production publishes the real blog.
  indexNow: {
    key: optional("INDEXNOW_KEY"),
  },

  // SEObot Social — one-click multi-platform publishing at article publish time.
  // X (Twitter) intentionally excluded for now (on hold, needs a paid API tier).
  linkedin: {
    clientId: optional("LINKEDIN_CLIENT_ID"),
    clientSecret: optional("LINKEDIN_CLIENT_SECRET"),
    redirectUri: optional("LINKEDIN_REDIRECT_URI", "http://localhost:3000/api/crm/seo/social/linkedin/oauth/callback"),
  },
  meta: {
    appId: optional("META_APP_ID"),
    appSecret: optional("META_APP_SECRET"),
    redirectUri: optional("META_REDIRECT_URI", "http://localhost:3000/api/crm/seo/social/facebook/oauth/callback"),
  },

  // Mobile app (ADR 001) — oldest app version still allowed to talk to this
  // API. Raising it forces an update without shipping backend code.
  // Push notifications of the mobile app. Without the service account the
  // backend simply does not push.
  push: {
    firebaseServiceAccountJson: optional("FIREBASE_SERVICE_ACCOUNT_JSON", ""),
  },
  // NOTE: the mobile form assistants ran on this shared Azure OpenAI deployment
  // until migration 0327 (2026-10-08). They now use the TENANT's own provider,
  // key and model (tenant_ai_config, purpose 'assistant'), so nothing reads these
  // variables any more. Kept for one release so a code rollback still finds its
  // configuration; delete them, and the Container App variables, afterwards.
  azureOpenAi: {
    endpoint: optional("AZURE_OPENAI_ENDPOINT", ""),
    apiKey: optional("AZURE_OPENAI_API_KEY", ""),
    deployment: optional("AZURE_OPENAI_DEPLOYMENT", "gpt-4.1-mini"),
    apiVersion: optional("AZURE_OPENAI_API_VERSION", "2024-10-21"),
  },
  mobile: {
    minVersionAndroid: optional("MOBILE_MIN_VERSION_ANDROID", "0.0.0"),
    minVersionIos: optional("MOBILE_MIN_VERSION_IOS", "0.0.0"),
  },
};

// The fallback secret is public (it is in this file): a production start without
// JWT_SECRET would let anyone sign valid tokens, so refuse to start instead.
if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET must be set in production");
}

module.exports = config;
