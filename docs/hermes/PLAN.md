# Hermes MCP: review and improvement plan

Reviewed 2026-12-10 against `main` at v0.3.1 (136efcb). This file is the plan of record for Hermes work. Tick the boxes as items land, the same way `docs/accounting/ROADMAP.md` and `docs/security/ROADMAP.md` are kept. Token work is **S4** in the security roadmap; this plan refers to it rather than repeating it.

---

## What exists

**Transport** (`src/app/api/hermes/route.ts`): MCP Streamable HTTP, with sessions held in memory per `Mcp-Session-Id` and swept after 30 minutes idle. There is also a stdio entry (`yarn hermes`). A per-IP rate limit (300/min) sits in `src/proxy.ts`, and nginx can add an IP allowlist.

**Auth** (`src/hermes/auth.ts`): one shared `HERMES_API_TOKEN`, compared in constant time. It has no scope, no expiry and no per-client identity.

**Server** (`src/hermes/server.ts`): the low-level SDK `Server` with only the `tools` capability. Every result is `JSON.stringify` in a single text block, and instructions are sent at initialize.

**90 tools in 16 files:**

| Area | Tools |
|---|---|
| General | `hermes_health`, `hermes_search`, `hermes_project_first` (legacy) |
| Projects | `project_list`, `project_get`, `project_update` |
| Structure | phases (6, incl. `phase_reorder`), milestones (5), tasks (6, incl. `task_bulk_update`), resources (5), tags (5), cost categories (5), custom fields (8), links (6: assignments, resource↔milestone, tags) |
| Living Labs | labs (5), costs (5, incl. `living_lab_cost_bulk_delete`) |
| Funding | records (5), `funding_forecast`, tranches (5, incl. `tranche_receive`) |
| Users | `user_list/get/create/update/delete` |
| Books | `ledger_account_list`, `journal_create/post/get/list`, `reconciliation_*` (7) |

**Tests:** `auth.test.ts`, `__tests__/shared.test.ts`, `task-bulk-update.test.ts`, `journals.test.ts`, plus `prisma/checks/hermes-journals.ts`, `funding-audit.ts` and `tranche-receive.ts`.

### What is good
- Writes go through the same Zod schemas and services as the web: `partialUpdate()`, `posting.ts`, `reconciliation.ts`. The rules can't drift.
- True PATCH semantics with a `changes` diff, sparse fieldsets and `summary` rows, atomic bulk tools with `dryRun`, and helpful near-misses from `hermes_search`.
- Audit rows with `HERMES_ACTOR` on funding, tranches, users, journals, reconciliation and historical spend. A security alert fires when Hermes grants admin.

---

## Findings

Ordered by consequence.

1. **The token is still god-mode.** Security finding #2 is open: S4 is unstarted. One leaked string can create an admin (`user_create` with `role: ADMIN`), reset any password, post journals and reconcile the bank. On the web, all of these need MFA step-up. Hermes is the one path around S1.9.
2. **Books writes break the accounting roadmap's own rule.** It says Hermes accounting tools are read-only by default, with posting behind an explicit scope (`docs/accounting/ROADMAP.md`, principles). Today `journal_create { post: true }`, `journal_post`, `reconciliation_create`, `_with_invoices`, `_create_and_reconcile`, `_unreconcile` and `_auto` all write the ledger with the shared token.
3. **Failures look like successes.** 91 code paths return `{ error: … }` as a normal result (`isError: false`): "not found", "validation failed", "archived project". Only thrown errors reach the client as errors. An agent that checks `isError`, as most clients do, treats a refused write as done.
4. **No tool annotations or output schemas.** Clients can't tell a read from a destructive delete (`readOnlyHint`, `destructiveHint`, `idempotentHint`), so they can't auto-approve reads or confirm deletes. Input schemas are hand-written JSON next to the Zod schema that really validates, so they can drift. For example, `role` is a free `string` in `user_*` while Zod has an enum.
5. **Coverage gaps against the app.** Hermes cannot see most of the books:
   - No reports: trial balance, P&L, balance sheet, aged debtors/creditors, account ledger, VAT return preview.
   - No sales or purchase documents: contacts, products, invoices, credit notes, payments, bills, supplier payments.
   - No funding analytics: `cash-flow`, `variance`, `analytics`, dashboard.
   - No project lifecycle: create, archive, restore.
   - No audit log reads.
   - ~~`receipts_missing` is listed as done in roadmap 5.4 but doesn't exist.~~ It was on the unmerged receipts branch; it landed with v0.3.2 (PR #22).
6. **Project scoping is loose.** List tools with no `projectId` return every project's rows mixed together, and `hermes_search` has no `projectId` and doesn't say which project a hit belongs to. An agent asked about "the project" can quietly answer for all of them.
7. **Sessions:** S4.4 is open. Sessions aren't bound to the token that opened them, the count isn't capped, they're lost on restart, and each session builds a new `Server`.
8. **Smaller issues:**
   - The server version is hard-coded `"1.0.0"` (use `APP_VERSION`).
   - `hermes_project_first` duplicates `project_get`.
   - The last-admin checks in `user_update` / `user_delete` read outside the transaction (a race between two demotions).
   - There's no per-call log (tool name, duration, outcome), so incident review can't tell what the agent did, except through audit rows on audited models.
   - Writes to tasks, milestones, phases, labs and tags aren't audited (the web doesn't audit them either; acceptable while the books aren't involved, but note it).

---

## Plan

Each item is one commit with its own check, like the security roadmap.

### H1: Correctness of the protocol (small, do first)
*Done 2026-12-10 (branch `feat/hermes-h1`).* As built: refusals are detected centrally (`isRefusal`: any result with a top-level string `error`) rather than by rewriting the 91 call sites, so a new tool gets it for free. Kinds live in one table (`TOOL_KINDS` in `src/hermes/tool-policy.ts`) rather than as a `defineTool` argument; S4.2 scopes can hang off the same table. JSON-RPC errors thrown by `tryCatchTool` (`-32602`) are unchanged.
- [x] **H1.1** Make error results real errors. Replace `createToolResponse({ error })` with a `toolError(message, { code, details })` helper that the server returns as `isError: true` with a JSON body. Keep the body shape `{ error, code?, details? }` so existing prompts still parse. Check: a unit test over every handler for a missing-id call expects `isError`.
- [x] **H1.2** Tool annotations. `defineTool` takes `{ readOnly, destructive, idempotent }` and the list response sends `annotations`. Check: a registry test that every `*_list|get|view|forecast|search|health` is read-only and every `*_delete` / `*_unreconcile` / `living_lab_cost_bulk_delete` is destructive.
- [x] **H1.3** Server version from `APP_VERSION`. `hermes_health` reports it, along with each tool's scope once H3 lands.
- [x] **H1.4** Registry tripwire, like `api-route-guards.test.ts`. Every tool has a description, an object input schema and annotations. Every write tool on a money model (funding, tranches, journals, reconciliation, users, historical spend) calls `recordAudit` or one of the `record*` helpers in its file.

### H2: Schemas from Zod
- [ ] **H2.1** Generate `inputSchema` from the Zod schema the handler already validates with (`z.toJSONSchema`, Zod 4), so `role`, status and priority enums and the required fields come out exact. Hand-written fragments (`DATE_PROP`…) stay only where no shared schema exists. Check: a snapshot test of `tools/list`.
- [ ] **H2.2** `outputSchema` + `structuredContent` for the read tools agents call most (`task_list`, `funding_forecast`, `journal_get`, reports from H4). The text block stays for older clients.

### H3: Scoped tokens (= security roadmap S4)
Do S4.1–S4.6 as written there. On top of that:

*Done 2026-12-15 (branch `feat/hermes-scoped-tokens`).* As built: `ApiToken` (migration `_add_api_tokens`, token `svp_<8 hex>_<64 hex>`, SHA-256 stored, scopes and address list fixed at issue, revocation final by trigger); `src/hermes/scopes.ts` maps every tool to one of `read`, `projects:write`, `funding:write`, `funding:delete`, `books:draft`, `books:post`, `users:manage` (`journal_create` also needs `books:post` to post); the server lists only tools the token's scopes allow and refuses the rest (`scope_missing`). The env switches `HERMES_ALLOW_BOOKS_WRITES` and `HERMES_ALLOW_USER_WRITES` stay as server-wide off switches on top of the scopes. The audit actor is `hermes:<token name>` (`hermesActor()`, which reads the calling token from async storage; `HERMES_ACTOR` is gone). Sessions are bound to their token, at most 10 per token (the longest idle is closed). Screen: `/settings/admin/api-tokens`; routes `/api/api-tokens` (create needs step-up). The legacy `HERMES_API_TOKEN` still works with `read`, `projects:write`, `funding:write` only. *Not done:* the alert on every user write (H3.2), per-token project lists, dropping a revoked token's open sessions at once (they stop working the moment it is revoked, and are swept when idle).
- [x] **H3.1** *(scopes done 2026-12-15 as above, without a separate `books:read`; interim gate done 2026-12-10: `HERMES_ALLOW_BOOKS_WRITES`, `BOOKS_WRITE_TOOLS` in `src/hermes/tool-policy.ts`; the scopes themselves wait for S4)* Books scopes: `books:read` (reports, journals, reconciliation view), `books:draft` (draft journals and later draft invoices/bills), and `books:post` (post, reconcile, unreconcile, auto-reconcile). `books:post` is never granted by default, which meets the accounting roadmap's rule. Until then, gate `post: true`, `journal_post` and the `reconciliation_*` writes behind `HERMES_ALLOW_BOOKS_WRITES=true` (default off), and say so in the instructions.
- [x] **H3.2** *(done 2026-12-24: every Hermes user create/change/delete fires `hermes.user_changed`, named by the token, after commit; a change that changed nothing does not)* `users:manage` tools (create, re-role, reset, deactivate, delete) refuse unless the token has the scope, **and** fire `alertInBackground` for every one, not only admin grants. This is the Hermes counterpart of step-up.
- [x] **H3.3** *(done 2026-12-24; also counts only active admins on delete, which let the last active admin be deleted while an inactive one existed)* Last-admin checks move inside the transaction, with the user rows locked (`SELECT … FOR UPDATE`).

### H4: Read coverage of the books (`books:read`)
These are thin wrappers over the existing query modules. No new rules.
- [x] **H4.1** `report_trial_balance`, `report_profit_and_loss`, `report_balance_sheet` (`ReportRow[]`, the same rows as the screen/CSV/PDF), `report_account_ledger`.
- [x] **H4.2** `report_aged_debtors`, `report_aged_creditors` (as-at date).
- [x] **H4.3** `receipts_missing` (from `receipts-query.ts`). Landed with v0.3.2.
- [x] **H4.4** `vat_return_preview` (read only; filing stays human).
- [x] **H4.5** `invoice_list/get`, `bill_list/get`, `contact_list/get` with `amountDue` from the serializers. No bank numbers beyond `maskNumber`. *(Contacts leave out `notes`; bill attachments are names only.)*
- [x] **H4.6** `funding_cash_flow`, `funding_variance` (`?by=`), `dashboard_summary`, all through `src/lib/funding.ts` / `variance.ts`. *(The route logic moved to `src/lib/cash-flow.ts` and `src/lib/variance-query.ts`, which both the web routes and Hermes call. Each needs a `projectId` when more than one project is active, rather than adding projects together.)*
- [x] **H4.7** *(done 2026-12-24)* Share register, read only: `share_register_view` (register of members and statement of capital as at a date, via `loadShareRegister`), `share_class_list`, `share_member_list`, `share_event_list` (paged, by class, member or kind). Member addresses are left out under `read`. No allot, transfer, cancel or subdivide tools: an allotment posts to the ledger and events cannot be undone, so those stay in the app until they have their own scope.

### H5: Drafting, with posting left to people (`books:draft`)
Roadmap 10.1: Hermes prepares, a person approves on the web (with separation of duties and step-up where those apply).
- [ ] **H5.1** `invoice_create_draft` / `invoice_update_draft`, `bill_create_draft` (no attachments over MCP at first), `contact_create`.
- [ ] **H5.2** No approve, void, allocate or reverse tools. Write the reason in the instructions so an agent doesn't go looking for them.

### H6: Project scope and lifecycle
- [ ] **H6.1** *(partly done 2026-12-24: `hermes_search` takes `projectId` and returns it on every project-owned hit; list rows and the `scope` marker are still open)* Every row from a project-owned list carries `projectId`. When more than one active project exists and no `projectId` is given, results also carry a `scope: "all-projects"` marker. `hermes_search` takes `projectId` and returns it on each hit.
- [ ] **H6.2** `project_create` (optionally from a template), `project_archive`, `project_restore` through `src/lib/projects.ts` (audited). Delete stays web-only (Admin + step-up).
- [x] **H6.3** *(description marked deprecated 2026-12-24; removal still due a release later)* Mark `hermes_project_first` deprecated in its description; remove it one release later.

### H7: Operations
- [x] **H7.1** *(done 2026-12-24 in `server.ts`: `logInfo("hermes", …)` with tool, token name, ms and outcome code. Unexpected errors are logged with an `errorId` that the client gets instead of the raw message, and `tryCatchTool` now logs the errors it turns into "internal error")* Per-call structured log: tool, token name (after S4), duration, ok/error code, never arguments. Use `logInfo` so S3.5 redaction applies.
- [ ] **H7.2** S4.4 session binding and cap; log the number of live sessions at sweep time.
- [x] **H7.3** *(done 2026-12-24 with a new sensitive scope `audit:read`; plain `read` does not see it)* `audit_list` (read, `books:read` or an `audit:read` scope): filter by entity, actor and date, so an agent can explain who changed what.

### H8: Transport hardening (2026-12-24)
- [x] **H8.1** `/api/hermes` reads at most 1 MiB of request body (declared or streamed), after authentication; more is a 413.
- [x] **H8.2** Tool arguments that are not an object are refused with -32602 before any handler runs.
- [x] **H8.3** List pagination falls back to the default for a non-number or negative `limit` (it reached Prisma as NaN or a backwards `take`); `user_list` refuses an unknown `role`, and the user tools' schemas list the role enum.

Checked by `prisma/checks/hermes-reads.ts` (in `yarn test:db`), `src/hermes/__tests__/user-writes.test.ts` and `route-body-limit.test.ts`.

### Later / maybe
- MCP **resources** for slow-changing context (chart of accounts, a project's phase/milestone tree) and **prompts** for routines such as month-end checks. Worth it once a client uses them.
- Stateless transport mode, if the app ever runs more than one instance.

---

## Order and size

H1 (a day) → H3.1 interim gate + H3.2 (half a day) → S4 / H3 (the big one) → H4 → H6 → H2 → H5 → H7.

H1 and the interim gate come first because they are cheap and close real risks: silent failures, and ledger writes on a shared token. H4 is the most useful new capability and can run in parallel with S4, because read tools need only the `books:read` scope.

## Verification per item
- Unit tests next to the tool (`src/hermes/__tests__/`), plus the registry tripwire (H1.4).
- Tools that write money get a `prisma/checks/hermes-*.ts` run in `yarn test:db`, calling the real handlers and checking the audit actor, like `hermes-journals.ts`.
- `AGENTS.md` (Hermes section) and `HERMES_INSTRUCTIONS` updated in the same commit, so a client and a developer see the same conventions.
