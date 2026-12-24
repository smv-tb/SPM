/**
 * Over-HTTP check of two-factor enforcement, with real sessions at three roles.
 * Run it against a dev server started with the policy under test:
 *
 *   MODE=default  MFA_REQUIRED_ROLES unset            → Admin and PM must enrol; Contributor need not
 *   MODE=past     MFA_ENFORCE_ALL_FROM=2000-01-01     → everyone must enrol (the grace period is over)
 *   MODE=future   MFA_ENFORCE_ALL_FROM=2099-01-01     → Contributor sees the countdown, is not forced
 *
 * Needs the seeded users (seed-users.ts), DATABASE_URL (to reset them) and
 * DATA_ENCRYPTION_KEYS on the server (enrolment encrypts the secret).
 *
 *   DATABASE_URL=… MODE=default BOOKS_BASE_URL=http://localhost:3201 npx tsx prisma/checks/mfa-enforcement.ts
 */
import pg from "pg";
import { totpAt } from "@/lib/mfa/totp";

const BASE = process.env.BOOKS_BASE_URL ?? "http://localhost:3201";
const MODE = (process.env.MODE ?? "default") as "default" | "past" | "future";
const PASSWORD = "horse-staple-lamp-cloud-seven";
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`  pass  ${label}`); }
  else { failures.push(`${label}${detail ? ` — ${detail}` : ""}`); console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
}

type Jar = string;
function merge(jar: Jar, res: Response): Jar {
  const pairs = new Map<string, string>();
  for (const part of jar.split("; ").filter(Boolean)) { const i = part.indexOf("="); pairs.set(part.slice(0, i), part.slice(i + 1)); }
  for (const c of res.headers.getSetCookie()) { const [pair] = c.split(";"); const i = pair.indexOf("="); pairs.set(pair.slice(0, i).trim(), pair.slice(i + 1)); }
  return [...pairs].map(([k, v]) => `${k}=${v}`).join("; ");
}
let ipCounter = 0;
async function login(email: string): Promise<Jar> {
  const csrf = await fetch(`${BASE}/api/auth/csrf`);
  let jar = merge("", csrf);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const res = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar, "x-forwarded-for": `10.8.0.${++ipCounter}` },
    body: new URLSearchParams({ csrfToken, email, password: PASSWORD, callbackUrl: BASE }),
    redirect: "manual",
  });
  jar = merge(jar, res);
  if (!/session-token=[^;]+/.test(jar)) throw new Error(`Login failed for ${email} (${res.status})`);
  return jar;
}
async function api(jar: Jar, path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", "X-Requested-By": "smartvie-pm", cookie: jar, ...(init.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
async function page(jar: Jar, path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie: jar }, redirect: "manual" });
  return { status: res.status, location: res.headers.get("location") ?? "", html: res.status === 200 ? await res.text() : "" };
}
const goesTo = (r: { status: number; location: string }, path: string) =>
  r.status >= 300 && r.status < 400 && r.location.endsWith(path);

const users = { admin: "books-admin@example.test", pm: "books-pm@example.test", contributor: "books-contributor@example.test" };
const clean = async () => {
  await db.query(`UPDATE users SET "totpSecretEnc" = NULL, "totpEnabledAt" = NULL, "totpLastUsedStep" = NULL,
                  "mustChangePassword" = false WHERE email = ANY($1)`, [Object.values(users)]);
  await db.query(`DELETE FROM recovery_codes WHERE "userId" IN (SELECT id FROM users WHERE email = ANY($1))`, [Object.values(users)]);
  await db.query("DELETE FROM rate_limits");
};

/** Walks a required-but-unenrolled user through the forced setup and returns once they are in. */
async function enrol(jar: Jar): Promise<boolean> {
  const begun = await api(jar, "/api/account/mfa/begin", { method: "POST" });
  if (begun.status !== 200) return false;
  const confirmed = await api(jar, "/api/account/mfa/confirm", { method: "POST", body: JSON.stringify({ code: totpAt(begun.body.secret, Date.now()) }) });
  return confirmed.status === 200 && confirmed.body?.recoveryCodes?.length === 10;
}

async function mustEnrol(role: "admin" | "pm" | "contributor", label: string) {
  console.log(`\n${label} is required to enrol`);
  const jar = await login(users[role]);
  check("signing in with the password works", true);
  // Not "401": some routes have always answered a missing session with 403. What matters is
  // that a pending user gets exactly the answer someone with no session at all gets.
  const routes = ["/api/users", "/api/books/accounts", "/api/funding", "/api/dashboard", "/api/tasks", "/api/living-labs"];
  const asPending = await Promise.all(routes.map(async (r) => (await api(jar, r)).status));
  const asAnonymous = await Promise.all(routes.map(async (r) => (await api("", r)).status));
  check("but every API route treats them as signed out, exactly as it treats no session at all",
    asPending.every((st, i) => st === asAnonymous[i] && st !== 200), `pending ${asPending} vs anonymous ${asAnonymous}`);
  check("the app sends them to set up two-factor", goesTo(await page(jar, "/dashboard"), "/setup-two-factor"));
  check("so does the sign-in page, rather than letting them sit on it", goesTo(await page(jar, "/login"), "/setup-two-factor"));
  const setupPage = await page(jar, "/setup-two-factor");
  check("the setup page is reachable", setupPage.status === 200 && setupPage.html.includes("Set up two-factor sign-in"), `got ${setupPage.status}`);
  check("they can ask for their status", (await api(jar, "/api/account/mfa")).body?.enabled === false);
  check("but not mint recovery codes (that needs two-factor already)",
    (await api(jar, "/api/account/mfa/recovery-codes", { method: "POST", body: JSON.stringify({ code: "123456" }) })).status === 401);
  const stillPending = await api(jar, "/api/users");
  check("nothing has opened up yet", stillPending.status === 401 || stillPending.status === 403, `got ${stillPending.status}`);
  check("they can enrol", await enrol(jar));
  check("and the same session works straight away, with no new sign-in",
    (await api(jar, "/api/account/mfa")).body?.enabled === true && (await page(jar, "/dashboard")).status === 200);
  return jar;
}

async function main() {
  await clean();
  console.log(`Mode: ${MODE}  (${BASE})`);

  if (MODE === "default") {
    const adminJar = await mustEnrol("admin", "An admin");
    check("and can now use the admin API", (await api(adminJar, "/api/users")).status === 200);
    const pm = await mustEnrol("pm", "A PM");

    console.log("\nA contributor is not yet required");
    const contrib = await login(users.contributor);
    check("they use the app normally", (await api(contrib, "/api/account/mfa")).status === 200 && (await page(contrib, "/dashboard")).status === 200);
    check("with no setup redirect and no banner (no grace date is set)",
      !(await page(contrib, "/dashboard")).html.includes("becomes required"));
    check("their setup page sends them back to settings", goesTo(await page(contrib, "/setup-two-factor"), "/settings/security"));

    console.log("\nRemoving the second factor takes effect immediately");
    check("(the enrolled PM's session is not forced)", (await page(pm, "/dashboard")).status === 200);
    await db.query(`UPDATE users SET "totpSecretEnc" = NULL, "totpEnabledAt" = NULL WHERE email = $1`, [users.pm]);
    const refused = (await api(pm, "/api/books/accounts")).status;
    check("an existing session is pending again on its next request, with no new sign-in",
      (refused === 401 || refused === 403) && goesTo(await page(pm, "/dashboard"), "/setup-two-factor"), `got ${refused}`);

    console.log("\nA temporary password comes first");
    await clean();
    await db.query(`UPDATE users SET "mustChangePassword" = true WHERE email = $1`, [users.pm]);
    const both = await login(users.pm);
    check("someone owing both is sent to the password page first", goesTo(await page(both, "/dashboard"), "/change-password"));
    check("and cannot start two-factor setup until it is changed", (await api(both, "/api/account/mfa/begin", { method: "POST" })).status === 401);
    check("their setup page points back to the password page", goesTo(await page(both, "/setup-two-factor"), "/change-password"));
  }

  if (MODE === "past") {
    await mustEnrol("contributor", "Once the grace date has passed, a contributor");
  }

  if (MODE === "future") {
    console.log("\nBefore the grace date");
    const contrib = await login(users.contributor);
    check("a contributor is not forced", (await api(contrib, "/api/account/mfa")).status === 200);
    const dash = await page(contrib, "/dashboard");
    check("but sees the countdown", dash.html.includes("becomes required on") && dash.html.includes("1 January 2099"), `status ${dash.status}`);
    check("with a link to set it up", dash.html.includes("/settings/security"));
    check("an admin is forced regardless of the date", goesTo(await page(await login(users.admin), "/dashboard"), "/setup-two-factor"));
    await db.query(`UPDATE users SET "totpEnabledAt" = now(), "totpSecretEnc" = 'v1.k1.x.y.z' WHERE email = $1`, [users.contributor]);
    check("someone who has set it up no longer sees the banner", !(await page(contrib, "/dashboard")).html.includes("becomes required"));
  }

  await clean();
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exitCode = 1; }
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => db.end());
