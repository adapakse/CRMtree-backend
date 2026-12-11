'use strict';

const express       = require('express');
const cors          = require('cors');
const helmet        = require('helmet');
const compression   = require('compression');
const morgan        = require('morgan');
const passport      = require('passport');
const config        = require('./config');
const logger        = require('./utils/logger');
const { apiRateLimit } = require('./middleware/api-rate-limit');
const { errorHandler, notFound, injectAuditContext } = require('./middleware/errorHandler');
const { isAllowedOrigin } = require('./utils/corsOrigin');

// Routes
const authRoutes          = require('./routes/auth');
const documentRoutes      = require('./routes/documents');
const tagRoutes           = require('./routes/tags');
const workflowRoutes      = require('./routes/workflow');
const signingRoutes       = require('./routes/signing');
const userRoutes          = require('./routes/users');
const groupRoutes         = require('./routes/groups');
const documentGroupRoutes = require('./routes/documentGroups');
const logRoutes           = require('./routes/logs');
const attachmentRoutes    = require('./routes/attachments');
const settingsRoutes      = require('./routes/settings');
const adminDataRoutes 	  = require('./routes/admin-data');
const adminTenantsRoutes  = require('./routes/admin-tenants');
const adminBillingRoutes  = require('./routes/admin-billing');
const onboardingSurveyRoutes = require('./routes/onboarding-survey');
const adminProspectsRoutes        = require('./routes/admin-prospects');
const crmProspectsDashboardRoutes = require('./routes/crm-prospects-dashboard');
const projectRoutes            = require('./routes/projects');
const projectTaskRoutes        = require('./routes/project-tasks');
const projectFinanceRoutes     = require('./routes/project-finance');
const projectPortfolioRoutes   = require('./routes/project-portfolio');
const adminProjectConfigRoutes = require('./routes/admin-project-config');
const adminFieldDefinitionRoutes = require('./routes/admin-field-definitions');
const adminKsefRoutes          = require('./routes/admin-ksef');
const ksefRoutes               = require('./routes/ksef');
const profileRoutes       = require('./routes/profile');
const crmGmail 		  = require('./routes/crm-gmail');
const crmOutlook      = require('./routes/crm-outlook');
const crmZoho         = require('./routes/crm-zoho');
const crmYandex       = require('./routes/crm-yandex');
const crmEmail        = require('./routes/crm-email');
const crmWhatsapp     = require('./routes/crm-whatsapp');
const pbxRoutes       = require('./routes/pbx');
const adminPbxRoutes  = require('./routes/admin-pbx');
const smsRoutes       = require('./routes/sms');
const adminCallAnalysisRoutes = require('./routes/admin-call-analysis');
const publicBlogRoutes    = require('./routes/public-blog');
const publicTenantsRoutes = require('./routes/public-tenants');
const publicAppConfigRoutes = require('./routes/public-app-config');

const openapiRoutes = require('./routes/openapi');
// ── CRM Routes ────────────────────────────────────────────── ★ DODANE
const crmLeadsRoutes        = require('./routes/crm-leads');
const crmMobileRoutes = require('./routes/crm-mobile');
const assistantRoutes = require('./routes/assistant');
const crmPartnersRoutes     = require('./routes/crm-partners');
const crmGroupsRoutes       = require('./routes/crm-groups');
const crmSubstitutionsRoutes = require('./routes/crm-substitutions');
const crmDashboardRoutes    = require('./routes/crm-dashboard');
const crmTransactionsRoutes = require('./routes/crm-transactions');
const crmImportRoutes       = require('./routes/crm-import');
const crmSalesDataRoutes    = require('./routes/crm-sales-data');
const crmBudgetsRoutes      = require('./routes/crm-budgets');
const crmChurnRoutes        = require('./routes/crm-churn');
const crmDocumentsRoutes    = require('./routes/crm-documents');
const crmConsentsRoutes     = require('./routes/crm-consents');
const crmSeoRoutes          = require('./routes/crm-seo');
const crmEmailCampaignsRoutes = require('./routes/crm-email-campaigns');
const sendgridWebhookRoutes = require('./routes/sendgrid-webhook');
const crmGoogleAdsRoutes = require('./routes/crm-google-ads');
const mcpRoutes = require('./routes/mcp');
const crmMcpRoutes = require('./routes/crm-mcp');
const oauthRoutes = require('./routes/oauth');
const oauthMetadataRoutes = require('./routes/oauth-metadata');
const googleAdsWebhookRoutes = require('./routes/google-ads-webhook');

require('./middleware/auth');

const { attachErrorCode } = require('./middleware/error-code');

const app = express();

// ─── Trust proxy ──────────────────────────────────────────
// App stoi za reverse proxy (Azure App Service / App Gateway / nginx).
// Bez tego req.ip zwraca IP proxy, przez co rate limiter widzi wszystkich
// userow jako jednego klienta i blokuje cala aplikacje po dobiciu limitu.
// '1' = ufamy jednemu hopowi proxy. Zwiekszyc, jesli warstw proxy jest wiecej.
app.set('trust proxy', 2);

// Every error answer with a known message gets its stable `code`, which the
// web and the mobile app turn into a text in the user's language.
app.use(attachErrorCode);

// ─── Security headers ─────────────────────────────────────
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc:  ["'self'"],
      scriptSrc:   ["'self'"],
      styleSrc:    ["'self'", "'unsafe-inline'"],
      imgSrc:      ["'self'", 'data:', 'blob:'],
      connectSrc:  ["'self'"],
      frameSrc:    ["'none'"],
      objectSrc:   ["'none'"],
      upgradeInsecureRequests: [],
    },
  },
}));

// ─── CORS ──────────────────────────────────────────────────
// origin is a function (not a static list) so any tenant subdomain
// (https://{slug}.crmtree.pl) is accepted alongside the app/API base URLs —
// see utils/corsOrigin.js for the allow-list logic.
app.use(cors({
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) return callback(null, true);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods:     ['GET','POST','PUT','PATCH','DELETE','OPTIONS'],
  // ★ dodano X-CRM-API-Key do allowedHeaders
  allowedHeaders: ['Content-Type','Authorization','X-Requested-With','X-CRM-API-Key'],
}));

// ─── Rate limiter ─────────────────────────────────────────
app.use('/api/', apiRateLimit);

// ─── SendGrid Event Webhook (e-mail campaigns) — raw body for the signature check, before express.json ──
app.use('/api/webhooks/sendgrid', express.raw({ type: '*/*', limit: '5mb' }), sendgridWebhookRoutes);

// ─── Request parsing ──────────────────────────────────────
app.use((req, res, next) => {
  if (req.path === '/api/signing/webhook') {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      req.rawBody = data;
      try { req.body = JSON.parse(data); } catch { req.body = {}; }
      next();
    });
  } else {
    next();
  }
});

// WhatsApp webhook signature verification (X-Hub-Signature-256) needs the
// exact raw bytes Meta signed, not the re-serialized JSON — capturing it here
// via express.json()'s own verify hook avoids a second manual body-reader
// (unlike /signing/webhook above) and doesn't affect any other route's parsing.
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    if (req.path === '/api/crm/whatsapp/webhook') {
      req.rawBody = buf;
    }
  },
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ─── Google Ads lead form webhook — no CRM session, the token in the URL picks the tenant ──
app.use('/api/webhooks/google-ads', googleAdsWebhookRoutes);
app.use(compression());

// ─── HTTP logging ─────────────────────────────────────────
app.use(morgan(
  config.isDev ? 'dev' : ':method :url :status :res[content-length] - :response-time ms',
  { stream: { write: msg => logger.info(msg.trim()) } }
));

// ─── Passport ─────────────────────────────────────────────
app.use(passport.initialize());

// ─── Health check (unauthenticated) ───────────────────────
app.get('/health', async (req, res) => {
  try {
    const db = require('./config/database');
    const pg = await db.healthCheck();
    res.json({ status: 'ok', pg: pg.pg_version.split(' ')[0], time: pg.now });
  } catch (err) {
    res.status(503).json({ status: 'error', error: err.message });
  }
});

// ─── API Routes ───────────────────────────────────────────
app.use('/api/public/blog',     publicBlogRoutes);
app.use('/api/public/tenants',  publicTenantsRoutes);
app.use('/api/public/app-config', publicAppConfigRoutes);
app.use('/api/auth',            authRoutes);
app.use('/api/openapi.json', openapiRoutes);
app.use('/api/documents',       documentRoutes);

app.use('/api/documents/:documentId/tags',     tagRoutes);
app.use('/api/documents/:documentId/workflow', workflowRoutes);

app.use('/api',                 signingRoutes);

app.use('/api/admin/users',     userRoutes);
app.use('/api/admin/logs',      logRoutes);
app.use('/api/admin/settings',  settingsRoutes);
app.use('/api/admin/data',     adminDataRoutes);
app.use('/api/admin/tenants', adminTenantsRoutes);
app.use('/api/admin/billing', adminBillingRoutes);
app.use('/api/admin/onboarding-survey', onboardingSurveyRoutes);
app.use('/api/admin/prospects', adminProspectsRoutes);
app.use('/api/profile',         profileRoutes);
app.use('/api/crm/gmail',   crmGmail);
app.use('/api/crm/outlook', crmOutlook);
app.use('/api/crm/zoho',    crmZoho);
app.use('/api/crm/yandex',  crmYandex);
app.use('/api/crm/email',   crmEmail);
app.use('/api/crm/whatsapp', crmWhatsapp);
app.use('/api/pbx',          pbxRoutes);
app.use('/api/admin/pbx',    adminPbxRoutes);
app.use('/api/sms',          smsRoutes);
app.use('/api/admin/call-analysis', adminCallAnalysisRoutes);

app.use('/api/groups',          groupRoutes);
app.use('/api/document-groups', documentGroupRoutes);
app.use('/api/documents/:documentId/attachments', attachmentRoutes);

// ── CRM API Routes ────────────────────────────────────────── ★ DODANE
app.use('/api/crm/mobile',       crmMobileRoutes);
app.use('/api/assistant',        assistantRoutes);
app.use('/api/crm/leads',        crmLeadsRoutes);
app.use('/api/crm/partners',     crmPartnersRoutes);
app.use('/api/crm/groups',       crmGroupsRoutes);
app.use('/api/crm/substitutions', crmSubstitutionsRoutes);
app.use('/api/crm/dashboard',    crmDashboardRoutes);
app.use('/api/crm/transactions', crmTransactionsRoutes);
app.use('/api/crm/import',       crmImportRoutes);
app.use('/api/crm/sales-data',   crmSalesDataRoutes);
app.use('/api/crm/budgets',      crmBudgetsRoutes);
app.use('/api/crm/churn',        crmChurnRoutes);
app.use('/api/crm/documents',    crmDocumentsRoutes);
app.use('/api/crm/consents',     crmConsentsRoutes);
app.use('/api/crm/email-campaigns', crmEmailCampaignsRoutes);
app.use('/api/crm/inbox',    require('./routes/crm-inbox'));
app.use('/api/crm/google-ads', crmGoogleAdsRoutes);
app.use('/api/crm/mcp',      crmMcpRoutes);
app.use('/api/mcp',          mcpRoutes);
app.use('/api/oauth',        oauthRoutes);
app.use(['/.well-known', '/api/.well-known'], oauthMetadataRoutes);
app.use('/api/crm/seo',          crmSeoRoutes);
app.use('/api/crm/prospects-dashboard', crmProspectsDashboardRoutes);

app.use('/api/entity-attachments', require('./routes/entity-attachments'));
// Before the /:id routers, which would read "portfolio" as a project id.
app.use('/api/projects/portfolio',   projectPortfolioRoutes);
app.use('/api/projects/:id/tasks',   projectTaskRoutes);
app.use('/api/projects/:id/finance', projectFinanceRoutes);
app.use('/api/projects',             projectRoutes);
app.use('/api/admin/project-config', adminProjectConfigRoutes);
app.use('/api/admin/field-definitions', adminFieldDefinitionRoutes);
app.use('/api/admin/ksef',           adminKsefRoutes);
app.use('/api/admin/inbox',          require('./routes/admin-inbox'));
app.use('/api/ksef',                 ksefRoutes);

// ─── Workflow global endpoints ─────────────────────────────
const { requireAuth } = require('./middleware/auth');

// ── GET /api/workflow/my-tasks ────────────────────────────
app.get('/api/workflow/my-tasks', requireAuth, injectAuditContext, async (req, res, next) => {
  try {
    const db = require('./config/database');
    const { rows } = await db.query(
      `SELECT wt.*,
              d.doc_number, d.name AS document_name, d.status AS document_status,
              assigner.display_name AS assigner_name,
              gp.name AS group_name, gp.display_name AS group_display
       FROM workflow_tasks wt
       JOIN documents d ON d.id = wt.document_id AND d.deleted_at IS NULL AND d.tenant_id = $2
       LEFT JOIN users assigner ON assigner.id = wt.assigned_by
       LEFT JOIN group_profiles gp ON gp.id = d.group_id
       WHERE wt.assigned_to = $1 AND wt.task_status IN ('pending','in_progress')
         AND wt.tenant_id = $2
       ORDER BY wt.created_at DESC`,
      [req.user.id, req.tenantId]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

// ── GET /api/workflow/all-tasks ───────────────────────────
app.get('/api/workflow/all-tasks', requireAuth, injectAuditContext, async (req, res, next) => {
  try {
    const db = require('./config/database');
    const isAdmin = req.user.is_admin;

    let query, params;
    if (isAdmin) {
      query = `
        SELECT wt.*,
               d.doc_number, d.name AS document_name, d.status AS document_status,
               assignee.display_name AS assignee_name,
               assigner.display_name AS assigner_name,
               gp.name AS group_name, gp.display_name AS group_display
        FROM workflow_tasks wt
        JOIN documents d ON d.id = wt.document_id AND d.deleted_at IS NULL AND d.tenant_id = $1
        LEFT JOIN users assignee ON assignee.id = wt.assigned_to
        LEFT JOIN users assigner ON assigner.id = wt.assigned_by
        LEFT JOIN group_profiles gp ON gp.id = d.group_id
        WHERE wt.tenant_id = $1
        ORDER BY wt.created_at DESC`;
      params = [req.tenantId];
    } else {
      query = `
        SELECT wt.*,
               d.doc_number, d.name AS document_name, d.status AS document_status,
               assignee.display_name AS assignee_name,
               assigner.display_name AS assigner_name,
               gp.name AS group_name, gp.display_name AS group_display
        FROM workflow_tasks wt
        JOIN documents d ON d.id = wt.document_id AND d.deleted_at IS NULL AND d.tenant_id = $2
        LEFT JOIN users assignee ON assignee.id = wt.assigned_to
        LEFT JOIN users assigner ON assigner.id = wt.assigned_by
        LEFT JOIN group_profiles gp ON gp.id = d.group_id
        WHERE wt.tenant_id = $2
          AND d.group_id IN (
            SELECT group_id FROM user_group_roles WHERE user_id = $1 AND tenant_id = $2
          )
        ORDER BY wt.created_at DESC`;
      params = [req.user.id, req.tenantId];
    }

    const { rows } = await db.query(query, params);
    res.json(rows);
  } catch (err) { next(err); }
});

// ── GET /api/workflow/kanban-docs ─────────────────────────
app.get('/api/workflow/kanban-docs', requireAuth, injectAuditContext, async (req, res, next) => {
  try {
    const db = require('./config/database');
    const isAdmin = req.user.is_admin;

    // Always pass [userId, tenantId] so $1=userId and $2=tenantId are stable.
    // For admins groupFilter is empty, so $1 goes unused but params stay consistent.
    const params = [req.user.id, req.tenantId];

    const groupFilter = isAdmin
      ? ''
      : `AND (
           d.group_id IN (
             SELECT group_id FROM user_group_roles WHERE user_id = $1 AND tenant_id = $2
           )
           OR d.id IN (
             SELECT document_id FROM workflow_tasks
             WHERE assigned_to = $1
               AND tenant_id = $2
               AND task_status IN ('pending','in_progress')
           )
         )`;

    const { rows } = await db.query(
      `SELECT d.id, d.doc_number, d.name, d.status, d.expiration_date,
              d.doc_type, d.payment_status,
              (d.doc_type = 'invoice' AND d.expiration_date < CURRENT_DATE
                AND COALESCE(d.payment_status, '') <> 'paid') AS is_payment_overdue,
              d.owner_id, u.display_name AS owner_name,
              gp.name AS group_name, gp.display_name AS group_display,
              (SELECT COUNT(*)
               FROM workflow_tasks wt
               WHERE wt.document_id = d.id
                 AND wt.tenant_id = $2
                 AND wt.task_status IN ('pending','in_progress')) AS active_task_count,
              (SELECT json_agg(json_build_object(
                'id',          wt.id,
                'task_type',   wt.task_type,
                'task_status', wt.task_status,
                'assigned_to', wt.assigned_to,
                'assignee_name', au.display_name,
                'assigner_name', ab.display_name,
                'due_date',    wt.due_date,
                'message',     wt.message
              ) ORDER BY wt.created_at)
               FROM workflow_tasks wt
               LEFT JOIN users au ON au.id = wt.assigned_to
               LEFT JOIN users ab ON ab.id = wt.assigned_by
               WHERE wt.document_id = d.id
                 AND wt.tenant_id = $2
                 AND wt.task_status IN ('pending','in_progress')) AS active_tasks
       FROM documents d
       LEFT JOIN users u ON u.id = d.owner_id
       LEFT JOIN group_profiles gp ON gp.id = d.group_id
       WHERE d.deleted_at IS NULL AND d.tenant_id = $2
       ${groupFilter}
       ORDER BY d.updated_at DESC`,
      params
    );
    res.json(rows);
  } catch (err) { next(err); }
});

// ─── 404 & error handler ──────────────────────────
// dev-login is registered in routes/auth.js (active only when NODE_ENV=development)

app.use(notFound);
app.use(errorHandler);

// ─── Gmail watch auto-renewal (co 6 dni) ──────────────────────────────────────
// Gmail watch wygasa po 7 dniach — odnawiamy co 6 dni aby nie stracić push-notyfikacji.
// Uruchamiamy przy starcie serwera, a potem co 6 * 24h.
// Uwaga: scheduler NIE jest już bramkowany globalnym config.google.pubsubTopic —
// pubsub_topic jest wymagany per tenant (tenant_email_providers.extra_config),
// nie globalnie z .env. Brak globalnego env nie może blokować odnowienia watchy
// tenantom, które mają własny topic ustawiony; renewAllWatches i tak łapie
// błędy per-user (patrz gmailService.js) — brak configu jednego tenanta/usera
// nie przerywa pętli dla pozostałych.
{
  const gmailService = require('./services/gmailService');
  const { pool: gmailWatchPool } = require('./config/database');
  const SIX_DAYS_MS = 6 * 24 * 60 * 60 * 1000;

  const scheduleWatchRenewal = () => {
    gmailService.renewAllWatches(gmailWatchPool).catch(() => {});
    setTimeout(scheduleWatchRenewal, SIX_DAYS_MS);
  };
  // Pierwsze odnowienie po 60s od startu (serwer musi być gotowy)
  setTimeout(scheduleWatchRenewal, 60 * 1000);
  logger.info('[Gmail] Watch renewal scheduled every 6 days');
}

module.exports = app;
