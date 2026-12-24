/**
 * What each Hermes tool does to the data, declared once, by name.
 *
 * Every registered tool must have an entry (and every entry a tool): the
 * registry test fails otherwise, so a new tool cannot ship without someone
 * deciding whether it reads, writes, deletes or commits. The kind becomes the
 * MCP `annotations` clients use to auto-approve reads and confirm deletes.
 * Scoped tokens (security roadmap S4.2) will hang off this table too.
 */

export type ToolKind =
  /** Reads only. */
  | "read"
  /** Adds a record; repeating it adds another (or is refused as a duplicate). */
  | "create"
  /** Overwrites fields of an existing record; repeating the same call changes nothing more. */
  | "update"
  /** Removes a record or link; repeating it changes nothing more. */
  | "delete"
  /** Permanent: posts to the ledger or records money once. Cannot be undone by another tool call. */
  | "commit";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

/** The database is a closed world: no tool reaches anything outside it. */
const ANNOTATIONS: Record<ToolKind, ToolAnnotations> = {
  read: { readOnlyHint: true, openWorldHint: false },
  create: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  update: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  delete: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  commit: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};

const crud = (entity: string): Record<string, ToolKind> => ({
  [`${entity}_list`]: "read",
  [`${entity}_get`]: "read",
  [`${entity}_create`]: "create",
  [`${entity}_update`]: "update",
  [`${entity}_delete`]: "delete",
});

export const TOOL_KINDS: Record<string, ToolKind> = {
  hermes_health: "read",
  hermes_search: "read",
  hermes_project_first: "read",

  project_list: "read",
  project_get: "read",
  project_update: "update",

  ...crud("task"),
  task_bulk_update: "update",
  ...crud("milestone"),
  ...crud("phase"),
  phase_reorder: "update",
  ...crud("resource"),
  ...crud("tag"),
  ...crud("cost_category"),
  ...crud("user"),

  ...crud("custom_field_definition"),
  custom_field_value_set: "update",
  custom_field_value_list: "read",
  custom_field_value_delete: "delete",

  task_assignment_link: "create",
  task_assignment_unlink: "delete",
  resource_milestone_link: "create",
  resource_milestone_unlink: "delete",
  tag_attach: "create",
  tag_detach: "delete",

  ...crud("living_lab"),
  living_lab_cost_list: "read",
  living_lab_cost_create: "create",
  living_lab_cost_update: "update",
  living_lab_cost_delete: "delete",
  living_lab_cost_bulk_delete: "delete",

  ...crud("funding"),
  funding_forecast: "read",
  tranche_list: "read",
  tranche_create: "create",
  tranche_update: "update",
  tranche_delete: "delete",
  tranche_receive: "commit",

  ledger_account_list: "read",
  journal_list: "read",
  journal_get: "read",
  receipts_missing: "read",
  // A draft by default, but `post: true` posts it, so it is declared by what it can do.
  journal_create: "commit",
  journal_post: "commit",

  reconciliation_bank_accounts: "read",
  reconciliation_view: "read",
  // A match can be undone with reconciliation_unreconcile; the ones that post a journal cannot.
  reconciliation_create: "create",
  reconciliation_with_invoices: "commit",
  reconciliation_create_and_reconcile: "commit",
  reconciliation_transfer: "commit",
  reconciliation_with_connected_company: "commit",
  reconciliation_auto: "commit",
  reconciliation_unreconcile: "delete",

  report_trial_balance: "read",
  report_profit_and_loss: "read",
  report_balance_sheet: "read",
  report_account_ledger: "read",
  report_foreign_balances: "read",
  exchange_rate_list: "read",
  connected_company_list: "read",
  report_aged_debtors: "read",
  report_aged_creditors: "read",
  vat_return_preview: "read",
  contact_list: "read",
  contact_get: "read",
  invoice_list: "read",
  invoice_get: "read",
  bill_list: "read",
  bill_get: "read",

  funding_cash_flow: "read",
  funding_variance: "read",
  dashboard_summary: "read",

  audit_list: "read",

  share_register_view: "read",
  share_class_list: "read",
  share_member_list: "read",
  share_event_list: "read",
};

/**
 * Tools that write the general ledger or the bank reconciliation. The
 * accounting roadmap says Hermes may do that only with an explicit grant;
 * until scoped tokens (S4) exist the grant is HERMES_ALLOW_BOOKS_WRITES=true.
 * Without it these tools are not listed and refuse to run. journal_create is
 * not here: it may still save drafts, and refuses `post: true` by itself.
 */
export const BOOKS_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "journal_post",
  "reconciliation_create",
  "reconciliation_with_invoices",
  "reconciliation_create_and_reconcile",
  "reconciliation_transfer",
  "reconciliation_with_connected_company",
  "reconciliation_auto",
  "reconciliation_unreconcile",
]);

export const BOOKS_WRITES_DISABLED_CODE = "books_writes_disabled";
export const BOOKS_WRITES_DISABLED_MESSAGE =
  "Writing to the books through Hermes is switched off on this server (HERMES_ALLOW_BOOKS_WRITES is not \"true\"). " +
  "Draft journals are still allowed; a person can post them in the app.";

/** Read at call time, so a restart with a changed .env takes effect and tests can toggle it. */
export function booksWritesAllowed(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.HERMES_ALLOW_BOOKS_WRITES?.trim().toLowerCase() === "true";
}

/**
 * Tools that create, change or delete people. A token that can make an
 * administrator can do anything, and the token is one shared secret (and the
 * agent holding it reads text written by strangers), so these are off unless
 * HERMES_ALLOW_USER_WRITES=true. Reading users stays available.
 */
export const USER_WRITE_TOOLS: ReadonlySet<string> = new Set(["user_create", "user_update", "user_delete"]);

export const USER_WRITES_DISABLED_CODE = "user_writes_disabled";
export const USER_WRITES_DISABLED_MESSAGE =
  "Managing users through Hermes is switched off on this server (HERMES_ALLOW_USER_WRITES is not \"true\"). " +
  "An administrator can do it in the app under Settings.";

export function userWritesAllowed(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.HERMES_ALLOW_USER_WRITES?.trim().toLowerCase() === "true";
}

/** Why a tool is switched off on this server, or null when it may run. */
export function toolRefusal(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): { error: string; code: string } | null {
  if (BOOKS_WRITE_TOOLS.has(name) && !booksWritesAllowed(env)) {
    return { error: BOOKS_WRITES_DISABLED_MESSAGE, code: BOOKS_WRITES_DISABLED_CODE };
  }
  if (USER_WRITE_TOOLS.has(name) && !userWritesAllowed(env)) {
    return { error: USER_WRITES_DISABLED_MESSAGE, code: USER_WRITES_DISABLED_CODE };
  }
  return null;
}

export function toolKind(name: string): ToolKind | undefined {
  return TOOL_KINDS[name];
}

export function toolAnnotations(name: string): ToolAnnotations | undefined {
  const kind = TOOL_KINDS[name];
  return kind ? ANNOTATIONS[kind] : undefined;
}

/** Whether a tool may be listed and called on this server right now. */
export function toolEnabled(name: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return toolRefusal(name, env) === null;
}

/**
 * A tool refuses by returning an object whose top-level `error` is a string
 * ("not found", "validation failed", an accounting rule…). Those must reach
 * the client as `isError: true`, or an agent that checks the flag takes a
 * refused write for a done one. Successful results never carry a top-level
 * `error` (per-item problems in a batch live under `errors` / `results`).
 */
export function isRefusal(result: unknown): boolean {
  return (
    result !== null &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    typeof (result as Record<string, unknown>).error === "string"
  );
}
