import type { Prisma, ShareEventKind } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { calendarDateKey, ledgerDateKey } from "@/lib/accounting/dates";
import { loadShareRegister } from "@/lib/companies-house/share-register-query";
import { serializeShareClass, serializeShareEvent, serializeShareMember } from "@/lib/companies-house/serialize";
import { tryCatchTool, defineTool } from "../errors";
import { ledgerDateArg } from "./books-reports";

/**
 * The share register (register of members, statement of capital, classes,
 * members and their history), read only. Thin wrappers over the same query
 * and serializers as the /api/company/share-* routes, so the figures cannot
 * differ. Recording an allotment, transfer, cancellation or subdivision stays
 * with people in the app: those post to the ledger and cannot be undone.
 *
 * Members' service addresses are public-register data but still personal, so
 * none of these tools returns one under the plain `read` scope.
 */

const MONEY_NOTE =
  "Aggregates are integer pence (12550 is £125.50); per-share values (nominal, price, unpaid) are decimal strings in pounds, exact to six places.";

const DATE = { type: "string", description: "YYYY-MM-DD (the date part of an ISO timestamp is also accepted)" } as const;
const PAGE_SIZE = 100;
const EVENT_KINDS: readonly ShareEventKind[] = ["ALLOTMENT", "TRANSFER", "CANCELLATION", "SUBDIVISION"];

const today = () => calendarDateKey(new Date(), BUSINESS_TIME_ZONE);

/** A member as the app shows it, minus the address. */
function withoutAddress<T extends { address?: unknown }>(row: T): Omit<T, "address"> {
  return Object.fromEntries(Object.entries(row).filter(([field]) => field !== "address")) as Omit<T, "address">;
}

export function registerShareRegisterTools(
  handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
) {
  handlers.set("share_register_view", defineTool(
    `The company's register of members and statement of capital as at a date (default today), both replayed from the share history so they always agree: shares in issue per class with the nominal value per share in force on that date, aggregate nominal and unpaid, and each member's holding per class. Member addresses are left out. Read only: share events are recorded by a person in the app. ${MONEY_NOTE}`,
    { type: "object", properties: { asAt: DATE } },
    async (args) =>
      tryCatchTool(async () => {
        const register = await loadShareRegister(prisma, ledgerDateKey(ledgerDateArg(args.asAt, today())));
        return { ...register, members: register.members.map(withoutAddress) };
      })
  ));

  handlers.set("share_class_list", defineTool(
    `Share classes (e.g. Ordinary), oldest first, with currency, today's nominal value per share (a decimal string; for an earlier date use share_register_view, since a subdivision changes it) and the rights attached. Archived classes are included and flagged unless includeArchived is false.`,
    { type: "object", properties: { includeArchived: { type: "boolean", description: "Default true" } } },
    async (args) =>
      tryCatchTool(async () => {
        const classes = await prisma.shareClass.findMany({
          where: args.includeArchived === false ? { archivedAt: null } : {},
          orderBy: { createdAt: "asc" },
        });
        return { classes: classes.map(serializeShareClass) };
      })
  ));

  handlers.set("share_member_list", defineTool(
    `Shareholders (members), by name: id, kind (individual or corporate) and whether archived. Addresses are left out. For holdings use share_register_view; for one member's history use share_event_list with memberId.`,
    { type: "object", properties: { includeArchived: { type: "boolean", description: "Default true" } } },
    async (args) =>
      tryCatchTool(async () => {
        const members = await prisma.shareMember.findMany({
          where: args.includeArchived === false ? { archivedAt: null } : {},
          orderBy: { name: "asc" },
        });
        return { members: members.map((m) => withoutAddress(serializeShareMember(m))) };
      })
  ));

  handlers.set("share_event_list", defineTool(
    `The share history, newest first, ${PAGE_SIZE} per page: allotments (memberId, pricePerShare, unpaidPerShare, consideration, journalId when it posted), transfers (fromMemberId, toMemberId), cancellations and subdivisions (shares is the number in issue afterwards, with sharesBefore, nominalBefore, nominalAfter). Filter by classId, memberId (matches either side of a transfer) and kind. Events are never changed; a correction is a later event. ${MONEY_NOTE}`,
    {
      type: "object",
      properties: {
        classId: { type: "string" },
        memberId: { type: "string" },
        kind: { type: "string", enum: [...EVENT_KINDS] },
        page: { type: "number", description: "From 1 (default 1)" },
      },
    },
    async (args) =>
      tryCatchTool(async () => {
        const kind = args.kind === undefined || args.kind === null || args.kind === "" ? null : String(args.kind);
        if (kind !== null && !(EVENT_KINDS as readonly string[]).includes(kind)) {
          return { error: `kind must be one of ${EVENT_KINDS.join(", ")}` };
        }
        const page = Math.max(1, Math.floor(Number(args.page)) || 1);
        const classId = args.classId ? String(args.classId) : null;
        const memberId = args.memberId ? String(args.memberId) : null;
        const where: Prisma.ShareEventWhereInput = {
          ...(classId ? { classId } : {}),
          ...(kind ? { kind: kind as ShareEventKind } : {}),
          ...(memberId ? { OR: [{ memberId }, { fromMemberId: memberId }, { toMemberId: memberId }] } : {}),
        };
        const [total, events] = await Promise.all([
          prisma.shareEvent.count({ where }),
          prisma.shareEvent.findMany({
            where,
            orderBy: [{ date: "desc" }, { seq: "desc" }],
            skip: (page - 1) * PAGE_SIZE,
            take: PAGE_SIZE,
          }),
        ]);
        return { events: events.map(serializeShareEvent), total, page, pageSize: PAGE_SIZE };
      })
  ));
}
