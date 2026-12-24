import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { toLedgerDate } from "@/lib/accounting/dates";
import { tryCatchTool, defineTool } from "../errors";

/**
 * The audit log, read only, so an agent can explain who changed what. It
 * names people and their addresses, so it needs its own scope (`audit:read`)
 * rather than coming with `read`. The log is append-only and hash-chained;
 * nothing here can change it.
 */

const MAX_ROWS = 200;
const CALENDAR_DATE = /^(\d{4}-\d{2}-\d{2})/;

function dayStart(value: unknown): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  return toLedgerDate(CALENDAR_DATE.exec(text)?.[1] ?? text);
}

export function registerAuditTools(
  handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
) {
  handlers.set("audit_list", defineTool(
    `Read the audit log, newest first: who did what, to which record, and the before/after values. Filter by entityType and entityId (e.g. FundingRecord and its id), action (exact, e.g. "funding.update", or a prefix ending in "." such as "user."), actorType (USER, HERMES, SYSTEM), actorLabel (exact, e.g. "hermes:<token name>"), and from/to (UTC calendar days, inclusive). Up to ${MAX_ROWS} rows per call; page with \`before\` set to the last row's chainSeq. Needs the audit:read scope.`,
    {
      type: "object",
      properties: {
        entityType: { type: "string" },
        entityId: { type: "string" },
        action: { type: "string" },
        actorType: { type: "string", enum: ["USER", "HERMES", "SYSTEM"] },
        actorLabel: { type: "string" },
        from: { type: "string", description: "YYYY-MM-DD" },
        to: { type: "string", description: "YYYY-MM-DD" },
        before: { type: "string", description: "Only rows older than this chainSeq (for paging)" },
        limit: { type: "number", description: `Default 50, max ${MAX_ROWS}` },
      },
    },
    async (args) =>
      tryCatchTool(async () => {
        const limit = Math.min(Math.max(Math.floor(Number(args.limit)) || 50, 1), MAX_ROWS);
        const from = dayStart(args.from);
        const toDay = dayStart(args.to);
        const to = toDay ? new Date(toDay.getTime() + 86_400_000) : null;
        if (from && to && from >= to) return { error: "from is after to" };

        let before: bigint | null = null;
        if (args.before !== undefined && args.before !== null && args.before !== "") {
          if (!/^\d+$/.test(String(args.before))) return { error: "before must be a chainSeq (digits)" };
          before = BigInt(String(args.before));
        }

        const action = typeof args.action === "string" ? args.action.trim() : "";
        const actorType = ["USER", "HERMES", "SYSTEM"].includes(String(args.actorType)) ? String(args.actorType) : null;
        const where: Prisma.AuditLogWhereInput = {
          ...(args.entityType ? { entityType: String(args.entityType) } : {}),
          ...(args.entityId ? { entityId: String(args.entityId) } : {}),
          ...(action ? (action.endsWith(".") ? { action: { startsWith: action } } : { action }) : {}),
          ...(actorType ? { actorType: actorType as Prisma.AuditLogWhereInput["actorType"] } : {}),
          ...(args.actorLabel ? { actorLabel: String(args.actorLabel) } : {}),
          ...(from || to ? { occurredAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } } : {}),
          ...(before !== null ? { chainSeq: { lt: before } } : {}),
        };

        const rows = await prisma.auditLog.findMany({
          where,
          orderBy: { chainSeq: "desc" },
          take: limit + 1,
          select: {
            chainSeq: true, occurredAt: true, actorType: true, actorId: true, actorLabel: true,
            action: true, entityType: true, entityId: true, before: true, after: true, reason: true, ipAddress: true,
          },
        });
        const page = rows.slice(0, limit).map((r) => ({ ...r, chainSeq: r.chainSeq.toString() }));
        return { rows: page, nextBefore: rows.length > limit ? page[page.length - 1].chainSeq : null };
      })
  ));
}
