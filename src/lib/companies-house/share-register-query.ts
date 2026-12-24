import type { Prisma, PrismaClient } from "@prisma/client";
import { parseMicro, formatMicro, registerOfMembers, statementOfCapital, type ShareClassInfo } from "./share-register";
import { toRegisterEvent } from "./share-register-service";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * The register of members and the statement of capital at a date, both replayed from
 * the events, so they cannot disagree. Pence are integers (aggregates rounded to
 * pence here, and only here); nominal per share is a decimal string, the one in force
 * at the date.
 */
export async function loadShareRegister(db: Db, asAt: string) {
  const [classes, members, rows] = await Promise.all([
    db.shareClass.findMany({ orderBy: { createdAt: "asc" } }),
    db.shareMember.findMany(),
    db.shareEvent.findMany({ orderBy: [{ date: "asc" }, { seq: "asc" }] }),
  ]);
  const info = new Map<string, ShareClassInfo>(
    classes.map((c) => [c.id, { id: c.id, nominalMicro: parseMicro(c.nominalValue.toFixed()) }]),
  );
  const events = rows.map(toRegisterEvent);
  const statement = statementOfCapital(events, info, asAt);
  const classById = new Map(classes.map((c) => [c.id, c]));
  const memberById = new Map(members.map((m) => [m.id, m]));

  return {
    asAt,
    statement: {
      classes: statement.rows.map((r) => ({
        classId: r.classId,
        name: classById.get(r.classId)!.name,
        nominalPerShare: formatMicro(r.nominalPerShareMicro),
        shares: r.shares,
        aggregateNominalPence: Number(r.nominalPence),
        aggregateUnpaidPence: Number(r.unpaidPence),
      })),
      totalShares: statement.totalShares,
      totalNominalPence: Number(statement.totalNominalPence),
      totalUnpaidPence: Number(statement.totalUnpaidPence),
    },
    members: registerOfMembers(events, info, asAt).map((h) => ({
      memberId: h.memberId,
      name: memberById.get(h.memberId)!.name,
      address: memberById.get(h.memberId)!.address,
      classId: h.classId,
      className: classById.get(h.classId)!.name,
      shares: h.shares,
    })),
  };
}
