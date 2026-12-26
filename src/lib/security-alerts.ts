import { logError, logWarn } from "@/lib/log";
import { randomUUID } from "node:crypto";
import { sendWebhook, webhookConfigured } from "@/lib/notifications/channels";
import { anyChannelConfigured, deliverDue, enqueueAlert } from "@/lib/notifications/outbox";
import type { Prisma } from "@prisma/client";
import type { AuditActor } from "@/lib/audit";

/**
 * Security alerts (S5.2). The audit log records what happened; this tells an
 * administrator *now* about the handful of events where minutes matter — a new
 * admin, a second factor switched off, a closed period re-opened, bank details
 * changed, an account locked by guessing, an admin signing in from somewhere new.
 *
 * An alert is queued in the database and sent on every configured channel, with
 * retries: a signed webhook and/or Towncryer (src/lib/notifications/).
 *
 * Rules that must hold:
 * - **Call it after the change has committed**, never inside the transaction: an
 *   alert for something that rolled back is a false alarm.
 * - **It never throws and never waits long.** A dead channel must not break
 *   sign-in or block a save; the queue does the waiting.
 * - **No secrets in the payload** — no passwords, hashes, codes or tokens.
 */
export type SecurityEvent =
  | "user.admin_granted"   // a new admin, or an existing user made admin
  | "mfa.reset"            // an administrator switched off someone's second factor
  | "bank.details_changed" // company or bank-account details that appear on invoices
  | "books.reopened"       // a locked period was re-opened
  | "api_token.created"    // a Hermes token was issued (what it may do is in the summary)
  | "api_token.revoked"    // a Hermes token was switched off
  | "auth.lockout"         // an account locked after repeated failures
  | "auth.admin_new_ip"    // an admin signed in from an address never seen before
  | "hermes.user_changed"; // the Hermes agent created, changed or deleted a user

export type Severity = "info" | "warning" | "critical";

export interface SecurityAlert {
  event: SecurityEvent;
  /** One plain sentence a person can act on without opening the app. */
  summary: string;
  /** Who did it (an email, `HERMES`, or `system`). */
  actor?: string | null;
  /** Who or what it happened to. */
  target?: string | null;
  ipAddress?: string | null;
  details?: Record<string, string | number | boolean | null>;
}

const SEVERITY: Record<SecurityEvent, Severity> = {
  "user.admin_granted": "warning",
  "mfa.reset": "critical",
  "bank.details_changed": "critical",
  "books.reopened": "warning",
  "api_token.created": "warning",
  "api_token.revoked": "info",
  "auth.lockout": "warning",
  "auth.admin_new_ip": "warning",
  "hermes.user_changed": "warning",
};

export interface AlertPayload extends SecurityAlert {
  /** The same on every channel and every retry, so a receiver can drop repeats. */
  id: string;
  source: "smartvie-pm";
  severity: Severity;
  occurredAt: string;
}

export function buildPayload(alert: SecurityAlert, now = new Date()): AlertPayload {
  return {
    id: randomUUID(),
    source: "smartvie-pm",
    severity: SEVERITY[alert.event],
    occurredAt: now.toISOString(),
    ...alert,
  };
}

/** Queues the alert and makes the first attempt. Resolves either way; failures are logged, never thrown. */
export async function notifySecurityEvent(alert: SecurityAlert): Promise<void> {
  const payload = buildPayload(alert);
  if (!anyChannelConfigured()) {
    // Not configured is a legitimate state (development); leave a trace so it isn't silent.
    logWarn("security-alert", `${payload.event}: ${payload.summary} (no alert channel is set up)`);
    return;
  }
  let queued = 0;
  try {
    queued = await enqueueAlert(payload);
  } catch (error) {
    logError("security-alert", `could not queue ${payload.event}`, error);
    // The queue is a convenience, not a reason to stay quiet: try once without it.
    if (webhookConfigured()) {
      await sendWebhook(payload).catch((e) => logError("security-alert", `could not deliver ${payload.event}`, e));
    }
    return;
  }
  if (queued === 0) {
    // Towncryer alone with no active admin queues nothing; the alert must not vanish silently.
    logWarn("security-alert", `${payload.event}: ${payload.summary} (no delivery row was queued)`);
  }
  // Anything that goes wrong from here is still queued, for the timer to pick up.
  await deliverDue().catch((error) => logError("security-alert", `${payload.event} is queued but not yet sent`, error));
}

/** Same, without making the caller wait. Use this from request paths. */
export function alertInBackground(alert: SecurityAlert): void {
  void notifySecurityEvent(alert);
}

/**
 * Has this admin signed in from this address before? Only a *previous* sign-in
 * counts, so call it before recording the current one. With no history at all
 * (a first sign-in) nothing is "new" — the new-admin alert already covered that.
 */
export async function isNewSignInAddress(
  db: Pick<Prisma.TransactionClient, "auditLog">,
  userId: string,
  ipAddress: string | null
): Promise<boolean> {
  if (!ipAddress) return false;
  const base = { action: "auth.login", entityType: "User", entityId: userId };
  const [any, here] = await Promise.all([
    db.auditLog.count({ where: base, take: 1 }),
    db.auditLog.count({ where: { ...base, ipAddress } }),
  ]);
  return any > 0 && here === 0;
}

/** Whether an update turned someone into an admin (a new admin counts as a change from nothing). */
export const becameAdmin = (before: string | null | undefined, after: string): boolean =>
  after === "ADMIN" && before !== "ADMIN";

/** The actor as a short string for an alert: the user's email, `HERMES`, or the system label. */
export const actorLabel = (actor: AuditActor): string | null =>
  actor.type === "HERMES" ? (actor.label ? `HERMES:${actor.label}` : "HERMES") : actor.label;
