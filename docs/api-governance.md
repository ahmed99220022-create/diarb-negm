# API governance — rules for changing the HTTP surface

Status: adopted locally 2026-12-12 (`ultimate-modular-api`), not yet deployed.
Companion: `docs/api-route-inventory.md` (generated), `backend/API.md` (contract prose).

## The surface today (measured, not estimated)

- **490 routes** (192 POST, 190 GET, 57 PATCH, 50 DELETE, 1 PUT; incl. 1 `@Sse`
  counted as GET) across 62 controllers. The often-quoted "492" counts 3 route
  decorators that exist only inside comments.
- No global prefix, no URI versioning, no OpenAPI document served. Paths are
  unversioned legacy: `/orders`, `/vendors/:id`, …
- Auth: 438 JWT-required, 38 public, 14 optional-JWT. 329 routes carry
  `@RequirePermissions` metadata; the rest rely on JWT + service-layer scope
  checks (ownership/vendor match), which no static tool can see.
- Validation: global `ValidationPipe({whitelist, transform})` with Arabic
  messages; 136 write routes take a typed DTO, 53 take an inline object type
  (no class-validator coverage — service checks only), the rest take no body.
- Errors: one envelope via `LoggingExceptionFilter` —
  `{statusCode, message (Arabic), error?}` plus, additively, `requestId`
  echoing the `X-Request-Id` header.

## Tooling (implemented)

```bash
cd backend
npm run api:inventory   # markdown summary (docs/api-route-inventory.md)
npm run api:check       # fail on duplicate method+path / unknown handler
npm run api:openapi     # OpenAPI 3.1 skeleton JSON (all 490 ops, auth,
                        # x-permissions, x-dto; schemas are placeholders)
node tools/route-inventory.mjs --format json   # full machine-readable list
```

`backend/src/api-governance.spec.ts` pins the total, the auth split and the
exact public/optional allowlist. Any intentional surface change updates the
pins in the same commit; the inventory diff is the review artifact.

## Backward-compatibility rules (proposed policy, zero code change)

1. **Never mutate an existing path/method/response field.** Additive only:
   new optional fields, new routes, new optional query params.
2. **Breaking change = new versioned alias.** Introduce `/v2/<resource>` for
   the changed resource only (Nest `version: '2'` on that controller, or a
   second controller delegating to the same service). The unversioned path
   keeps working; do NOT add a global `/v1` prefix retroactively — every
   deployed client (the 3.8 MB single-file frontend, PWA caches) hardcodes
   unversioned paths.
3. **Deprecation:** mark the old route in the inventory review, add
   `Deprecation: true` + `Sunset: <date>` response headers and a
   `Link: </v2/…>; rel="successor-version"` header, log usage counts for at
   least one full release cycle, remove only when usage is zero. No route
   is deprecated today; the first candidate class is inline-body write
   routes superseded by DTO versions.
4. **New public/optional route** requires updating the allowlist pin in
   `api-governance.spec.ts` in the same commit — that diff is the security
   review trigger.
5. **New write route** takes a class-validator DTO (not an inline type) so
   the global pipe covers it; converting the 53 inline-body routes is
   incremental, one controller at a time, behaviour-preserving.
6. **Errors** keep the envelope; new machine-readable codes go in `error`
   as `UPPER_SNAKE` (the filter passes code-like values through untranslated).

## Modularization order (proposed; each step inventory-diff-verified)

The giant files are single-file modules containing DTOs + one service +
many controllers: commerce 14,645 lines / 115 routes, people 8,616 / 97,
catalog 4,254 / 29, finance 4,266 / 36, ops 3,661 / 67, admin 3,339 / 40,
entities 3,611 (81 entities). Split **within** each folder first — no route,
import-path-outside-the-folder, or DI-token changes:

1. Extract DTOs to `<domain>.dto.ts` (pure move, re-export from the module
   file so existing imports keep working).
2. Extract controllers to `<domain>.controllers.ts` (pure move; service
   stays put). Inventory JSON before/after must be identical except
   `file`/`line`.
3. Split the service by sub-domain only where a seam already exists
   (commerce: orders / bookings+viewing / deliveries / payments+receipts /
   refunds+wallet; people: addresses / couriers+companies /
   subscriptions / team / notifications), keeping the original service as
   a facade delegating to the parts until callers migrate.
4. Split `entities.ts` by domain with a barrel re-export (`ALL_ENTITIES`
   unchanged). New tables still enable RLS in their own migration.
5. Frontend (`frontend/index.html`, ~3.8 MB / ~47k lines) is out of scope
   for API governance; any split there must keep the single-file deploy
   artifact (build-time concatenation) until hosting changes are approved.

Each step is its own commit, gated on: `npm run api:check`, the governance
spec, and the domain's existing jest suites. No step changes a path, a
guard, a permission code, or a response shape.
