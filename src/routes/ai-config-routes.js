"use strict";

const { param, body } = require("express-validator");
const { validate } = require("../middleware/errorHandler");
const aiConfigService = require("../services/ai/aiConfigService");

// Dostawca AI, klucz API i model — OSOBNO DLA KAŻDEJ FUNKCJI (migracja 0327).
// Te same trasy są montowane w dwóch miejscach i różnią się tylko tym, skąd
// pochodzi tenant:
//   /api/admin/settings/ai      — admin tenanta, tenant z JWT (bez :tenantId w
//                                 URL, więc nie ma jak zaadresować cudzego)
//   /api/admin/tenants/:id/ai   — super admin, dowolny tenant
//
// GET    <base>                 — konfiguracja wszystkich funkcji + rejestr dostawców
// PUT    <base>/:purpose        — zapis jednej funkcji (weryfikacja przed zapisem)
// DELETE <base>/:purpose        — wyłączenie jednej funkcji
// POST   <base>/:purpose/recheck
// POST   <base>/models          — modele dostępne na koncie u danego dostawcy
//
// Klucz API nigdy nie wraca z GET — tylko api_key_hint (4 ostatnie znaki).
// Reguły (weryfikacja przed zapisem, dziedziczenie klucza między funkcjami tego
// samego dostawcy, brak fallbacku na klucz systemowy): aiConfigService.js.
function registerAiConfigRoutes(router, basePath, { guards, tenantIdOf }) {
  const purposeParam = param("purpose").isString().trim().notEmpty();

  // Błędy serwisu niosą status HTTP; reszta idzie do wspólnej obsługi błędów.
  const handle = action => async (req, res, next) => {
    try {
      res.json(await action(req, tenantIdOf(req)));
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  };

  router.get(basePath, guards, handle((req, tenantId) => aiConfigService.getConfig(tenantId)));

  // POST, nie GET, bo w ciele może jechać świeżo wklejony klucz (jeszcze nie
  // zapisany) — nie wolno mu wylądować w URL-u, logach dostępu ani historii
  // przeglądarki. Zarejestrowane PRZED /:purpose, żeby "models" nie zostało
  // wzięte za nazwę funkcji.
  router.post(`${basePath}/models`, guards,
    [
      body("provider").optional({ nullable: true }).isString().trim(),
      body("api_key").optional({ nullable: true }).isString(),
      body("base_url").optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    ], validate,
    handle((req, tenantId) => aiConfigService.listModels(tenantId, {
      provider: req.body.provider,
      apiKey: req.body.api_key,
      baseUrl: req.body.base_url,
    })),
  );

  router.put(`${basePath}/:purpose`, guards,
    [
      purposeParam,
      // Dostawca jest OPCJONALNY — backend rozpoznaje go z klucza i potwierdza
      // odpytaniem. Podaje się go tylko wtedy, gdy rozpoznanie nie wystarcza.
      body("provider").optional({ nullable: true }).isString().trim(),
      // Klucz opcjonalny: admin zmieniający sam model nie musi (i nie może) wklejać
      // go ponownie, a przy nowej funkcji tego samego dostawcy klucz jest dziedziczony.
      body("api_key").optional({ nullable: true }).isString(),
      // Pusty model = domyślny dla tego dostawcy i tej funkcji.
      body("model").optional({ nullable: true }).isString().trim().isLength({ max: 128 }),
      body("base_url").optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    ], validate,
    handle(async (req, tenantId) => {
      const config = await aiConfigService.saveConfig(tenantId, req.params.purpose, {
        provider: req.body.provider,
        apiKey: req.body.api_key,
        model: req.body.model,
        baseUrl: req.body.base_url,
      }, { actorUserId: req.user?.id ?? null });

      if (req.auditLog) {
        // Logujemy funkcję, dostawcę i model, NIGDY klucza ani jego fragmentu.
        await req.auditLog("settings_updated", null, null, {
          ai_purpose: config.purpose,
          ai_provider: config.provider,
          ai_model: config.model,
        });
      }
      return { config };
    }),
  );

  router.post(`${basePath}/:purpose/recheck`, guards, [purposeParam], validate,
    handle((req, tenantId) => aiConfigService.recheckConfig(tenantId, req.params.purpose)),
  );

  router.delete(`${basePath}/:purpose`, guards, [purposeParam], validate,
    handle(async (req, tenantId) => {
      const result = await aiConfigService.deleteConfig(tenantId, req.params.purpose);
      if (req.auditLog) {
        await req.auditLog("settings_updated", null, null, { ai_config_deleted: req.params.purpose });
      }
      return result;
    }),
  );
}

module.exports = { registerAiConfigRoutes };
