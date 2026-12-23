import { z } from "zod";
import { calendarDate, partialUpdate } from "./_helpers";

/** A per-share amount: pounds with up to 6 decimal places, as text so nothing is rounded in transit. */
const perShare = z.string().regex(/^\d+(\.\d{1,6})?$/, "Use pounds with up to 6 decimal places, e.g. 0.0001");

const shares = z.number().int().positive().max(2_147_483_647);

export const shareClassSchema = z.object({
  name: z.string().trim().min(1).max(100),
  nominalValue: perShare,
  rights: z.string().trim().min(1).max(5000),
  currency: z.string().length(3).optional(),
});

export const shareClassUpdateSchema = partialUpdate(
  z.object({
    name: z.string().trim().min(1).max(100),
    nominalValue: perShare,
    rights: z.string().trim().min(1).max(5000),
    archived: z.boolean(),
  }),
);

export const shareMemberSchema = z.object({
  kind: z.enum(["INDIVIDUAL", "CORPORATE"]),
  name: z.string().trim().min(1).max(200),
  /** Service address, as it will appear on the public register. */
  address: z.string().trim().min(1).max(500),
});

export const shareMemberUpdateSchema = partialUpdate(
  z.object({
    name: z.string().trim().min(1).max(200),
    address: z.string().trim().min(1).max(500),
    archived: z.boolean(),
  }),
);

// Legacy ids are not guaranteed to be UUIDs everywhere in this app, so ids are only required to be present.
const id = z.string().min(1);

export const shareEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("ALLOTMENT"),
    date: calendarDate,
    classId: id,
    memberId: id,
    shares,
    pricePerShare: perShare,
    unpaidPerShare: perShare.default("0"),
    consideration: z.enum(["CASH", "NON_CASH"]),
    considerationNote: z.string().trim().max(1000).nullable().optional(),
    authority: z.string().trim().max(500).nullable().optional(),
    postToLedger: z.boolean().optional(),
    bankAccountId: id.nullable().optional(),
  }),
  z.object({
    kind: z.literal("TRANSFER"),
    date: calendarDate,
    classId: id,
    fromMemberId: id,
    toMemberId: id,
    shares,
  }),
  z.object({
    kind: z.literal("CANCELLATION"),
    date: calendarDate,
    classId: id,
    memberId: id,
    shares,
    unpaidPerShare: perShare.default("0"),
    authority: z.string().trim().max(500).nullable().optional(),
  }),
  // Strict: it applies to every holder, so a member (or anything else) sent with it is
  // refused, not ignored. The ratio and aggregate rules are in share-register.ts.
  z.strictObject({
    kind: z.literal("SUBDIVISION"),
    date: calendarDate,
    classId: id,
    sharesBefore: shares,
    nominalBefore: perShare,
    sharesAfter: shares,
    nominalAfter: perShare,
    authority: z.string().trim().min(1).max(500),
  }),
]);

export type ShareEventRequest = z.infer<typeof shareEventSchema>;
