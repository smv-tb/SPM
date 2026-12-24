/**
 * F-11 (pentest SPM-PT-2026-01): a tranche is received once, through the
 * receive action only. A repeat receipt is refused and leaves the stored date
 * alone, a create or edit cannot set RECEIVED, and two concurrent receipts give
 * one success and one refusal. Covers the web routes and the Hermes tools.
 *
 * Needs a dev server and a throwaway database with the users from
 * seed-users.ts and one project. Never point this at production.
 *
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
 *   BOOKS_BASE_URL=http://localhost:3100 npx tsx prisma/checks/tranche-receive.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { registerAllTools } from "@/hermes/tools";

const BASE = process.env.BOOKS_BASE_URL ?? "http://localhost:3000";
const PASSWORD = "horse-staple-lamp-cloud-seven";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  pass  ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function merge(jar: string, res: Response): string {
  const pairs = new Map<string, string>();
  for (const part of jar.split("; ").filter(Boolean)) {
    const eq = part.indexOf("=");
    pairs.set(part.slice(0, eq), part.slice(eq + 1));
  }
  for (const cookie of res.headers.getSetCookie()) {
    const [pair] = cookie.split(";");
    const eq = pair.indexOf("=");
    pairs.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
  }
  return [...pairs].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function login(email: string): Promise<string> {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`);
  let jar = merge("", csrfRes);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const res = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar },
    body: new URLSearchParams({ csrfToken, email, password: PASSWORD, callbackUrl: BASE }),
    redirect: "manual",
  });
  jar = merge(jar, res);
  if (!/session-token=[^;]+/.test(jar)) throw new Error(`Login failed for ${email}`);
  return jar;
}

async function api(jar: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", "X-Requested-By": "smartvie-pm", cookie: jar },
    redirect: "manual",
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, body };
}

const storedDate = async (id: string) =>
  (await prisma.fundingTranche.findUniqueOrThrow({ where: { id } })).receivedDate?.toISOString() ?? null;

async function main() {
  const project = await prisma.project.findFirstOrThrow({ where: { archivedAt: null } });
  const contributor = await login("books-contributor@example.test");
  const stamp = Date.now();

  console.log(`\nTranche receipt over HTTP (${BASE})`);
  const rec = await api(contributor, "/api/funding", {
    method: "POST",
    body: JSON.stringify({
      fundId: `F11-${stamp}`, fundName: "F-11 check grant", type: "GRANT", section: "LIVE",
      source: "Integration check", amount: 10000, projectId: project.id, verified: true,
    }),
  });
  if (rec.status !== 201) throw new Error(`funding create failed: ${rec.status} ${JSON.stringify(rec.body)}`);
  const recordId = rec.body.id as string;
  const newTranche = async (label: string) => {
    const r = await api(contributor, `/api/funding/${recordId}/tranches`, {
      method: "POST",
      body: JSON.stringify({ label, amount: 1000, dueDate: "2026-03-01" }),
    });
    if (r.status !== 201) throw new Error(`tranche create failed: ${r.status}`);
    return r.body.id as string;
  };

  // Path B: create cannot produce a received tranche.
  const asReceived = await api(contributor, `/api/funding/${recordId}/tranches`, {
    method: "POST",
    body: JSON.stringify({ label: "sneaky", amount: 1000, dueDate: "2026-03-01", status: "RECEIVED", receivedDate: "2026-02-01" }),
  });
  check("create with status RECEIVED is 400", asReceived.status === 400, `got ${asReceived.status}`);

  // Path A: receive once, then the repeat is refused and the date stays.
  const t1 = await newTranche("receive once");
  const first = await api(contributor, `/api/funding/tranches/${t1}/receive`, {
    method: "POST", body: JSON.stringify({ receivedDate: "2026-02-10" }),
  });
  check("first receive is 200", first.status === 200, `got ${first.status}`);
  const before = await storedDate(t1);
  const second = await api(contributor, `/api/funding/tranches/${t1}/receive`, { method: "POST", body: "{}" });
  check("second receive is 409 ALREADY_RECEIVED", second.status === 409 && second.body.code === "ALREADY_RECEIVED",
    `got ${second.status} ${JSON.stringify(second.body)}`);
  const after = await storedDate(t1);
  check("stored receivedDate is identical after the repeat", before === after && before !== null, `${before} → ${after}`);
  console.log(`        receivedDate before=${before} after=${after}`);

  // The edit route cannot reopen it (which would let receive run again).
  const reopen = await api(contributor, `/api/funding/tranches/${t1}`, {
    method: "PUT", body: JSON.stringify({ status: "PENDING" }),
  });
  check("PUT status PENDING on a received tranche is 409", reopen.status === 409, `got ${reopen.status}`);
  const setDate = await api(contributor, `/api/funding/tranches/${t1}`, {
    method: "PUT", body: JSON.stringify({ receivedDate: "2020-01-01" }),
  });
  check("PUT receivedDate does not move the date", (await storedDate(t1)) === before, `PUT ${setDate.status}`);
  const toReceived = await api(contributor, `/api/funding/tranches/${await newTranche("put received")}`, {
    method: "PUT", body: JSON.stringify({ status: "RECEIVED" }),
  });
  check("PUT status RECEIVED is 400", toReceived.status === 400, `got ${toReceived.status}`);

  // Concurrency: exactly one of a burst of receipts wins.
  const t2 = await newTranche("race");
  const burst = await Promise.all(
    Array.from({ length: 2 }, () => api(contributor, `/api/funding/tranches/${t2}/receive`, { method: "POST", body: "{}" }))
  );
  const codes = burst.map((r) => r.status).sort();
  check("two concurrent receives give one 200 and one 409", codes.join(",") === "200,409", codes.join(","));
  console.log(`        concurrent statuses: ${codes.join(", ")}`);
  const t3 = await newTranche("race-8");
  const burst8 = await Promise.all(
    Array.from({ length: 8 }, () => api(contributor, `/api/funding/tranches/${t3}/receive`, { method: "POST", body: "{}" }))
  );
  const wins = burst8.filter((r) => r.status === 200).length;
  const audits = await prisma.auditLog.count({ where: { entityId: t3, action: "tranche.receive" } });
  check("eight concurrent receives: one 200, seven 409, one audit row",
    wins === 1 && burst8.filter((r) => r.status === 409).length === 7 && audits === 1,
    `${burst8.map((r) => r.status).join(",")} audits=${audits}`);

  console.log("\nTranche receipt through Hermes");
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  registerAllTools(handlers);
  const call = (name: string, args: Record<string, unknown>) => handlers.get(name)!(args) as Promise<any>;
  const h1 = await newTranche("hermes");
  const hFirst = await call("tranche_receive", { id: h1, receivedDate: "2026-02-11" });
  check("Hermes first receive succeeds", hFirst.status === "RECEIVED", JSON.stringify(hFirst));
  const hBefore = await storedDate(h1);
  const hSecond = await call("tranche_receive", { id: h1 });
  check("Hermes second receive is refused", hSecond.code === "ALREADY_RECEIVED", JSON.stringify(hSecond));
  check("Hermes repeat leaves the date", (await storedDate(h1)) === hBefore);
  const hCreate = await call("tranche_create", {
    fundingRecordId: recordId, label: "h-sneaky", amount: 1, dueDate: "2026-03-01", status: "RECEIVED",
  });
  check("Hermes tranche_create with RECEIVED is refused", hCreate.error === "Validation failed", JSON.stringify(hCreate));
  const hReopen = await call("tranche_update", { id: h1, status: "PENDING" });
  check("Hermes tranche_update cannot reopen a received tranche", hReopen.code === "ALREADY_RECEIVED", JSON.stringify(hReopen));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✘ ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
