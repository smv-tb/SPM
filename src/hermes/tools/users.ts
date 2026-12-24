import bcrypt from "bcryptjs";
import { changeEndsSessions, newSecurityStamp } from "@/lib/session-validity";
import { passwordIssues } from "@/lib/password-policy";
import { hermesActor } from "@/lib/hermes-principal";
import { recordUserChanged, recordUserCreated, recordUserDeleted } from "@/lib/user-audit";
import { alertInBackground, becameAdmin } from "@/lib/security-alerts";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { UserRoleEnum, userCreateSchema, userUpdateSchema } from "@/schemas/user";
import { BCRYPT_ROUNDS } from "@/lib/constants";
import { tryCatchTool, createToolResponse, defineTool } from "../errors";
import { parsePagination, paginateResponse, diffFields } from "./_shared";

const ROLE_PROP = { type: "string", enum: [...UserRoleEnum.options] } as const;

/** What alerts call the caller: the token's name, as the audit log does. */
const agentLabel = () => `the Hermes agent (${hermesActor().label ?? "unnamed token"})`;

/**
 * The Hermes counterpart of step-up (plan H3.2): on the web, user changes need
 * a fresh second factor; through Hermes, every one tells the administrators at
 * once, after it has committed.
 */
function alertUserWrite(summary: string, target: string, details: Record<string, string>) {
  alertInBackground({ event: "hermes.user_changed", summary, actor: agentLabel(), target, details });
}

/** Locks the active administrators' rows for the rest of the transaction and counts them. */
async function lockActiveAdmins(tx: Prisma.TransactionClient): Promise<number> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "users" WHERE "role" = 'ADMIN' AND "isActive" = true FOR UPDATE`;
  return rows.length;
}

const userSelect = { id: true, email: true, name: true, role: true, avatarUrl: true, isActive: true, createdAt: true, updatedAt: true } as const;

export function registerUserTools(
  handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
) {
  handlers.set("user_list", defineTool(
    "List users with cursor-based pagination, role filter, and search",
    {
      type: "object",
      properties: {
        cursor: { type: "string" }, limit: { type: "number" },
        role: ROLE_PROP, search: { type: "string" },
      },
    },
    async (args) => {
      return tryCatchTool(async () => {
        const { take, cursor, skip } = parsePagination(args);
        const where: Record<string, unknown> = {};
        if (args.role) {
          const role = UserRoleEnum.safeParse(args.role);
          if (!role.success) return createToolResponse({ error: `role must be one of ${UserRoleEnum.options.join(", ")}` });
          where.role = role.data;
        }
        if (args.search) {
          const q = String(args.search);
          where.OR = [
            { name: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
          ];
        }
        const users = await prisma.user.findMany({ where, select: userSelect, orderBy: { name: "asc" }, take, cursor, skip });
        return createToolResponse(paginateResponse(users, take - 1));
      });
    }
  ));

  handlers.set("user_get", defineTool(
    "Get a single user by ID",
    { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async ({ id }) => {
      return tryCatchTool(async () => {
        const user = await prisma.user.findUnique({ where: { id: String(id) }, select: userSelect });
        if (!user) return createToolResponse({ error: "User not found" });
        return createToolResponse(user);
      });
    }
  ));

  handlers.set("user_create", defineTool(
    "Create a new user. The password must meet the app's password policy, and the person must change it at first sign-in. Every user change made through Hermes alerts the administrators.",
    {
      type: "object",
      properties: {
        name: { type: "string" }, email: { type: "string" },
        password: { type: "string" }, role: ROLE_PROP,
      },
      required: ["name", "email", "password"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const validation = userCreateSchema.safeParse(args);
        if (!validation.success) return createToolResponse({ error: "Validation failed", details: validation.error.flatten() });
        const { name, email, password, role } = validation.data;
        const hashed = await bcrypt.hash(password, BCRYPT_ROUNDS);
        const user = await prisma.$transaction(async (tx) => {
          const created = await tx.user.create({
            data: { name, email, password: hashed, mustChangePassword: true, role },
            select: { id: true, email: true, name: true, role: true, isActive: true, mustChangePassword: true, createdAt: true },
          });
          await recordUserCreated(tx, { actor: hermesActor() }, created.id, created);
          return created;
        });
        alertUserWrite(`${user.email} was created as ${user.role} by ${agentLabel()}`, user.email, { action: "create", role: user.role });
        if (becameAdmin(null, user.role)) {
          alertInBackground({
            event: "user.admin_granted",
            summary: `${user.email} was created as an administrator by ${agentLabel()}`,
            actor: agentLabel(),
            target: user.email,
          });
        }
        return createToolResponse(user);
      });
    }
  ));

  handlers.set("user_update", defineTool(
    "Update a user. Refuses to demote, deactivate or lock out the last active administrator. A new password must meet the password policy and must be changed at next sign-in. Every user change made through Hermes alerts the administrators.",
    {
      type: "object",
      properties: {
        id: { type: "string" }, name: { type: "string" }, email: { type: "string" },
        role: ROLE_PROP, isActive: { type: "boolean" }, password: { type: "string" },
      },
      required: ["id"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const id = String(args.id);
        const validation = userUpdateSchema.safeParse(args);
        if (!validation.success) return createToolResponse({ error: "Validation failed", details: validation.error.flatten() });
        const { name, email, role, isActive, password } = validation.data;

        // The password check and hash are slow, so they happen before the
        // transaction; the rules that depend on other rows are decided inside it.
        let hashed: string | null = null;
        if (password) {
          const current = await prisma.user.findUnique({ where: { id }, select: { email: true, name: true } });
          if (!current) return createToolResponse({ error: "User not found" });
          const issues = passwordIssues(password, { email: email ?? current.email, name: name ?? current.name });
          if (issues.length > 0) return createToolResponse({ error: issues[0], details: { password: issues } });
          hashed = await bcrypt.hash(password, BCRYPT_ROUNDS);
        }

        const outcome = await prisma.$transaction(async (tx) => {
          // Lock the active administrators first, so two demotions running at
          // once cannot both see "there is another admin" and leave none.
          const activeAdmins = await lockActiveAdmins(tx);
          const existing = await tx.user.findUnique({ where: { id } });
          if (!existing) return { error: "User not found" } as const;
          const lastAdmin = existing.role === "ADMIN" && existing.isActive && activeAdmins <= 1;
          if (lastAdmin && role && role !== "ADMIN") return { error: "Cannot demote the last active admin" } as const;
          if (lastAdmin && isActive === false) return { error: "Cannot deactivate the last active admin" } as const;

          const data: Record<string, unknown> = {};
          if (name !== undefined) data.name = name;
          if (email !== undefined) data.email = email;
          if (role !== undefined) data.role = role;
          if (isActive !== undefined) data.isActive = isActive;
          if (hashed) {
            data.password = hashed;
            data.mustChangePassword = true; // the agent chose it, not the user
          }
          if (changeEndsSessions(existing, { role, isActive, password })) data.securityStamp = newSecurityStamp();
          const updated = await tx.user.update({ where: { id }, data, select: { ...userSelect, mustChangePassword: true } });
          await recordUserChanged(tx, { actor: hermesActor() }, id, existing, updated, { passwordReset: Boolean(hashed) });
          return { existing, updated } as const;
        });
        if ("error" in outcome) return createToolResponse(outcome);

        const { existing, updated } = outcome;
        const changes = diffFields(existing, updated);
        if (hashed) changes.password = { from: "[redacted]", to: "[changed]" };
        if (Object.keys(changes).length > 0) {
          alertUserWrite(`${updated.email} was changed by ${agentLabel()} (${Object.keys(changes).sort().join(", ")})`, updated.email, {
            action: "update",
            fields: Object.keys(changes).sort().join(","),
          });
        }
        if (becameAdmin(existing.role, updated.role)) {
          alertInBackground({
            event: "user.admin_granted",
            summary: `${updated.email} was made an administrator by ${agentLabel()}`,
            actor: agentLabel(),
            target: updated.email,
          });
        }
        return createToolResponse({ ...updated, changes });
      });
    }
  ));

  handlers.set("user_delete", defineTool(
    "Delete a user. Refuses to delete the last active administrator. Every user change made through Hermes alerts the administrators.",
    { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async ({ id }) => {
      return tryCatchTool(async () => {
        const uid = String(id);
        const outcome = await prisma.$transaction(async (tx) => {
          const activeAdmins = await lockActiveAdmins(tx);
          const user = await tx.user.findUnique({
            where: { id: uid },
            select: { email: true, name: true, role: true, isActive: true, mustChangePassword: true },
          });
          if (!user) return { error: "User not found" } as const;
          if (user.role === "ADMIN" && user.isActive && activeAdmins <= 1) return { error: "Cannot delete the last active admin" } as const;
          await tx.user.delete({ where: { id: uid } });
          await recordUserDeleted(tx, { actor: hermesActor() }, uid, user);
          return { user } as const;
        });
        if ("error" in outcome) return createToolResponse(outcome);
        alertUserWrite(`${outcome.user.email} (${outcome.user.role}) was deleted by ${agentLabel()}`, outcome.user.email, {
          action: "delete",
          role: outcome.user.role,
        });
        return createToolResponse({ ok: true });
      });
    }
  ));
}
