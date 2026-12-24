import { BOOKS_WRITE_TOOLS, TOOL_KINDS, USER_WRITE_TOOLS } from "./tool-policy";

/**
 * What a Hermes token may do (security roadmap S4.2). A token carries a list of
 * these, fixed when it is issued. `read` is the only one that is safe to hand out
 * freely: every other scope lets whoever holds the token change data.
 */
export const HERMES_SCOPES = [
  "read",
  "projects:write",
  "funding:write",
  "funding:delete",
  "books:draft",
  "books:post",
  "users:manage",
  "audit:read",
] as const;
export type HermesScope = (typeof HERMES_SCOPES)[number];

export const SCOPE_INFO: Record<HermesScope, { label: string; description: string; sensitive: boolean }> = {
  read: { label: "Read", description: "Look at projects, tasks, funding, users and the books. Changes nothing.", sensitive: false },
  "projects:write": {
    label: "Edit project data",
    description: "Create, change and delete tasks, milestones, phases, resources, tags, custom fields and living labs.",
    sensitive: false,
  },
  "funding:write": { label: "Edit funding", description: "Create and change funding records and tranches, and mark tranches received.", sensitive: true },
  "funding:delete": { label: "Delete funding", description: "Delete funding records and tranches.", sensitive: true },
  "books:draft": { label: "Draft journals", description: "Save draft journals. They are not posted until a person does it.", sensitive: false },
  "books:post": {
    label: "Post to the books",
    description: "Post journals and reconcile the bank. Permanent. Also needs HERMES_ALLOW_BOOKS_WRITES=true on the server.",
    sensitive: true,
  },
  "users:manage": {
    label: "Manage users",
    description: "Create, change and delete people, administrators included. Also needs HERMES_ALLOW_USER_WRITES=true on the server.",
    sensitive: true,
  },
  "audit:read": {
    label: "Read the audit log",
    description: "See who changed what, including people's names and the addresses they worked from.",
    sensitive: true,
  },
};

/** What a new token gets unless the administrator ticks more. */
export const DEFAULT_SCOPES: readonly HermesScope[] = ["read"];

/**
 * The old shared HERMES_API_TOKEN keeps working for one release as this (S4.6):
 * what it could do before, minus the three things that were never meant to hang
 * on one shared secret. Create scoped tokens, then unset HERMES_API_TOKEN.
 */
export const LEGACY_SCOPES: readonly HermesScope[] = ["read", "projects:write", "funding:write"];

export const isScope = (value: unknown): value is HermesScope =>
  typeof value === "string" && (HERMES_SCOPES as readonly string[]).includes(value);

/** Reads that name people or how they worked, so they are not part of plain `read`. */
const AUDIT_READ_TOOLS: ReadonlySet<string> = new Set(["audit_list"]);

/** The scope a tool needs. `journal_create` also needs `books:post` when it is asked to post (checked in the tool). */
export function scopeForTool(name: string): HermesScope {
  const kind = TOOL_KINDS[name];
  if (!kind) throw new Error(`Tool ${name} has no kind, so no scope`);
  if (AUDIT_READ_TOOLS.has(name)) return "audit:read";
  if (kind === "read") return "read";
  if (USER_WRITE_TOOLS.has(name)) return "users:manage";
  if (BOOKS_WRITE_TOOLS.has(name)) return "books:post";
  if (name === "journal_create") return "books:draft";
  if (/^(funding|tranche)_/.test(name)) return kind === "delete" ? "funding:delete" : "funding:write";
  return "projects:write";
}

export const SCOPE_MISSING_CODE = "scope_missing";

/** Why this token may not use the tool, or null when it may. */
export function scopeRefusal(name: string, scopes: ReadonlySet<string>): { error: string; code: string; requiredScope: HermesScope } | null {
  const required = scopeForTool(name);
  if (scopes.has(required)) return null;
  return { error: `This token does not have the "${required}" scope, which ${name} needs.`, code: SCOPE_MISSING_CODE, requiredScope: required };
}
