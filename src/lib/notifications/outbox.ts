import type { NotificationChannel, NotificationDelivery, Prisma } from "@prisma/client";
import { logError, logWarn, redactText } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import type { AlertPayload } from "@/lib/security-alerts";
import {
  type TowncryerAlert, sendTowncryer, sendWebhook, towncryerConfigured, towncryerHalfConfigured, webhookConfigured,
} from "@/lib/notifications/channels";

/**
 * The queue between something happening and people being told. An alert is
 * written here first, one row per channel (and per administrator on
 * Towncryer), then sent; what fails is tried again for about a day.
 *
 * Delivery is at least once: a sender that dies after the other end accepted
 * the message will send it again, with the same alert id.
 *
 * The only writer of `notification_deliveries`.
 */
const MINUTE = 60_000;
/** The wait after each failed attempt; when they run out, the delivery has failed. */
export const RETRY_DELAYS_MS = [1, 5, 15, 60, 180, 360, 720].map((m) => m * MINUTE);
/** Towncryer's rate limit headroom: at most this many of its rows may be queued in a minute. */
export const TOWNCRYER_MAX_PER_MINUTE = 20;
/** Longer than any one send can take, so two senders never hold the same row. */
const CLAIM_MS = 2 * MINUTE;
const KEEP_MS = 30 * 24 * 60 * MINUTE;
const TICK_MS = MINUTE;
const BATCH = 20;

export const anyChannelConfigured = () => webhookConfigured() || towncryerConfigured();

/** Queues an alert on every configured channel. Returns how many deliveries that made. */
export async function enqueueAlert(payload: AlertPayload, now = new Date()): Promise<number> {
  const base = { alertId: payload.id, nextAttemptAt: now, createdAt: now };
  const rows: Prisma.NotificationDeliveryCreateManyInput[] = [];
  if (webhookConfigured()) {
    rows.push({ ...base, channel: "WEBHOOK", payload: payload as unknown as Prisma.InputJsonValue });
  }
  if (towncryerConfigured()) {
    const recent = await prisma.notificationDelivery.count({
      where: { channel: "TOWNCRYER", createdAt: { gte: new Date(now.getTime() - MINUTE) } },
    });
    if (recent >= TOWNCRYER_MAX_PER_MINUTE) {
      // Never fan out to only some admins: this alert skips Towncryer entirely.
      logWarn("notifications", `Towncryer skipped for ${payload.event}: too many messages in the last minute`);
    } else {
      const admins = await prisma.user.findMany({ where: { role: "ADMIN", isActive: true }, select: { id: true } });
      const towncryerPayload = {
        id: payload.id, event: payload.event, severity: payload.severity, occurredAt: payload.occurredAt,
      };
      rows.push(...admins.map((a) => ({ ...base, channel: "TOWNCRYER" as const, recipientId: a.id, payload: towncryerPayload })));
    }
  }
  if (rows.length) await prisma.notificationDelivery.createMany({ data: rows });
  return rows.length;
}

/** Takes a due row for this sender alone; false when another got there first. */
async function claim(row: NotificationDelivery, now: Date): Promise<boolean> {
  const { count } = await prisma.notificationDelivery.updateMany({
    where: { id: row.id, status: "PENDING", attempts: row.attempts },
    data: { attempts: row.attempts + 1, nextAttemptAt: new Date(now.getTime() + CLAIM_MS) },
  });
  return count === 1;
}

async function deliver(row: NotificationDelivery): Promise<"SENT" | "SKIPPED"> {
  const payload = row.payload as unknown as AlertPayload;
  if (row.channel === "WEBHOOK") {
    await sendWebhook(payload);
    return "SENT";
  }
  // Looked up now, not when queued: the address may have changed, the person left or lost the role.
  const recipient = row.recipientId
    ? await prisma.user.findUnique({ where: { id: row.recipientId }, select: { id: true, email: true, isActive: true, role: true } })
    : null;
  if (!recipient?.isActive || recipient.role !== "ADMIN") return "SKIPPED";
  await sendTowncryer(row.payload as unknown as TowncryerAlert, { id: recipient.id, email: recipient.email });
  return "SENT";
}

async function attempt(row: NotificationDelivery, now: Date): Promise<void> {
  let status: "SENT" | "SKIPPED";
  try {
    status = await deliver(row);
  } catch (error) {
    const delay = RETRY_DELAYS_MS[row.attempts];
    const event = (row.payload as unknown as AlertPayload).event;
    logError("notifications", `could not deliver ${event} by ${row.channel}${delay === undefined ? "; giving up" : "; will retry"}`, error);
    await prisma.notificationDelivery.updateMany({
      // Match the claim: a sender that lost it must not touch the row.
      where: { id: row.id, status: "PENDING", attempts: row.attempts + 1 },
      data: {
        lastError: redactText(error instanceof Error ? error.message : error).slice(0, 300),
        ...(delay === undefined ? { status: "FAILED" as const } : { nextAttemptAt: new Date(now.getTime() + delay) }),
      },
    });
    return;
  }
  await prisma.notificationDelivery.updateMany({
    where: { id: row.id, status: "PENDING", attempts: row.attempts + 1 },
    data: { status, lastError: null, sentAt: status === "SENT" ? new Date() : null },
  });
}

async function drainChannel(channel: NotificationChannel, clock: () => Date): Promise<void> {
  for (;;) {
    const due = await prisma.notificationDelivery.findMany({
      where: { channel, status: "PENDING", nextAttemptAt: { lte: clock() } },
      orderBy: { nextAttemptAt: "asc" },
      take: BATCH,
    });
    for (const row of due) {
      const now = clock();
      if (await claim(row, now)) await attempt(row, now);
    }
    if (due.length < BATCH) return;
  }
}

/** Sends everything that is due. The channels run side by side, so a slow one does not hold up the other. */
export async function deliverDue(clock: () => Date = () => new Date()): Promise<void> {
  await Promise.all([drainChannel("WEBHOOK", clock), drainChannel("TOWNCRYER", clock)]);
}

/** Finished deliveries hold names and addresses that the audit log already keeps; they go after 30 days. */
export async function pruneDeliveries(now = new Date()): Promise<number> {
  const { count } = await prisma.notificationDelivery.deleteMany({
    where: { status: { not: "PENDING" }, createdAt: { lt: new Date(now.getTime() - KEEP_MS) } },
  });
  return count;
}

/** The retry timer, started once with the server (src/instrumentation.ts). */
export function startNotificationSender(): void {
  if (towncryerHalfConfigured()) {
    logWarn("notifications", "Towncryer is off: it needs both TOWNCRYER_API_KEY and TOWNCRYER_ORG_ID");
  }
  if (!anyChannelConfigured()) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await deliverDue();
      await pruneDeliveries();
    } catch (error) {
      logError("notifications", "the sender could not run", error);
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), TICK_MS).unref();
  void tick();
}
