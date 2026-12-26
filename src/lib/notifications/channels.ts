import { createHmac } from "node:crypto";
import type { AlertPayload, SecurityEvent } from "@/lib/security-alerts";

/**
 * The two ways a security alert leaves the app. Each is optional and switched
 * on by its environment variables; with both set, every alert goes to both, so
 * one provider being down does not silence it.
 *
 * - **Webhook**: the full alert as signed JSON, to an address the operator runs
 *   (n8n, say). The URL is operator configuration, not user input, so it may be
 *   a private address and is deliberately not run through the SSRF guard.
 * - **Towncryer**: a hosted service that messages each administrator. It is a
 *   third party, so it gets a fixed sentence per event and never the alert's
 *   own summary, actor, target, address or details.
 *
 * A sender throws when the other end did not accept the message; the outbox
 * decides when to try again. Response bodies are never put in the error: they
 * can echo what was sent.
 */
export const SIGNATURE_HEADER = "x-smartvie-signature";
const TIMEOUT_MS = 5000;

const env = (name: string) => process.env[name]?.trim() || null;

/** `sha256=<hex>` over the exact body bytes, so the receiver can verify it came from us. */
export function signBody(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

// ── Webhook ─────────────────────────────────────────────────────────────────

export const webhookConfigured = () => env("SECURITY_ALERT_WEBHOOK_URL") !== null;

export async function sendWebhook(payload: AlertPayload): Promise<void> {
  const url = env("SECURITY_ALERT_WEBHOOK_URL");
  if (!url) throw new Error("webhook is not configured");
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secret = env("SECURITY_ALERT_WEBHOOK_SECRET");
  if (secret) headers[SIGNATURE_HEADER] = signBody(body, secret);
  const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`webhook answered ${res.status}`);
}

// ── Towncryer ───────────────────────────────────────────────────────────────

/** Fixed on purpose: the API key must never be sent anywhere a setting could point it. */
const TOWNCRYER_API = "https://api.towncryer.io/api/v1";
/** The one event name to build a message for in Towncryer; what happened is in its data. */
export const TOWNCRYER_EVENT = "smartvie_security_alert";
/** Used when Towncryer does not say when a token expires. */
const TOKEN_FALLBACK_MS = 5 * 60_000;

const TOWNCRYER_TITLES: Record<SecurityEvent, string> = {
  "user.admin_granted": "Someone was made an administrator",
  "mfa.reset": "Two-factor sign-in was switched off for an account",
  "bank.details_changed": "Company bank details were changed",
  "books.reopened": "A closed accounting period was re-opened",
  "api_token.created": "An API token was issued",
  "api_token.revoked": "An API token was revoked",
  "auth.lockout": "An account was locked after repeated failed sign-ins",
  "auth.admin_new_ip": "An administrator signed in from a new address",
  "hermes.user_changed": "The Hermes agent changed a user account",
};

export interface TowncryerRecipient {
  id: string;
  email: string;
}

export const towncryerConfigured = () => env("TOWNCRYER_API_KEY") !== null && env("TOWNCRYER_ORG_ID") !== null;

/** One of the pair set without the other: Towncryer stays off, which should not be silent. */
export const towncryerHalfConfigured = () => (env("TOWNCRYER_API_KEY") === null) !== (env("TOWNCRYER_ORG_ID") === null);

/** What a Towncryer row stores: only the fields Towncryer is actually sent. */
export type TowncryerAlert = Pick<AlertPayload, "id" | "event" | "severity" | "occurredAt">;

/** Everything Towncryer is told about an alert. */
export function towncryerData(payload: TowncryerAlert): Record<string, string> {
  const data: Record<string, string> = {
    alertId: payload.id,
    event: payload.event,
    severity: payload.severity,
    title: TOWNCRYER_TITLES[payload.event],
    message: `${TOWNCRYER_TITLES[payload.event]}. If you did not expect this, sign in and check.`,
    occurredAt: payload.occurredAt,
  };
  const appUrl = env("NEXTAUTH_URL");
  if (appUrl && URL.canParse(appUrl)) data.appUrl = new URL(appUrl).origin;
  return data;
}

let cached: { token: string; until: number; key: string } | null = null;

function towncryerPost(path: string, orgId: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${TOWNCRYER_API}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Client: "TowncryerCoreSDK",
      "X-Tenant-ID": orgId,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    // Never carry the key or token on to another host.
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** `expiresAt` is documented only as a number, so accept seconds or milliseconds. */
function tokenDeadline(expiresAt: unknown, now: number): number {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return now + TOKEN_FALLBACK_MS;
  const ms = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
  // A minute early; and never trusted for long, so a misread unit can't pin a dead token.
  return Math.min(ms - 60_000, now + 60 * 60_000);
}

async function towncryerToken(apiKey: string, orgId: string): Promise<string> {
  const now = Date.now();
  const key = `${orgId}:${apiKey}`;
  if (cached && cached.key === key && cached.until > now) return cached.token;
  const res = await towncryerPost("/auth/authorize/client", orgId, { apiKey });
  if (!res.ok) throw new Error(`Towncryer sign-in answered ${res.status}`);
  const body = (await res.json().catch(() => null)) as { accessToken?: unknown; expiresAt?: unknown } | null;
  if (typeof body?.accessToken !== "string" || !body.accessToken) throw new Error("Towncryer sign-in returned no token");
  cached = { token: body.accessToken, until: tokenDeadline(body.expiresAt, now), key };
  return cached.token;
}

/** Resolves once Towncryer has accepted the event; what it then delivers is its own affair. */
export async function sendTowncryer(payload: TowncryerAlert, recipient: TowncryerRecipient): Promise<void> {
  const apiKey = env("TOWNCRYER_API_KEY");
  const orgId = env("TOWNCRYER_ORG_ID");
  if (!apiKey || !orgId) throw new Error("Towncryer is not configured");
  const event = {
    name: TOWNCRYER_EVENT,
    data: towncryerData(payload),
    customer: { externalId: recipient.id, email: recipient.email },
  };
  let res = await towncryerPost("/events", orgId, event, await towncryerToken(apiKey, orgId));
  if (res.status === 401) {
    // The token was withdrawn early: once more with a new one.
    cached = null;
    res = await towncryerPost("/events", orgId, event, await towncryerToken(apiKey, orgId));
  }
  if (!res.ok) throw new Error(`Towncryer answered ${res.status}`);
}

/** Tests only. */
export const forgetTowncryerToken = () => { cached = null; };
