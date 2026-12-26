/**
 * Integration check for the notification queue (src/lib/notifications/outbox.ts)
 * against a real Postgres: who gets a row, retries and giving up, two senders
 * never sending the same row, a deactivated recipient, and pruning. Nothing
 * leaves the machine: `fetch` is replaced. Never point this at production.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/notifications-service.ts
 */
import { prisma } from "@/lib/prisma";
import { deliverDue, enqueueAlert, pruneDeliveries, RETRY_DELAYS_MS, TOWNCRYER_MAX_PER_MINUTE } from "@/lib/notifications/outbox";
import { buildPayload, notifySecurityEvent } from "@/lib/security-alerts";
import type { Prisma } from "@prisma/client";

const host = (() => { try { return new URL(process.env.DATABASE_URL ?? "").hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.error("Refusing to run against a non-local database.");
  process.exit(1);
}
process.env.SECURITY_ALERT_WEBHOOK_URL = "http://webhook.test/x";
process.env.TOWNCRYER_API_KEY = "test-key";
process.env.TOWNCRYER_ORG_ID = "org-1";

const sent: { url: string; body: { id?: string; customer?: { externalId: string; email: string } } }[] = [];
let webhookUp = true;
globalThis.fetch = (async (input: unknown, init: { body: string }) => {
  const url = String(input);
  await new Promise((r) => setTimeout(r, 5));
  if (url.includes("/auth/")) return new Response(JSON.stringify({ accessToken: "tok" }), { status: 200 });
  if (url.includes("webhook.test") && !webhookUp) return new Response("", { status: 503 });
  sent.push({ url, body: JSON.parse(init.body) });
  return new Response("", { status: 202 });
}) as unknown as typeof fetch;

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`  pass  ${label}`); }
  else { failures.push(label); console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
}
const RUN = Date.now();
const makeUser = (tag: string, role: "ADMIN" | "PM", isActive = true) =>
  prisma.user.create({ data: { email: `notify-${tag}-${RUN}@example.test`, name: tag, role, isActive } });
const alert = () => buildPayload({ event: "mfa.reset", summary: "check" });
const rowsOf = (alertId: string) => prisma.notificationDelivery.findMany({ where: { alertId } });

async function main() {
  await prisma.notificationDelivery.deleteMany();
  const ann = await makeUser("ann", "ADMIN");
  const bob = await makeUser("bob", "ADMIN");
  const carol = await makeUser("carol", "ADMIN");
  const pm = await makeUser("pm", "PM");
  const gone = await makeUser("gone", "ADMIN", false);

  console.log("\nQueueing");
  const first = alert();
  await enqueueAlert(first);
  const people = (await rowsOf(first.id)).filter((r) => r.channel === "TOWNCRYER").map((r) => r.recipientId);
  check("one webhook row", (await rowsOf(first.id)).filter((r) => r.channel === "WEBHOOK").length === 1);
  check("a row for each active admin, nobody else",
    people.includes(ann.id) && people.includes(bob.id) && !people.includes(pm.id) && !people.includes(gone.id));

  console.log("\nSending");
  await prisma.user.update({ where: { id: bob.id }, data: { isActive: false } });
  await prisma.user.update({ where: { id: carol.id }, data: { role: "PM" } });
  await Promise.all(Array.from({ length: 6 }, () => deliverDue()));
  const after = await rowsOf(first.id);
  check("six senders at once deliver the webhook once", sent.filter((s) => s.body.id === first.id).length === 1);
  check("and each person once", sent.filter((s) => s.body.customer?.externalId === ann.id).length === 1);
  check("someone deactivated meanwhile is skipped",
    after.find((r) => r.recipientId === bob.id)?.status === "SKIPPED" && !sent.some((s) => s.body.customer?.externalId === bob.id));
  check("someone demoted meanwhile is skipped",
    after.find((r) => r.recipientId === carol.id)?.status === "SKIPPED" && !sent.some((s) => s.body.customer?.externalId === carol.id));
  check("the rest are marked sent",
    after.filter((r) => r.recipientId !== bob.id && r.recipientId !== carol.id).every((r) => r.status === "SENT" && r.sentAt !== null));

  console.log("\nRetrying");
  webhookUp = false;
  const second = alert();
  let now = new Date();
  await enqueueAlert(second);
  now = new Date(Date.now() + 1);
  const hook = async () => (await rowsOf(second.id)).find((r) => r.channel === "WEBHOOK")!;
  await deliverDue(() => now);
  let row = await hook();
  check("a refusal leaves it queued, with the reason", row.status === "PENDING" && row.attempts === 1 && row.lastError === "webhook answered 503");
  check("the other channel is unaffected",
    (await rowsOf(second.id)).filter((r) => r.channel === "TOWNCRYER").every((r) => r.status === "SENT"));
  await deliverDue(() => now);
  check("it is not tried again before its time", (await hook()).attempts === 1);
  webhookUp = true;
  now = new Date(now.getTime() + RETRY_DELAYS_MS[0]);
  await deliverDue(() => now);
  row = await hook();
  check("it goes out once the webhook is back", row.status === "SENT" && row.attempts === 2 && row.lastError === null);

  webhookUp = false;
  const third = alert();
  await enqueueAlert(third);
  now = new Date(Date.now() + 1);
  await deliverDue(() => now);
  for (const delay of RETRY_DELAYS_MS) { now = new Date(now.getTime() + delay); await deliverDue(() => now); }
  const failed = (await rowsOf(third.id)).find((r) => r.channel === "WEBHOOK")!;
  check("after the last attempt it is marked failed", failed.status === "FAILED" && failed.attempts === RETRY_DELAYS_MS.length + 1);
  webhookUp = true;

  console.log("\nAn expired claim");
  const stale = alert();
  await prisma.notificationDelivery.create({
    data: {
      alertId: stale.id, channel: "WEBHOOK", payload: stale as unknown as Prisma.InputJsonValue,
      status: "PENDING", attempts: 1, nextAttemptAt: new Date(Date.now() - 5 * 60_000),
    },
  });
  await deliverDue();
  const staleRow = (await rowsOf(stale.id))[0];
  check("a claim that expired is picked up again", staleRow.status === "SENT" && staleRow.attempts === 2);

  console.log("\nThe Towncryer cap");
  // A fixed clock well ahead of the rows the earlier tests made, so the window is only these rows.
  const capNow = new Date(Date.now() + 10 * 60_000);
  const capAlerts = Array.from({ length: TOWNCRYER_MAX_PER_MINUTE + 1 }, () => alert());
  for (const a of capAlerts) await enqueueAlert(a, capNow);
  const window = { gte: new Date(capNow.getTime() - 60_000) };
  check("a storm stops at the Towncryer cap",
    (await prisma.notificationDelivery.count({ where: { channel: "TOWNCRYER", createdAt: window } })) === TOWNCRYER_MAX_PER_MINUTE);
  check("while every webhook row is still queued",
    (await prisma.notificationDelivery.count({ where: { channel: "WEBHOOK", createdAt: window } })) === TOWNCRYER_MAX_PER_MINUTE + 1);
  await prisma.notificationDelivery.deleteMany({ where: { alertId: { in: capAlerts.map((a) => a.id) } } });

  console.log("\nEnd to end, and tidying up");
  const before = sent.length;
  await notifySecurityEvent({ event: "auth.lockout", summary: "check" });
  check("raising an alert sends it straight away", sent.slice(before).some((s) => s.url.includes("webhook.test")));
  const createMany = prisma.notificationDelivery.createMany;
  prisma.notificationDelivery.createMany = (() => Promise.reject(new Error("queue is down"))) as typeof createMany;
  const fallbackBefore = sent.length;
  await notifySecurityEvent({ event: "books.reopened", summary: "fallback check" });
  prisma.notificationDelivery.createMany = createMany;
  check("the webhook is tried directly when the queue write fails",
    sent.slice(fallbackBefore).some((s) => s.url.includes("webhook.test")));
  const waiting = alert();
  await enqueueAlert(waiting);
  await pruneDeliveries();
  check("recent rows are kept", (await rowsOf(first.id)).length > 0);
  const oldFailed = await prisma.notificationDelivery.create({
    data: {
      alertId: `prune-failed-${RUN}`, channel: "WEBHOOK", payload: { id: "prune-failed" } as Prisma.InputJsonValue,
      status: "FAILED", attempts: 8, createdAt: new Date(Date.now() - 40 * 24 * 3600_000),
    },
  });
  const oldPending = await prisma.notificationDelivery.create({
    data: {
      alertId: `prune-pending-${RUN}`, channel: "WEBHOOK", payload: { id: "prune-pending" } as Prisma.InputJsonValue,
      status: "PENDING", attempts: 0, createdAt: new Date(Date.now() - 40 * 24 * 3600_000),
      nextAttemptAt: new Date(Date.now() + 3600_000),
    },
  });
  await pruneDeliveries();
  check("a FAILED row older than 30 days is pruned",
    (await prisma.notificationDelivery.findUnique({ where: { id: oldFailed.id } })) === null);
  check("an unsent row older than 30 days stays",
    (await prisma.notificationDelivery.findUnique({ where: { id: oldPending.id } })) !== null);
  await pruneDeliveries(new Date(Date.now() + 31 * 24 * 3600_000));
  check("finished rows go after 30 days", (await rowsOf(first.id)).length === 0);
  check("unsent rows never do", (await rowsOf(waiting.id)).length > 0);
  await prisma.user.delete({ where: { id: ann.id } });
  check("deleting a person drops what was waiting for them", (await rowsOf(waiting.id)).every((r) => r.recipientId !== ann.id));

  await prisma.notificationDelivery.deleteMany();
  await prisma.user.deleteMany({ where: { id: { in: [bob.id, carol.id, pm.id, gone.id] } } });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exitCode = 1; }
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
