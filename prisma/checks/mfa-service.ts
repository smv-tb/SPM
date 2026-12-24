/**
 * Integration check for the second-factor service (src/lib/mfa/service.ts)
 * against a real Postgres: the secret is stored encrypted and bound to its
 * owner, enrolment needs a working code, a code works once (including when two
 * requests race with it), recovery codes are single-use and only ever stored
 * as hashes, and disabling ends sessions. Never point this at production.
 *
 *   DATABASE_URL=postgresql://… \
 *   DATA_ENCRYPTION_KEYS="k1:$(openssl rand -base64 32)" npx tsx prisma/checks/mfa-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { randomBytes } from "node:crypto";
import { decryptField } from "@/lib/crypto";
import { totpAt } from "@/lib/mfa/totp";
import {
  beginEnrolment, confirmEnrolment, verifySecondFactor, regenerateRecoveryCodes, recoveryCodesRemaining,
  disableMfa, totpContext, MfaError,
} from "@/lib/mfa/service";
import type { AuditActor } from "@/lib/audit";

if (!process.env.DATA_ENCRYPTION_KEYS) {
  console.error("Set DATA_ENCRYPTION_KEYS (e.g. k1:$(openssl rand -base64 32))");
  process.exit(1);
}
const host = (() => { try { return new URL(process.env.DATABASE_URL ?? "").hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.error("Refusing to run against a non-local database.");
  process.exit(1);
}
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "mfa-service check" };
const AUDIT = { actor: ACTOR, ipAddress: "127.0.0.1" };
const RUN = Date.now();
const T0 = 1_800_000_000_000;
const STEP = 30_000;

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`  pass  ${label}`); }
  else { failures.push(`${label}${detail ? ` — ${detail}` : ""}`); console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
}
async function refusal(label: string, code: string, fn: () => Promise<unknown>) {
  try { await fn(); check(label, false, "no error"); }
  catch (e) { check(label, e instanceof MfaError && e.code === code, e instanceof Error ? e.message : String(e)); }
}

const makeUser = (tag: string) =>
  prisma.user.create({ data: { email: `mfa-${tag}-${RUN}@example.test`, name: `MFA ${tag}`, password: "x" } });

async function enrolled(tag: string) {
  const user = await makeUser(tag);
  const { secret } = await prisma.$transaction((db) => beginEnrolment(db, user.id));
  const { recoveryCodes } = await prisma.$transaction((db) => confirmEnrolment(db, user.id, totpAt(secret, T0), AUDIT, T0));
  return { user, secret, recoveryCodes };
}
const verify = (userId: string, input: string, now: number) =>
  prisma.$transaction((db) => verifySecondFactor(db, userId, input, AUDIT, now));

async function main() {
  console.log("\nEnrolment");
  const alice = await makeUser("alice");
  const { secret, uri } = await prisma.$transaction((db) => beginEnrolment(db, alice.id));
  const pending = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  check("the secret is stored, but not live until confirmed", !!pending.totpSecretEnc && pending.totpEnabledAt === null);
  check("what is stored is an encrypted envelope, not the secret",
    pending.totpSecretEnc!.startsWith("v1.") && !pending.totpSecretEnc!.includes(secret));
  check("it decrypts back to the secret for its owner", decryptField(pending.totpSecretEnc!, totpContext(alice.id)) === secret);
  check("the enrolment URI carries the secret and the account", uri.includes(secret) && uri.includes(encodeURIComponent(alice.email)));

  await refusal("a verification before enrolment is confirmed is refused", "NOT_ENABLED",
    () => prisma.$transaction((db) => verifySecondFactor(db, alice.id, totpAt(secret, T0), AUDIT, T0)));
  await refusal("a wrong code does not confirm enrolment", "INVALID_CODE",
    () => prisma.$transaction((db) => confirmEnrolment(db, alice.id, "000000", AUDIT, T0)));
  check("and it is still pending afterwards",
    (await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).totpEnabledAt === null);

  const confirmed = await prisma.$transaction((db) => confirmEnrolment(db, alice.id, totpAt(secret, T0), AUDIT, T0));
  const live = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  check("the right code turns it on", live.totpEnabledAt !== null && live.totpLastUsedStep !== null);
  check("ten recovery codes are issued", confirmed.recoveryCodes.length === 10 && new Set(confirmed.recoveryCodes).size === 10);
  const stored = await prisma.recoveryCode.findMany({ where: { userId: alice.id } });
  check("only hashes of them are stored", stored.length === 10 &&
    stored.every((r) => /^[0-9a-f]{64}$/.test(r.codeHash)) &&
    confirmed.recoveryCodes.every((c) => !stored.some((r) => r.codeHash.includes(c.replace(/-/g, "")))));
  const audit = await prisma.auditLog.findFirst({ where: { entityId: alice.id, action: "mfa.enable" } });
  check("enabling is audited, with no secret in the record", !!audit && !JSON.stringify(audit, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).includes(secret));
  await refusal("it cannot be enrolled a second time", "ALREADY_ENABLED", () => prisma.$transaction((db) => beginEnrolment(db, alice.id)));

  console.log("\nAuthenticator codes");
  check("the code that confirmed enrolment cannot be used again", (await verify(alice.id, totpAt(secret, T0), T0)).ok === false);
  const next = await verify(alice.id, totpAt(secret, T0 + STEP), T0 + STEP);
  check("the next step's code works", next.ok && next.method === "totp");
  const replay = await verify(alice.id, totpAt(secret, T0 + STEP), T0 + STEP);
  check("but not twice", !replay.ok && replay.reason === "replay");
  const older = await verify(alice.id, totpAt(secret, T0), T0 + STEP);
  check("and an older code is refused once a newer one was used", !older.ok);
  check("a wrong code is refused", (await verify(alice.id, "123456", T0 + 2 * STEP)).ok === false);

  const racer = await enrolled("racer");
  const fresh = totpAt(racer.secret, T0 + 3 * STEP);
  const results = await Promise.all(Array.from({ length: 6 }, () => verify(racer.user.id, fresh, T0 + 3 * STEP)));
  check("six simultaneous requests with one fresh code: exactly one wins", results.filter((r) => r.ok).length === 1,
    `${results.filter((r) => r.ok).length} won`);

  console.log("\nRecovery codes");
  const bob = await enrolled("bob");
  const [first, second] = bob.recoveryCodes;
  const viaRecovery = await verify(bob.user.id, first.toLowerCase().replace(/-/g, " "), T0);
  check("a recovery code works however it is typed", viaRecovery.ok && viaRecovery.method === "recovery");
  check("but only once", (await verify(bob.user.id, first, T0)).ok === false);
  check("nine are left", (await recoveryCodesRemaining(prisma, bob.user.id)) === 9);
  const usedAudit = await prisma.auditLog.findFirst({ where: { entityId: bob.user.id, action: "mfa.recovery_used" } });
  check("using one is audited", !!usedAudit);
  check("another user's recovery code does nothing for this user", (await verify(alice.id, second, T0)).ok === false);
  const raceCode = bob.recoveryCodes[2];
  const raced = await Promise.all(Array.from({ length: 6 }, () => verify(bob.user.id, raceCode, T0)));
  check("one recovery code raced six ways works exactly once", raced.filter((r) => r.ok).length === 1);

  const regenerated = await prisma.$transaction((db) => regenerateRecoveryCodes(db, bob.user.id, AUDIT));
  check("regenerating issues ten new codes", regenerated.length === 10 && regenerated.every((c) => !bob.recoveryCodes.includes(c)));
  check("and the old ones stop working", (await verify(bob.user.id, bob.recoveryCodes[3], T0)).ok === false);
  check("while the new ones work", (await verify(bob.user.id, regenerated[0], T0)).ok === true);

  console.log("\nBinding to the owner");
  const carol = await enrolled("carol");
  const dave = await enrolled("dave");
  const carolRow = await prisma.user.findUniqueOrThrow({ where: { id: carol.user.id } });
  await prisma.user.update({ where: { id: dave.user.id }, data: { totpSecretEnc: carolRow.totpSecretEnc } });
  let moved = "decrypted";
  try { await verify(dave.user.id, totpAt(carol.secret, T0 + STEP), T0 + STEP); } catch { moved = "refused"; }
  check("one user's encrypted secret copied onto another's row cannot be used", moved === "refused");

  console.log("\nKey rotation");
  const erin = await enrolled("erin");
  const before = (await prisma.user.findUniqueOrThrow({ where: { id: erin.user.id } })).totpSecretEnc!;
  const originalKeys = process.env.DATA_ENCRYPTION_KEYS!;
  process.env.DATA_ENCRYPTION_KEYS = `k2:${randomBytes(32).toString("base64")},${originalKeys}`;
  const afterRotation = await verify(erin.user.id, totpAt(erin.secret, T0 + STEP), T0 + STEP);
  const resaved = (await prisma.user.findUniqueOrThrow({ where: { id: erin.user.id } })).totpSecretEnc!;
  process.env.DATA_ENCRYPTION_KEYS = originalKeys;
  check("after adding a new key, the old secret still verifies", afterRotation.ok);
  check("and is re-saved under the new key on use", before.split(".")[1] === "k1" && resaved.split(".")[1] === "k2");

  console.log("\nDisabling");
  const frank = await enrolled("frank");
  const stampBefore = (await prisma.user.findUniqueOrThrow({ where: { id: frank.user.id } })).securityStamp;
  await prisma.$transaction((db) => disableMfa(db, frank.user.id, AUDIT, "lost phone"));
  const off = await prisma.user.findUniqueOrThrow({ where: { id: frank.user.id } });
  check("the secret, flags and recovery codes are gone",
    off.totpSecretEnc === null && off.totpEnabledAt === null && off.totpLastUsedStep === null &&
    (await prisma.recoveryCode.count({ where: { userId: frank.user.id } })) === 0);
  check("every session of that user ends (security stamp rotated)", off.securityStamp !== stampBefore);
  const disableAudit = await prisma.auditLog.findFirst({ where: { entityId: frank.user.id, action: "mfa.disable" } });
  check("it is audited with the reason", disableAudit?.reason === "lost phone");
  await prisma.$transaction((db) => disableMfa(db, frank.user.id, AUDIT, null));
  check("disabling when already off is harmless", true);
  await refusal("a code can't be checked once it is off", "NOT_ENABLED",
    () => prisma.$transaction((db) => verifySecondFactor(db, frank.user.id, "123456", AUDIT, T0)));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exitCode = 1; }
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
