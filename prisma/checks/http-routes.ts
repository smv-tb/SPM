/**
 * End-to-end check of the /api/books routes over HTTP, with real NextAuth
 * sessions at three roles.
 *
 * The unit tests prove the rules and the posting-service check proves the
 * database behaviour; this proves the part neither can: that the routes are
 * wired to the right capability, that a Contributor is refused, and that a
 * broken accounting rule comes back as a useful response rather than a 500.
 *
 * Needs a dev server on a throwaway database, and the users from
 * seed-users.ts. See README.md.
 *
 *   BOOKS_BASE_URL=http://localhost:3100 npx tsx prisma/checks/http-routes.ts
 */
import pg from "pg";
import { totpAt } from "@/lib/mfa/totp";

const BASE = process.env.BOOKS_BASE_URL ?? "http://localhost:3100";
const PASSWORD = "horse-staple-lamp-cloud-seven";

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

type Jar = string;

function merge(jar: Jar, res: Response): Jar {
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

/** Signs in with the credentials provider and returns the session cookie jar. */
async function login(email: string, password: string = PASSWORD): Promise<Jar> {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`);
  let jar = merge("", csrfRes);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };

  const res = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar },
    body: new URLSearchParams({ csrfToken, email, password, callbackUrl: BASE }),
    redirect: "manual",
  });
  jar = merge(jar, res);

  if (!/session-token=[^;]+/.test(jar)) {
    throw new Error(`Login failed for ${email} (status ${res.status})`);
  }
  return jar;
}

/**
 * One sign-in attempt, from a chosen client IP. Without the production
 * wrapper the app reads the rightmost X-Forwarded-For hop, so varying it
 * stands in for a distributed attacker. Returns whether a session was issued.
 */
async function signInOutcome(
  email: string, password: string, ip: string, code?: string
): Promise<{ ok: boolean; code: string | null; jar: Jar }> {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`);
  const jar = merge("", csrfRes);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const res = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar, "x-forwarded-for": ip, "user-agent": "CheckBrowser/1.0" },
    body: new URLSearchParams({ csrfToken, email, password, ...(code ? { code } : {}), callbackUrl: BASE }),
    redirect: "manual",
  });
  const full = merge(jar, res);
  const location = res.headers.get("location");
  return {
    ok: /session-token=[^;]+/.test(full),
    // Why a sign-in did not complete, as the page is told: `?error=…&code=mfa_required`.
    code: location ? new URL(location, BASE).searchParams.get("code") : null,
    jar: full,
  };
}

async function attemptLogin(email: string, password: string, ip: string): Promise<boolean> {
  return (await signInOutcome(email, password, ip)).ok;
}

interface ApiResult {
  status: number;
  body: any;
}

async function api(jar: Jar, path: string, init: RequestInit = {}): Promise<ApiResult> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      // The proxy requires this on mutations (CSRF), same as clientFetch does.
      "X-Requested-By": "smartvie-pm",
      cookie: jar,
      ...(init.headers ?? {}),
    },
    redirect: "manual",
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-JSON (a redirect or HTML error page) stays as text */
  }
  return { status: res.status, body };
}

const journal = (date: string, memo: string, lines: unknown[], post = false) =>
  JSON.stringify({ date, memo, lines, post });

/** The day after a `YYYY-MM-DD` day. */
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * The VAT return routes: viewing and downloading take `books:view`, filing takes
 * `books:approve`. Registers the company for the duration and puts it back.
 *
 * A filed return is permanent, so each run files the single day after the last
 * one filed (from 2026-01-01 on a fresh database).
 */
async function checkVatReturn({ admin, pm, contributor }: { admin: Jar; pm: Jar; contributor: Jar }) {
  const base = "/api/books/vat-returns";
  const register = (vatRegistered: boolean) =>
    api(admin, "/api/books/settings", {
      method: "PUT",
      body: JSON.stringify({ vatRegistered, vatNumber: vatRegistered ? "GB123456789" : null }),
    });

  const start = await api(pm, base);
  check("PM can list filed returns", start.status === 200 && Array.isArray(start.body?.returns), `got ${start.status}`);
  const filedTo: string | null = start.body?.context?.filedTo ?? null;
  const day = filedTo ? nextDay(filedTo) : "2026-01-01";
  const preview = `${base}/preview?from=${day}&to=${day}`;
  const zero = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`box${n}`, 0]));
  const file = (jar: Jar, body: object) => api(jar, base, { method: "POST", body: JSON.stringify(body) });

  for (const [who, jar, status] of [["Signed-out caller", "", 401], ["Contributor", contributor, 403]] as const) {
    for (const [what, path] of [["list returns", base], ["preview a return", preview], ["download the CSV", `${preview}&format=csv`], ["open a filed return", `${base}/no-such-return`]]) {
      const res = await api(jar, path);
      check(`${who} cannot ${what}`, res.status === status, `got ${res.status}`);
    }
    const res = await file(jar, { from: day, to: day, expected: zero });
    check(`${who} cannot file a return`, res.status === status, `got ${res.status}`);
  }

  await register(false);
  const unregistered = await file(admin, { from: day, to: day, expected: zero });
  check("nothing can be filed while not VAT registered",
    unregistered.status === 422 && unregistered.body?.code === "NOT_VAT_REGISTERED",
    `got ${unregistered.status} ${unregistered.body?.code}`);

  const registered = await register(true);
  check("Admin can register the company for VAT", registered.status === 200, `got ${registered.status}`);

  try {
    const before = await api(pm, preview);
    check("PM can preview a return", before.status === 200, `got ${before.status}`);

    const accounts = await api(pm, "/api/books/accounts");
    const rent = (accounts.body ?? []).find((a: any) => a.code === "6100");
    const stamp = Date.now();
    const contact = async (name: string, type: string) =>
      (await api(pm, "/api/books/contacts", { method: "POST", body: JSON.stringify({ name: `${name} ${stamp}`, type }) })).body?.id;
    const invoice = await api(admin, "/api/books/invoices", {
      method: "POST",
      body: JSON.stringify({
        contactId: await contact("HTTP VAT customer", "CUSTOMER"),
        issueDate: day,
        lines: [{ name: "Consultation", unit: "day", quantity: "1", unitPrice: "1000.00", vatCode: "S20" }],
        approve: true,
      }),
    });
    check("an invoice with VAT is raised", invoice.status === 201, `got ${invoice.status} ${JSON.stringify(invoice.body)}`);
    const bill = await api(admin, "/api/books/bills", {
      method: "POST",
      body: JSON.stringify({
        contactId: await contact("HTTP VAT supplier", "SUPPLIER"),
        supplierReference: `VAT-${stamp}`,
        issueDate: day,
        lines: [{ description: "Office", name: "Office", quantity: "1", unitPrice: "200.00", accountId: rent?.id, vatCode: "S20" }],
        approve: true,
      }),
    });
    check("a bill with VAT is entered", bill.status === 201, `got ${bill.status} ${JSON.stringify(bill.body)}`);

    const after = await api(pm, preview);
    const moved = (box: number) => after.body?.boxes?.[`box${box}`] - before.body?.boxes?.[`box${box}`];
    check("the preview picks up both: boxes 1 and 4 in pence, 6 and 7 in pounds",
      moved(1) === 20000 && moved(4) === 4000 && moved(5) === 16000 && moved(6) === 1000 && moved(7) === 200,
      JSON.stringify({ before: before.body?.boxes, after: after.body?.boxes }));

    const noPeriod = await api(pm, `${base}/preview`);
    check("a preview needs a period", noPeriod.status === 400, `got ${noPeriod.status}`);
    const backwards = await api(pm, `${base}/preview?from=${nextDay(day)}&to=${day}`);
    check("a period cannot start after it ends", backwards.status === 400, `got ${backwards.status}`);

    const csv = await fetch(`${BASE}${preview}&format=csv`, { headers: { cookie: pm } });
    const csvText = await csv.text();
    check("PM can download the preview as CSV",
      csv.status === 200 &&
        (csv.headers.get("content-type") ?? "").includes("text/csv") &&
        (csv.headers.get("content-disposition") ?? "").includes(`VAT-return-${day}-to-${day}.csv`) &&
        csvText.includes("Not filed (preview)"),
      `got ${csv.status} ${csv.headers.get("content-disposition")}`);

    const good = { from: day, to: day, reference: "HTTP check", expected: after.body?.boxes };
    const pmFile = await file(pm, good);
    check("PM cannot file a return", pmFile.status === 403, `got ${pmFile.status}`);
    const invalid = await file(admin, { from: day, to: day });
    check("filing without the figures seen is refused", invalid.status === 400, `got ${invalid.status}`);
    const future = await file(admin, { ...good, to: "2999-01-01" });
    check("a period that has not ended cannot be filed",
      future.status === 422 && future.body?.code === "PERIOD_NOT_ENDED", `got ${future.status} ${future.body?.code}`);
    const stale = await file(admin, { ...good, expected: before.body?.boxes });
    check("figures that have moved since are refused",
      stale.status === 409 && stale.body?.code === "STALE_FIGURES", `got ${stale.status} ${stale.body?.code}`);

    const filed = await file(admin, good);
    check("Admin can file the return", filed.status === 201 && typeof filed.body?.id === "string",
      `got ${filed.status} ${JSON.stringify(filed.body?.error)}`);
    const again = await file(admin, good);
    check("the same period cannot be filed twice",
      again.status === 409 && again.body?.code === "ALREADY_FILED", `got ${again.status} ${again.body?.code}`);

    const one = `${base}/${filed.body?.id}`;
    const opened = await api(pm, one);
    check("PM can open the filed return, with the boxes as filed",
      opened.status === 200 && JSON.stringify(opened.body?.boxes) === JSON.stringify(after.body?.boxes),
      `got ${opened.status}`);
    const filedCsv = await fetch(`${BASE}${one}?format=csv`, { headers: { cookie: pm } });
    check("PM can download the filed return as CSV",
      filedCsv.status === 200 && (await filedCsv.text()).includes("HTTP check"), `got ${filedCsv.status}`);
    for (const [who, jar, status] of [["Signed-out caller", "", 401], ["Contributor", contributor, 403]] as const) {
      const res = await api(jar, one);
      check(`${who} cannot open the filed return`, res.status === status, `got ${res.status}`);
    }
    const missing = await api(pm, `${base}/no-such-return`);
    check("an unknown return is not found", missing.status === 404, `got ${missing.status}`);
  } finally {
    const off = await register(false);
    check("VAT registration is put back off for the later checks", off.status === 200, `got ${off.status}`);
  }
}

/**
 * The share register routes (/api/company/…): who may read and write, and that a broken
 * rule comes back as a useful status and code rather than a 500. Names carry the run
 * stamp because classes are unique and events can never be removed.
 */
async function checkShareRegister({ pm, contributor }: { pm: Jar; contributor: Jar }) {
  const stamp = Date.now();
  const base = "/api/company";
  const body = (value: object) => ({ method: "POST", body: JSON.stringify(value) });

  const reads = ["share-classes", "share-members", "share-events", "share-register"];
  for (const [who, jar, status] of [["Signed-out caller", "", 401], ["Contributor", contributor, 403]] as const) {
    for (const r of reads) {
      const res = await api(jar, `${base}/${r}`);
      check(`${who} cannot read ${r}`, res.status === status, `got ${res.status}`);
    }
    for (const [what, path, payload] of [
      ["create a class", "share-classes", { name: `C ${stamp}`, nominalValue: "1", rights: "r" }],
      ["create a member", "share-members", { kind: "INDIVIDUAL", name: "N", address: "A" }],
      ["record an event", "share-events", { kind: "TRANSFER", date: "2026-01-01", classId: "x", fromMemberId: "a", toMemberId: "b", shares: 1 }],
    ] as const) {
      const res = await api(jar, `${base}/${path}`, body(payload));
      check(`${who} cannot ${what}`, res.status === status, `got ${res.status}`);
    }
    const patch = await api(jar, `${base}/share-classes/none`, { method: "PATCH", body: JSON.stringify({ rights: "x" }) });
    check(`${who} cannot change a class`, patch.status === status, `got ${patch.status}`);
  }

  const bad = await api(pm, `${base}/share-classes`, body({ name: "", nominalValue: "0.0000001", rights: "" }));
  check("a malformed class is a 400", bad.status === 400, `got ${bad.status}`);

  const cls = await api(pm, `${base}/share-classes`, body({ name: `Ordinary ${stamp}`, nominalValue: "0.0001", rights: "One vote" }));
  check("PM creates a class", cls.status === 201 && cls.body?.nominalValue === "0.0001", `got ${cls.status}`);
  const dupe = await api(pm, `${base}/share-classes`, body({ name: ` ordinary ${stamp}`, nominalValue: "1", rights: "r" }));
  check("a duplicate class name is a 409", dupe.status === 409 && dupe.body?.code === "DUPLICATE_CLASS", `got ${dupe.status}`);

  const alice = await api(pm, `${base}/share-members`, body({ kind: "INDIVIDUAL", name: `Alice ${stamp}`, address: "1 High Street" }));
  const bob = await api(pm, `${base}/share-members`, body({ kind: "INDIVIDUAL", name: `Bob ${stamp}`, address: "2 High Street" }));
  check("PM creates members", alice.status === 201 && bob.status === 201, `got ${alice.status}/${bob.status}`);

  const accounts = await api(pm, "/api/books/accounts");
  const bank = (accounts.body as any[]).find((a) => a.code === "1200");
  const allot = await api(pm, `${base}/share-events`, body({
    kind: "ALLOTMENT", date: "2026-01-05", classId: cls.body.id, memberId: alice.body.id, shares: 1000,
    pricePerShare: "1.5", unpaidPerShare: "0", consideration: "CASH", bankAccountId: bank.id, authority: "Board minute 1",
  }));
  check("PM allots shares and the ledger is posted", allot.status === 201 && allot.body?.journalId && /^\d+$/.test(allot.body?.seq), `got ${allot.status} ${JSON.stringify(allot.body)}`);
  const noBank = await api(pm, `${base}/share-events`, body({
    kind: "ALLOTMENT", date: "2026-01-06", classId: cls.body.id, memberId: alice.body.id, shares: 1,
    pricePerShare: "1", unpaidPerShare: "0", consideration: "CASH",
  }));
  check("money paid with no bank account is a 422", noBank.status === 422 && noBank.body?.code === "BANK_REQUIRED", `got ${noBank.status}`);

  const over = await api(pm, `${base}/share-events`, body({
    kind: "TRANSFER", date: "2026-02-01", classId: cls.body.id, fromMemberId: alice.body.id, toMemberId: bob.body.id, shares: 1001,
  }));
  check("a transfer over the holding is a 422", over.status === 422 && over.body?.code === "INSUFFICIENT_SHARES", `got ${over.status}`);
  const ok = await api(pm, `${base}/share-events`, body({
    kind: "TRANSFER", date: "2026-02-01", classId: cls.body.id, fromMemberId: alice.body.id, toMemberId: bob.body.id, shares: 400,
  }));
  check("PM transfers shares", ok.status === 201, `got ${ok.status}`);
  const unknown = await api(pm, `${base}/share-events`, body({ kind: "MERGER", date: "2026-02-01" }));
  check("an unknown event kind is a 400", unknown.status === 400, `got ${unknown.status}`);

  const reg = await api(pm, `${base}/share-register?asAt=2026-12-31`);
  const row = reg.body?.statement?.classes?.find((c: any) => c.classId === cls.body.id);
  check("the statement of capital: 1,000 shares, £0.10 nominal", row?.shares === 1000 && row?.aggregateNominalPence === 10, JSON.stringify(row));
  const held = (id: string) => reg.body?.members?.filter((m: any) => m.memberId === id).reduce((n: number, m: any) => n + m.shares, 0);
  check("the register of members follows the transfer", held(alice.body.id) === 600 && held(bob.body.id) === 400, `${held(alice.body.id)}/${held(bob.body.id)}`);
  const early = await api(pm, `${base}/share-register?asAt=2026-01-31`);
  check("it can be read as at an earlier date", early.body?.members?.filter((m: any) => m.memberId === bob.body.id).length === 0);
  const badDate = await api(pm, `${base}/share-register?asAt=nope`);
  check("a bad date is a 400", badDate.status === 400, `got ${badDate.status}`);

  const events = await api(pm, `${base}/share-events?classId=${cls.body.id}`);
  check("the event list is newest first", events.status === 200 && events.body?.total === 2 && events.body?.events?.[0]?.kind === "TRANSFER", `got ${events.status}`);

  const fixed = await api(pm, `${base}/share-classes/${cls.body.id}`, { method: "PATCH", body: JSON.stringify({ nominalValue: "0.01" }) });
  check("a class with shares cannot change its nominal value (409)", fixed.status === 409 && fixed.body?.code === "NOMINAL_FIXED", `got ${fixed.status}`);
  const rights = await api(pm, `${base}/share-classes/${cls.body.id}`, { method: "PATCH", body: JSON.stringify({ rights: "One vote; equal dividends" }) });
  check("its rights can still be edited, and nothing else moves", rights.status === 200 && rights.body?.nominalValue === "0.0001" && rights.body?.archived === false, `got ${rights.status}`);

  // A subdivision: one £1 share into a hundred of 1p, read either side of the day.
  const one = await api(pm, `${base}/share-classes`, body({ name: `Split ${stamp}`, nominalValue: "1.00", rights: "One vote" }));
  await api(pm, `${base}/share-events`, body({ kind: "ALLOTMENT", date: "2023-10-06", classId: one.body.id, memberId: alice.body.id, shares: 1, pricePerShare: "1.00", unpaidPerShare: "0", consideration: "CASH", postToLedger: false }));
  const split = { kind: "SUBDIVISION", date: "2026-02-28", classId: one.body.id, sharesBefore: 1, nominalBefore: "1.00", sharesAfter: 100, nominalAfter: "0.01", authority: "Written resolution 1" };
  const named = await api(pm, `${base}/share-events`, body({ ...split, memberId: alice.body.id }));
  check("a subdivision that names a member is a 400", named.status === 400, `got ${named.status}`);
  const uneven = await api(pm, `${base}/share-events`, body({ ...split, nominalAfter: "0.02" }));
  check("a subdivision that changes the aggregate nominal is a 422", uneven.status === 422 && uneven.body?.code === "AGGREGATE_CHANGED", `got ${uneven.status}`);
  const divided = await api(pm, `${base}/share-events`, body(split));
  check("PM records a subdivision", divided.status === 201 && divided.body?.shares === 100 && divided.body?.sharesBefore === 1 && divided.body?.nominalAfter === "0.01", `got ${divided.status} ${JSON.stringify(divided.body)}`);
  for (const [day, shares, nominal] of [["2026-02-27", 1, "1"], ["2026-03-01", 100, "0.01"]] as const) {
    const r = await api(pm, `${base}/share-register?asAt=${day}`);
    const c = r.body?.statement?.classes?.find((x: any) => x.classId === one.body.id);
    check(`as at ${day}: ${shares} at £${nominal}, £1.00 in all`, c?.shares === shares && c?.nominalPerShare === nominal && c?.aggregateNominalPence === 100, JSON.stringify(c));
  }
  const gone = await api(pm, `${base}/share-members/none`, { method: "PATCH", body: JSON.stringify({ name: "x" }) });
  check("an unknown member is a 404", gone.status === 404, `got ${gone.status}`);
}

async function main() {
  console.log(`\nChecking ${BASE}`);

  const [pm, admin, contributor] = await Promise.all([
    login("books-pm@example.test"),
    login("books-admin@example.test"),
    login("books-contributor@example.test"),
  ]);

  console.log("\nAccess control");
  const anon = await api("", "/api/books/accounts");
  check("unauthenticated request is refused", anon.status === 401, `got ${anon.status}`);

  const contribList = await api(contributor, "/api/books/accounts");
  check("Contributor cannot read the books", contribList.status === 403, `got ${contribList.status}`);

  const contribSync = await api(contributor, "/api/funding/cash-flow", { method: "POST" });
  check("Contributor cannot rebuild the cash ledger", contribSync.status === 403, `got ${contribSync.status}`);

  const accounts = await api(pm, "/api/books/accounts");
  check("PM can read the chart of accounts", accounts.status === 200, `got ${accounts.status}`);
  const systemCount = (accounts.body ?? []).filter((a: any) => a.isSystem).length;
  check("the seeded chart is present", Array.isArray(accounts.body) && systemCount === 18,
    `got ${systemCount} system accounts of ${Array.isArray(accounts.body) ? accounts.body.length : "non-array"}`);

  const byCode = new Map<string, any>((accounts.body ?? []).map((a: any) => [a.code, a]));

  // Archived accounts are hidden from the default listing but still hold their
  // code, so a re-run must look at the whole chart to find a free one.
  const allAccounts = await api(pm, "/api/books/accounts?archived=true");
  const taken = new Set<string>((allAccounts.body ?? []).map((a: any) => a.code));
  const freeCode = (() => {
    for (let n = 6150; n <= 6999; n++) {
      if (!taken.has(String(n))) return String(n);
    }
    throw new Error("No free expense account code for the check");
  })();
  const bank = byCode.get("1200");
  const grant = byCode.get("4900");
  const rent = byCode.get("6100");

  const contribPost = await api(contributor, "/api/books/journals", {
    method: "POST",
    body: journal("2026-05-10", "Nope", [
      { accountId: bank.id, debit: "10.00" },
      { accountId: grant.id, credit: "10.00" },
    ]),
  });
  check("Contributor cannot post a journal", contribPost.status === 403, `got ${contribPost.status}`);

  console.log("\nDrafts and posting");
  // Measured as a delta: this database may already hold postings from the
  // other checks, so an absolute balance would be meaningless here.
  const bankBefore = await api(pm, `/api/books/reports/account-ledger?accountId=${bank.id}`);

  const draft = await api(pm, "/api/books/journals", {
    method: "POST",
    body: journal("2026-05-10", "Draft grant receipt", [
      { accountId: bank.id, debit: "500.00" },
      { accountId: grant.id, credit: "499.00" },
    ]),
  });
  check("an unbalanced draft can be saved", draft.status === 201 && draft.body.status === "DRAFT",
    `got ${draft.status}`);
  check("a draft has no number", draft.body?.number === null);
  check("amounts come back in pence", draft.body?.lines?.[0]?.debit === 50000,
    `got ${draft.body?.lines?.[0]?.debit}`);

  const badPost = await api(pm, `/api/books/journals/${draft.body.id}/post`, { method: "POST" });
  check("posting an unbalanced journal is refused", badPost.status === 422, `got ${badPost.status}`);
  check("the refusal names the problem",
    badPost.body?.problems?.some((p: any) => p.code === "UNBALANCED"),
    JSON.stringify(badPost.body?.problems));

  const fixed = await api(pm, `/api/books/journals/${draft.body.id}`, {
    method: "PUT",
    body: journal("2026-05-10", "Grant receipt", [
      { accountId: bank.id, debit: "500.00" },
      { accountId: grant.id, credit: "500.00" },
    ]),
  });
  check("a draft can be corrected", fixed.status === 200, `got ${fixed.status}`);

  const posted = await api(pm, `/api/books/journals/${draft.body.id}/post`, { method: "POST" });
  check("a balanced journal posts", posted.status === 200 && posted.body.status === "POSTED",
    `got ${posted.status}`);
  check("posting allocates a number", typeof posted.body?.number === "number", `got ${posted.body?.number}`);

  const repost = await api(pm, `/api/books/journals/${draft.body.id}/post`, { method: "POST" });
  check("a posted journal cannot be posted twice", repost.status === 409, `got ${repost.status}`);

  // An accrual saved as a draft, then posted: the reversal comes with it. The refusal names the year end.
  const accrual = (date: string, extra: object) => ({
    method: "POST",
    body: JSON.stringify({ date, memo: "Audit fee accrued", lines: [{ accountId: rent.id, debit: "7.00" }, { accountId: byCode.get("2150").id, credit: "7.00" }], ...extra }),
  });
  const midYear = await api(pm, "/api/books/journals", accrual("2062-06-15", { autoReverse: true, post: true }));
  check("an auto-reversing journal off the year end is refused", midYear.status === 422 && midYear.body?.problems?.[0]?.code === "NOT_YEAR_END", JSON.stringify(midYear.body));
  const accrued = await api(pm, "/api/books/journals", accrual(/\d{4}-\d{2}-\d{2}/.exec(midYear.body?.problems?.[0]?.message ?? "")?.[0] ?? "", { autoReverse: true }));
  check("one can be saved as a draft", accrued.status === 201 && accrued.body?.sourceType === "ADJUSTMENT" && !accrued.body?.reversedBy, JSON.stringify(accrued.body));
  const accruedPosted = await api(pm, `/api/books/journals/${accrued.body?.id}/post`, { method: "POST" });
  check("posting the draft posts its reversal", accruedPosted.status === 200 && accruedPosted.body?.reversedBy?.number === accruedPosted.body?.number + 1, JSON.stringify(accruedPosted.body));

  const editPosted = await api(pm, `/api/books/journals/${draft.body.id}`, {
    method: "PUT",
    body: journal("2026-05-10", "Tampering", [
      { accountId: bank.id, debit: "1.00" },
      { accountId: grant.id, credit: "1.00" },
    ]),
  });
  check("a posted journal cannot be edited", editPosted.status === 409, `got ${editPosted.status}`);

  const deletePosted = await api(pm, `/api/books/journals/${draft.body.id}`, { method: "DELETE" });
  check("a posted journal cannot be deleted", deletePosted.status === 409, `got ${deletePosted.status}`);

  const badAmount = await api(pm, "/api/books/journals", {
    method: "POST",
    body: journal("2026-05-10", "Bad amount", [
      { accountId: bank.id, debit: "1,000" },
      { accountId: grant.id, credit: "1000" },
    ]),
  });
  check("an unparseable amount is reported against its line",
    badAmount.status === 422 && badAmount.body?.problems?.[0]?.line === 1,
    JSON.stringify(badAmount.body?.problems));

  console.log("\nForeign currency");
  const cost = (over = {}) => JSON.stringify({
    date: "2026-05-12", accountId: rent.id, currency: "NGN", amount: "1000000", exchangeRate: "2000",
    rateSource: "Bank receipt", description: "Paid in naira", ...over,
  });
  const personal = (cookie: string, over = {}) => api(cookie, "/api/books/personal-costs", { method: "POST", body: cost(over) });
  const anonCost = await personal("");
  check("a personal cost needs a session", anonCost.status === 401, `got ${anonCost.status}`);
  const contribCost = await personal(contributor);
  check("Contributor cannot post one", contribCost.status === 403, `got ${contribCost.status}`);
  const contribRate = await api(contributor, "/api/books/exchange-rates?currency=NGN&date=2026-05-12");
  check("Contributor cannot read rates", contribRate.status === 403, `got ${contribRate.status}`);
  const paid = await personal(pm);
  check("PM can post one", paid.status === 201 && typeof paid.body?.number === "number", `got ${paid.status}`);
  const paidEntry = await api(pm, `/api/books/journals/${paid.body?.id}`);
  const [costLine, loanLine] = paidEntry.body?.lines ?? [];
  check("it is sterling, with the naira beside it",
    costLine?.debit === 50000 && costLine?.currency === "NGN" && costLine?.currencyAmount === 100000000 &&
      costLine?.exchangeRate === "2000" && loanLine?.credit === 50000 && loanLine?.accountCode === "2400" && loanLine?.currency === null,
    JSON.stringify(paidEntry.body?.lines));
  const rate = await api(pm, "/api/books/exchange-rates?currency=NGN&date=2026-05-20");
  check("its rate is offered next time", rate.body?.rate?.rate === "2000" && rate.body?.rate?.date === "2026-05-12", JSON.stringify(rate.body));
  const noRate = await personal(pm, { exchangeRate: null });
  check("a foreign cost with no rate is refused", noRate.status === 400, `got ${noRate.status}`);
  const badRate = await personal(pm, { exchangeRate: "2,000" });
  check("an unreadable rate is a 422", badRate.status === 422 && badRate.body?.code === "INVALID_RATE", `got ${badRate.status}`);
  const yen = await personal(pm, { currency: "JPY" });
  check("an unsupported currency is refused", yen.status === 400, `got ${yen.status}`);
  const mismatch = await api(pm, "/api/books/journals", {
    method: "POST",
    body: journal("2026-05-12", "Naira as pounds", [
      { accountId: rent.id, debit: "1000000", currency: "NGN", currencyAmount: "1000000", exchangeRate: "2000" } as any,
      { accountId: bank.id, credit: "1000000" },
    ]),
  });
  check("naira entered as pounds is refused",
    mismatch.status === 422 && mismatch.body?.problems?.[0]?.code === "RATE_MISMATCH", `got ${mismatch.status}`);
  // Leave the accounts as they were for the report checks below.
  const undo = await api(pm, `/api/books/journals/${paid.body?.id}/reverse`, { method: "POST", body: JSON.stringify({ date: "2026-05-12" }) });
  check("and it reverses, naira included", undo.status === 201 && undo.body?.lines?.[0]?.currencyAmount === -100000000, `got ${undo.status}`);

  console.log("\nReversal");
  const reversal = await api(pm, `/api/books/journals/${draft.body.id}/reverse`, {
    method: "POST",
    body: JSON.stringify({ date: "2026-05-20" }),
  });
  check("a posted journal can be reversed", reversal.status === 201, `got ${reversal.status}`);
  check("the reversal mirrors the original", reversal.body?.lines?.[0]?.credit === 50000,
    `got ${JSON.stringify(reversal.body?.lines?.[0])}`);

  const reReverse = await api(pm, `/api/books/journals/${draft.body.id}/reverse`, {
    method: "POST",
    body: JSON.stringify({ date: "2026-05-21" }),
  });
  check("a journal cannot be reversed twice", reReverse.status === 409, `got ${reReverse.status}`);

  console.log("\nReports");
  const tb = await api(pm, "/api/books/reports/trial-balance?asAt=2026-12-31");
  check("trial balance is returned and balances", tb.status === 200 && tb.body?.balanced === true,
    `got ${tb.status} balanced=${tb.body?.balanced}`);
  check("the journal and its reversal cancel out",
    !tb.body?.rows?.some((r: any) => r.code === "4900"),
    JSON.stringify(tb.body?.rows?.find((r: any) => r.code === "4900")));

  const ledger = await api(pm, `/api/books/reports/account-ledger?accountId=${bank.id}`);
  check("account ledger is returned", ledger.status === 200 && Array.isArray(ledger.body?.rows),
    `got ${ledger.status}`);
  check(
    "the bank balance returns to where it started after the reversal",
    ledger.body?.closingBalance === bankBefore.body?.closingBalance,
    `moved from ${bankBefore.body?.closingBalance} to ${ledger.body?.closingBalance}`
  );

  console.log("\nChart of accounts");
  const created = await api(pm, "/api/books/accounts", {
    method: "POST",
    body: JSON.stringify({ code: freeCode, name: "Workshop hire", type: "EXPENSE" }),
  });
  check("PM can add an account", created.status === 201, `got ${created.status} ${JSON.stringify(created.body)}`);

  const duplicate = await api(pm, "/api/books/accounts", {
    method: "POST",
    body: JSON.stringify({ code: freeCode, name: "Duplicate", type: "EXPENSE" }),
  });
  check("a duplicate code is refused", duplicate.status === 409, `got ${duplicate.status}`);

  const wrongRange = await api(pm, "/api/books/accounts", {
    method: "POST",
    body: JSON.stringify({ code: "4500", name: "Wrong range", type: "EXPENSE" }),
  });
  check("a code outside the type's range is refused", wrongRange.status === 422, `got ${wrongRange.status}`);

  const renamed = await api(pm, `/api/books/accounts/${created.body.id}`, {
    method: "PATCH",
    body: JSON.stringify({ name: "Workshop and venue hire" }),
  });
  check("PM can rename an account", renamed.status === 200, `got ${renamed.status}`);

  const pmArchive = await api(pm, `/api/books/accounts/${created.body.id}`, {
    method: "PATCH",
    body: JSON.stringify({ isArchived: true }),
  });
  check("PM cannot archive an account", pmArchive.status === 403, `got ${pmArchive.status}`);

  const adminArchive = await api(admin, `/api/books/accounts/${created.body.id}`, {
    method: "PATCH",
    body: JSON.stringify({ isArchived: true }),
  });
  check("Admin can archive an account", adminArchive.status === 200, `got ${adminArchive.status}`);

  const systemEdit = await api(admin, `/api/books/accounts/${bank.id}`, {
    method: "PATCH",
    body: JSON.stringify({ code: "1299" }),
  });
  check("a system account cannot be recoded", systemEdit.status === 409, `got ${systemEdit.status}`);

  const usedDelete = await api(admin, `/api/books/accounts/${grant.id}`, { method: "DELETE" });
  check("an account with postings cannot be deleted", usedDelete.status === 409, `got ${usedDelete.status}`);

  // Also leaves the chart as we found it, so the check can be re-run.
  const cleanup = await api(admin, `/api/books/accounts/${created.body?.id}`, { method: "DELETE" });
  check("an unused account can be deleted", cleanup.status === 200, `got ${cleanup.status}`);

  console.log("\nSettings and the lock date");
  const pmSettings = await api(pm, "/api/books/settings", {
    method: "PUT",
    body: JSON.stringify({ legalName: "Nope Ltd" }),
  });
  check("PM cannot change company settings", pmSettings.status === 403, `got ${pmSettings.status}`);

  const adminSettings = await api(admin, "/api/books/settings", {
    method: "PUT",
    body: JSON.stringify({ legalName: "Example Holdings Ltd", yearStartMonth: 4, yearStartDay: 1 }),
  });
  check("Admin can change company settings", adminSettings.status === 200, `got ${adminSettings.status}`);
  check("settings report the current financial year",
    adminSettings.body?.currentFinancialYear?.start?.endsWith("-04-01"),
    JSON.stringify(adminSettings.body?.currentFinancialYear));

  const lock = await api(admin, "/api/books/settings/lock-date", {
    method: "PUT",
    body: JSON.stringify({ lockDate: "2026-06-30" }),
  });
  check("Admin can lock the books", lock.status === 200, `got ${lock.status}`);

  const lockedPost = await api(pm, "/api/books/journals", {
    method: "POST",
    body: journal(
      "2026-06-30",
      "Inside the locked period",
      [
        { accountId: rent.id, debit: "20.00" },
        { accountId: bank.id, credit: "20.00" },
      ],
      true
    ),
  });
  check("posting inside the locked period is refused", lockedPost.status === 422, `got ${lockedPost.status}`);
  check("the refusal says the books are locked",
    lockedPost.body?.problems?.some((p: any) => p.code === "LOCKED_PERIOD"),
    JSON.stringify(lockedPost.body?.problems));

  const afterLock = await api(pm, "/api/books/journals", {
    method: "POST",
    body: journal(
      "2026-07-01",
      "After the lock date",
      [
        { accountId: rent.id, debit: "20.00" },
        { accountId: bank.id, credit: "20.00" },
      ],
      true
    ),
  });
  check("posting after the lock date is allowed", afterLock.status === 201, `got ${afterLock.status}`);

  const unlockNoReason = await api(admin, "/api/books/settings/lock-date", {
    method: "PUT",
    body: JSON.stringify({ lockDate: null }),
  });
  check("unlocking without a reason is refused", unlockNoReason.status === 422, `got ${unlockNoReason.status}`);

  const pmUnlock = await api(pm, "/api/books/settings/lock-date", {
    method: "PUT",
    body: JSON.stringify({ lockDate: null, reason: "PM should not be able to do this" }),
  });
  check("PM cannot re-open a locked period", pmUnlock.status === 403, `got ${pmUnlock.status}`);

  const unlock = await api(admin, "/api/books/settings/lock-date", {
    method: "PUT",
    body: JSON.stringify({ lockDate: null, reason: "Adjustment requested by the accountant" }),
  });
  check("Admin can re-open with a reason", unlock.status === 200, `got ${unlock.status}`);

  console.log("\nCredit notes");
  const customer = await api(pm, "/api/books/contacts", {
    method: "POST",
    body: JSON.stringify({ name: `HTTP credit check ${Date.now()}` }),
  });
  const invoice = await api(admin, "/api/books/invoices", {
    method: "POST",
    body: JSON.stringify({
      contactId: customer.body?.id,
      issueDate: "2026-07-01",
      lines: [{ name: "BI Consultation", unit: "day", quantity: "2.5", unitPrice: "500.00" }],
      approve: true,
    }),
  });
  check("an invoice to credit is raised", invoice.status === 201, `got ${invoice.status}`);

  const contribCredits = await api(contributor, "/api/books/credit-notes");
  check("Contributor cannot read credit notes", contribCredits.status === 403, `got ${contribCredits.status}`);

  const creditBody = (approve: boolean) =>
    JSON.stringify({
      contactId: customer.body?.id,
      invoiceId: invoice.body?.id,
      issueDate: "2026-07-02",
      lines: [{ name: "BI Consultation", unit: "day", quantity: "0.5", unitPrice: "500.00" }],
      approve,
    });
  const pmApproveOnCreate = await api(pm, "/api/books/credit-notes", { method: "POST", body: creditBody(true) });
  check("PM cannot raise a credit note already approved", pmApproveOnCreate.status === 403,
    `got ${pmApproveOnCreate.status}`);
  const credit = await api(pm, "/api/books/credit-notes", { method: "POST", body: creditBody(false) });
  check("PM can draft a credit note", credit.status === 201 && credit.body?.number === null,
    `got ${credit.status}`);

  const pmApprove = await api(pm, `/api/books/credit-notes/${credit.body?.id}/approve`, { method: "POST" });
  check("PM cannot approve it", pmApprove.status === 403, `got ${pmApprove.status}`);
  const approved = await api(admin, `/api/books/credit-notes/${credit.body?.id}/approve`, { method: "POST" });
  check("Admin approval numbers it from the CN sequence", /^CN\d+$/.test(approved.body?.number ?? ""),
    JSON.stringify(approved.body?.number));
  check("approval applies it to the invoice", approved.body?.allocated === 25000,
    JSON.stringify(approved.body?.allocations));

  const credited = await api(pm, `/api/books/invoices/${invoice.body?.id}`);
  check("the invoice shows £1,000.00 still due", credited.body?.amountDue === 100000 &&
    credited.body?.status === "PART_PAID", `${credited.body?.status} ${credited.body?.amountDue}`);

  const voidCredited = await api(admin, `/api/books/invoices/${invoice.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason: "Should be refused" }),
  });
  check("a credited invoice cannot be voided", voidCredited.status === 409 && voidCredited.body?.code === "CREDITED",
    `got ${voidCredited.status} ${voidCredited.body?.code}`);

  const pdf = await fetch(`${BASE}/api/books/credit-notes/${credit.body?.id}/pdf`, { headers: { cookie: pm } });
  check("the credit note prints as a PDF", pdf.status === 200 &&
    (pdf.headers.get("content-type") ?? "").includes("application/pdf"), `got ${pdf.status}`);

  const pmVoid = await api(pm, `/api/books/credit-notes/${credit.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason: "PM should not be able to do this" }),
  });
  check("PM cannot void a credit note", pmVoid.status === 403, `got ${pmVoid.status}`);
  const voidNoReason = await api(admin, `/api/books/credit-notes/${credit.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  check("voiding without a reason is refused", voidNoReason.status === 400, `got ${voidNoReason.status}`);
  const voided = await api(admin, `/api/books/credit-notes/${credit.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason: "HTTP check" }),
  });
  check("Admin can void it with a reason", voided.status === 200 && voided.body?.status === "VOID",
    `got ${voided.status}`);

  const released = await api(pm, `/api/books/invoices/${invoice.body?.id}`);
  check("the invoice is owed in full again", released.body?.amountDue === 125000 &&
    released.body?.status === "APPROVED", `${released.body?.status} ${released.body?.amountDue}`);

  const allocateVoid = await api(admin, `/api/books/credit-notes/${credit.body?.id}/allocate`, {
    method: "POST",
    body: JSON.stringify({ invoiceId: invoice.body?.id }),
  });
  check("a void credit note cannot be allocated", allocateVoid.status === 409, `got ${allocateVoid.status}`);

  console.log("\nPayments");
  const contribPayments = await api(contributor, "/api/books/payments");
  check("Contributor cannot read payments", contribPayments.status === 403, `got ${contribPayments.status}`);

  const badPayment = await api(pm, "/api/books/payments", {
    method: "POST",
    body: JSON.stringify({ contactId: customer.body?.id, date: "2026-07-10", amount: "1,300.00" }),
  });
  check("an amount with a thousands comma is refused, not guessed", badPayment.status === 422 &&
    badPayment.body?.code === "INVALID_AMOUNT", `got ${badPayment.status} ${badPayment.body?.code}`);

  const received = await api(pm, "/api/books/payments", {
    method: "POST",
    body: JSON.stringify({
      contactId: customer.body?.id,
      date: "2026-07-10",
      amount: "1300.00",
      reference: "HTTP CHECK",
      allocations: [{ invoiceId: invoice.body?.id }],
    }),
  });
  check("PM can record a payment against the invoice", received.status === 201, `got ${received.status}`);
  check("the £50.00 overpayment is left unallocated", received.body?.remaining === 5000,
    JSON.stringify(received.body?.remaining));
  const paidInvoice = await api(pm, `/api/books/invoices/${invoice.body?.id}`);
  check("the invoice is paid", paidInvoice.body?.status === "PAID" && paidInvoice.body?.amountDue === 0,
    `${paidInvoice.body?.status} ${paidInvoice.body?.amountDue}`);

  const refundBody = JSON.stringify({ source: { paymentId: received.body?.id }, date: "2026-07-11" });
  const pmRefund = await api(pm, "/api/books/refunds", { method: "POST", body: refundBody });
  check("PM cannot pay money back out", pmRefund.status === 403, `got ${pmRefund.status}`);
  const refunded = await api(admin, "/api/books/refunds", { method: "POST", body: refundBody });
  check("Admin can refund the overpayment", refunded.status === 201 && refunded.body?.amount === 5000,
    `got ${refunded.status}`);

  const aged = await api(pm, "/api/books/reports/aged-debtors?asAt=2026-07-10");
  const agedRow = aged.body?.rows?.find((r: any) => r.contactId === customer.body?.id);
  check("aged debtors as at the payment day shows the £50.00 credit", agedRow?.unusedCredit === 5000,
    JSON.stringify(agedRow?.unusedCredit));
  const contribAged = await api(contributor, "/api/books/reports/aged-debtors");
  check("Contributor cannot read aged debtors", contribAged.status === 403, `got ${contribAged.status}`);

  const pmVoidPayment = await api(pm, `/api/books/payments/${received.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason: "PM should not be able to do this" }),
  });
  check("PM cannot void a payment", pmVoidPayment.status === 403, `got ${pmVoidPayment.status}`);
  const voidRefundFirst = await api(admin, `/api/books/payments/${received.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason: "HTTP check" }),
  });
  check("a refunded payment cannot be voided before its refund", voidRefundFirst.status === 409 &&
    voidRefundFirst.body?.code === "REFUNDED", `got ${voidRefundFirst.status} ${voidRefundFirst.body?.code}`);
  await api(admin, `/api/books/payments/${refunded.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason: "HTTP check" }),
  });
  const voidedPayment = await api(admin, `/api/books/payments/${received.body?.id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason: "HTTP check" }),
  });
  check("after the refund, the payment can be voided", voidedPayment.status === 200, `got ${voidedPayment.status}`);
  const reopened = await api(pm, `/api/books/invoices/${invoice.body?.id}`);
  check("and the invoice is owed again", reopened.body?.status === "APPROVED" && reopened.body?.amountDue === 125000,
    `${reopened.body?.status} ${reopened.body?.amountDue}`);

  console.log("\nBank statements");
  const contribBank = await api(contributor, "/api/books/bank-accounts");
  check("Contributor cannot see bank accounts", contribBank.status === 403, `got ${contribBank.status}`);

  const savings = byCode.get("1210");
  const pmBank = await api(pm, "/api/books/bank-accounts", {
    method: "POST",
    body: JSON.stringify({ name: "PM account", ledgerAccountId: savings?.id, sortCode: "30-99-50", accountNumber: "11112222" }),
  });
  check("PM cannot set up a bank account", pmBank.status === 403, `got ${pmBank.status}`);

  // Reuse this check's own account on a re-run; otherwise set one up on
  // whichever 12xx ledger account is still free.
  const banks = await api(admin, "/api/books/bank-accounts");
  let bankId: string | undefined = banks.body?.find?.((b: any) => b.accountNumberMasked === "••••2222")?.id;
  if (!bankId) {
    const used = new Set((banks.body ?? []).map((b: any) => b.ledgerAccountCode));
    const free = ["1200", "1210"].find((c) => !used.has(c));
    const created = await api(admin, "/api/books/bank-accounts", {
      method: "POST",
      body: JSON.stringify({ name: "HTTP Lloyds", ledgerAccountId: byCode.get(free ?? "")?.id, sortCode: "30-99-50", accountNumber: "11112222" }),
    });
    check("Admin can set up a bank account", created.status === 201, `got ${created.status}`);
    bankId = created.body?.id;
  }
  const listed = await api(pm, "/api/books/bank-accounts");
  const mine = listed.body?.find?.((b: any) => b.id === bankId);
  check("the account number goes out masked", typeof mine?.accountNumberMasked === "string" &&
    /^••••\d{4}$/.test(mine.accountNumberMasked) && !JSON.stringify(listed.body).includes("11112222"));

  const upload = async (jar: string, path: string, name: string, content: string) => {
    const body = new FormData();
    body.set("file", new File([content], name, { type: "text/csv" }));
    const res = await fetch(`${BASE}${path}`, {
      method: "POST",
      headers: { "X-Requested-By": "smartvie-pm", cookie: jar },
      body,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const statement = [
    "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
    `01/10/2026,FPI,'30-99-50,11112222,HTTP CHECK ${Date.now()},,10.00,10.00`,
  ].join("\r\n");
  const notCsv = await upload(pm, `/api/books/bank-accounts/${bankId}/statements/preview`, "statement.xlsx", statement);
  check("only a .csv upload is read", notCsv.status === 422 && notCsv.body?.code === "BAD_FILE", `got ${notCsv.status}`);
  const contribPreview = await upload(contributor, `/api/books/bank-accounts/${bankId}/statements/preview`, "s.csv", statement);
  check("Contributor cannot preview a statement", contribPreview.status === 403, `got ${contribPreview.status}`);
  const pmPreview = await upload(pm, `/api/books/bank-accounts/${bankId}/statements/preview`, "s.csv", statement);
  check("PM can preview one", pmPreview.status === 200 && pmPreview.body?.counts?.toImport === 1,
    `got ${pmPreview.status}`);
  check("the preview does not expose line fingerprints", pmPreview.body && !("fingerprints" in pmPreview.body));
  const imported = await upload(pm, `/api/books/bank-accounts/${bankId}/statements`, "s.csv", statement);
  check("PM can import it", imported.status === 201 && imported.body?.lineCount === 1, `got ${imported.status}`);
  const contribUndo = await api(contributor, `/api/books/statement-imports/${imported.body?.id}/undo`, { method: "POST" });
  check("Contributor cannot undo an import", contribUndo.status === 403, `got ${contribUndo.status}`);
  const undoneImport = await api(pm, `/api/books/statement-imports/${imported.body?.id}/undo`, { method: "POST" });
  check("PM can undo it", undoneImport.status === 200 && undoneImport.body?.status === "UNDONE",
    `got ${undoneImport.status}`);

  console.log("\nReconciliation");
  const contribRec = await api(contributor, `/api/books/bank-accounts/${bankId}/reconcile`);
  check("Contributor cannot see the reconcile screen's data", contribRec.status === 403, `got ${contribRec.status}`);
  const contribAuto = await api(contributor, `/api/books/bank-accounts/${bankId}/reconcile/auto`, { method: "POST" });
  check("Contributor cannot auto-reconcile", contribAuto.status === 403, `got ${contribAuto.status}`);
  const recView = await api(pm, `/api/books/bank-accounts/${bankId}/reconcile`);
  check("PM can read suggestions", recView.status === 200 && Array.isArray(recView.body?.suggestions),
    `got ${recView.status}`);
  const pmAuto = await api(pm, `/api/books/bank-accounts/${bankId}/reconcile/auto`, { method: "POST" });
  check("PM can auto-reconcile", pmAuto.status === 200 && typeof pmAuto.body?.matched === "number",
    `got ${pmAuto.status}`);
  const badMatch = await api(pm, `/api/books/bank-accounts/${bankId}/reconcile/match`, {
    method: "POST",
    body: JSON.stringify({ statementLineIds: [], journalLineIds: [] }),
  });
  check("a match with nothing in it is refused", badMatch.status === 400, `got ${badMatch.status}`);
  const contribUnmatch = await api(contributor, "/api/books/reconciliations/00000000-0000-0000-0000-000000000000", {
    method: "DELETE",
  });
  check("Contributor cannot unmatch", contribUnmatch.status === 403, `got ${contribUnmatch.status}`);

  console.log("\nForeign bank account");
  // A fresh account each run: what it is kept in, and its statements, stay with it.
  const chart = await api(admin, "/api/books/accounts");
  const codesInUse = new Set((chart.body ?? []).map((x: any) => x.code));
  const nairaCode = Array.from({ length: 80 }, (_, i) => String(1220 + i)).find((c) => !codesInUse.has(c));
  const nairaLedger = await api(admin, "/api/books/accounts", {
    method: "POST", body: JSON.stringify({ code: nairaCode, name: "Naira account", type: "ASSET" }),
  });
  const nubanDigits = String(Date.now()).slice(-10);
  const foreignAccount = (jar: string, over = {}) => api(jar, "/api/books/bank-accounts", {
    method: "POST",
    body: JSON.stringify({ name: "HTTP naira", ledgerAccountId: nairaLedger.body?.id, currency: "NGN", bankName: "Example Bank", accountNumber: nubanDigits, ...over }),
  });
  const pmNaira = await foreignAccount(pm);
  check("PM cannot set one up", pmNaira.status === 403, `got ${pmNaira.status}`);
  const shortNuban = await foreignAccount(admin, { accountNumber: "12345678" });
  check("an eight-digit NUBAN is refused", shortNuban.status === 400, `got ${shortNuban.status}`);
  const nairaBank = await foreignAccount(admin);
  check("Admin can", nairaBank.status === 201, `got ${nairaBank.status} ${JSON.stringify(nairaBank.body)}`);
  const nairaId = nairaBank.body?.id;
  const nairaListed = (await api(pm, "/api/books/bank-accounts")).body?.find?.((b: any) => b.id === nairaId);
  check("it is listed in naira, masked", nairaListed?.currency === "NGN" && nairaListed?.details === `Example Bank · ••••${nubanDigits.slice(-4)}`, JSON.stringify(nairaListed));
  const noNaira = await api(pm, "/api/books/journals", {
    method: "POST", body: journal("2026-10-01", "Pounds on naira", [{ accountId: nairaLedger.body?.id, debit: "5" }, { accountId: rent.id, credit: "5" }]),
  });
  check("a journal on it needs the naira", noNaira.status === 422 && noNaira.body?.problems?.[0]?.code === "ACCOUNT_CURRENCY", `got ${noNaira.status}`);

  const nairaFile = `Date,Narration,Out,In\n01/10/2026,HTTP IN ${Date.now()},,"20,000.00"\n02/10/2026,HTTP OUT ${Date.now()},"10,000.00",`;
  const unmapped = await upload(pm, `/api/books/bank-accounts/${nairaId}/statements/preview`, "n.csv", nairaFile);
  check("its columns are only suggested", unmapped.status === 200 && unmapped.body?.suggested === true, `got ${unmapped.status}`);
  const unseen = await upload(pm, `/api/books/bank-accounts/${nairaId}/statements`, "n.csv", nairaFile);
  check("and a suggestion is never imported unseen", unseen.status === 422 && unseen.body?.code === "BAD_COLUMNS", `got ${unseen.status}`);
  const mapped = new FormData();
  mapped.set("file", new File([nairaFile], "n.csv", { type: "text/csv" }));
  mapped.set("profile", JSON.stringify({ columns: { date: "Date", description: "Narration", debit: "Out", credit: "In" }, dateFormat: "DD/MM/YYYY", numberFormat: "UK" }));
  const nairaImport = await fetch(`${BASE}/api/books/bank-accounts/${nairaId}/statements`, { method: "POST", headers: { "X-Requested-By": "smartvie-pm", cookie: pm }, body: mapped });
  check("mapped, it imports", nairaImport.status === 201, `got ${nairaImport.status}`);

  const nairaView = await api(pm, `/api/books/bank-accounts/${nairaId}/reconcile`);
  const [nairaIn, nairaOut] = nairaView.body?.lines ?? [];
  const recPost = (jar: string, action: string, body: object) =>
    api(jar, `/api/books/bank-accounts/${nairaId}/reconcile/${action}`, { method: "POST", body: JSON.stringify(body) });
  const move = { statementLineId: nairaIn?.id, otherBankAccountId: bankId, otherAmount: "10.00" };
  const anonMove = await recPost("", "transfer", move);
  check("a transfer needs a session", anonMove.status === 401, `got ${anonMove.status}`);
  const contribMove = await recPost(contributor, "transfer", move);
  check("Contributor cannot record one", contribMove.status === 403, `got ${contribMove.status}`);
  const badMove = await recPost(pm, "transfer", { ...move, otherAmount: "£10" });
  check("an unreadable amount is refused", badMove.status === 422 && badMove.body?.code === "INVALID_AMOUNT", `got ${badMove.status}`);
  const moved = await recPost(pm, "transfer", move);
  check("PM can, and the rate is worked out", moved.status === 201 && moved.body?.exchangeRate === "2000", `got ${moved.status} ${JSON.stringify(moved.body)}`);
  const spend = { statementLineId: nairaOut?.id, accountId: rent.id };
  const rateless = await recPost(pm, "create", spend);
  check("posting a naira line needs a rate", rateless.status === 422 && rateless.body?.code === "RATE_NEEDED", `got ${rateless.status}`);
  const spent = await recPost(pm, "create", { ...spend, exchangeRate: "2000", rateSource: "Transfer" });
  const spentEntry = await api(pm, `/api/books/journals/${spent.body?.journalEntryId}`);
  check("with one, it posts in pounds", spent.status === 201 && spentEntry.body?.lines?.[0]?.debit === 500 && spentEntry.body?.lines?.[0]?.currencyAmount === 1000000, `got ${spent.status}`);
  const nairaPdf = await fetch(`${BASE}/api/books/bank-accounts/${nairaId}/reconciliation-report/pdf?asAt=2026-10-31&balance=10000`, { headers: { cookie: pm } });
  check("its reconciliation prints", nairaPdf.status === 200 && nairaPdf.headers.get("content-type") === "application/pdf", `got ${nairaPdf.status}`);
  const taggable = await api(pm, "/api/books/payments/statement-lines");
  check("its lines are not offered to customer payments", !JSON.stringify(taggable.body).includes("HTTP naira"));
  // The naira account now holds ₦10,000, in the books at £5.
  const nairaLedgerId = nairaLedger.body?.id;
  const own = await api(pm, `/api/books/reports/account-ledger?accountId=${nairaLedgerId}`);
  check("its ledger has the naira balance beside the pounds", own.body?.foreign?.currency === "NGN" && own.body.foreign.closingBalance === 1000000 && own.body.rows?.at(-1)?.currencyBalance === 1000000 && own.body.closingBalance === 500, JSON.stringify(own.body?.foreign));
  const ownCsv = await (await fetch(`${BASE}/api/books/reports/account-ledger/csv?accountId=${nairaLedgerId}`, { headers: { cookie: pm } })).text();
  check("and so does the CSV", ownCsv.includes("Rate per £1,Balance NGN") && ownCsv.trimEnd().endsWith(",10000.00"), ownCsv.slice(-200));
  const ownPdf = await fetch(`${BASE}/api/books/reports/account-ledger/pdf?accountId=${nairaLedgerId}`, { headers: { cookie: pm } });
  check("and it prints", ownPdf.status === 200 && ownPdf.headers.get("content-type") === "application/pdf", `got ${ownPdf.status}`);
  const restate = (jar: string, date: string, exchangeRate: string, over = {}) => api(jar, "/api/books/revaluations", {
    method: "POST", body: JSON.stringify({ date, rates: [{ currency: "NGN", exchangeRate, rateSource: "HTTP rate", ...over }] }),
  });
  const [anonRestate, contribRestate] = [await restate("", "2026-10-02", "1000"), await restate(contributor, "2026-10-02", "1000")];
  check("restating needs a session, and a role", anonRestate.status === 401 && contribRestate.status === 403, `got ${anonRestate.status} ${contribRestate.status}`);
  const unsourced = await restate(pm, "2026-10-02", "1000", { rateSource: " " });
  check("the rate needs a source", unsourced.status === 400, `got ${unsourced.status}`);
  const zeroRate = await restate(pm, "2026-10-02", "0");
  check("and cannot be zero", zeroRate.status === 422 && zeroRate.body?.code === "INVALID_RATE", `got ${zeroRate.status}`);
  const ahead = await restate(pm, "2099-10-31", "1000");
  check("a day to come is refused", ahead.status === 422 && ahead.body?.code === "INVALID_DATE", `got ${ahead.status}`);
  const restated = await restate(pm, "2026-10-02", "1000");
  check("PM restates it", restated.status === 201 && !!restated.body?.journal?.number && !!restated.body?.reversal?.number, `got ${restated.status} ${JSON.stringify(restated.body)}`);
  const restatedAgain = await restate(pm, "2026-10-02", "1000");
  check("and a second time posts nothing", restatedAgain.status === 200 && restatedAgain.body?.journal === null, `got ${restatedAgain.status}`);
  const [restatePage, contribPage] = await Promise.all([pm, contributor].map((cookie) => fetch(`${BASE}/books/bank/revaluation?date=2026-10-02`, { headers: { cookie }, redirect: "manual" })));
  // The redirect is streamed inside a 200, so what matters is that nothing came with it.
  const contribHtml = await contribPage.text();
  check("its page opens for PM only", (await restatePage.text()).includes("HTTP naira") && !contribHtml.includes("HTTP naira") && contribHtml.includes("NEXT_REDIRECT"), `got ${restatePage.status} ${contribPage.status}`);

  // Leave rent as the report checks expect it: unmatch, then reverse.
  await api(pm, `/api/books/reconciliations/${spent.body?.id}`, { method: "DELETE" });
  const spentBack = await api(pm, `/api/books/journals/${spent.body?.journalEntryId}/reverse`, { method: "POST", body: JSON.stringify({ date: "2026-10-02" }) });
  check("and it can be undone", spentBack.status === 201, `got ${spentBack.status}`);

  console.log("\nConnected companies");
  const companies = "/api/company/connected-companies";
  const companyBody = { name: `HTTP Overseas ${Date.now()}`, country: "Nigeria", relationship: "SUBSIDIARY", percentHeld: "100" };
  const postCompany = (jar: string, body: object) => api(jar, companies, { method: "POST", body: JSON.stringify(body) });
  const [anonCo, contribCo, contribAdd] = [await api("", companies), await api(contributor, companies), await postCompany(contributor, companyBody)];
  check("the list needs a session, and a role", anonCo.status === 401 && contribCo.status === 403 && contribAdd.status === 403, `got ${anonCo.status} ${contribCo.status} ${contribAdd.status}`);
  const noShare = await postCompany(pm, { ...companyBody, percentHeld: null });
  check("one we own needs a percentage", noShare.status === 422 && noShare.body?.code === "INVALID_PERCENT", `got ${noShare.status}`);
  const company = await postCompany(pm, companyBody);
  check("PM adds one", company.status === 201, `got ${company.status}`);
  const nextIn = new FormData();
  nextIn.set("file", new File([`Date,Narration,Out,In\n03/10/2026,${companyBody.name.toUpperCase()},"4,000.00",`], "c.csv", { type: "text/csv" }));
  nextIn.set("profile", mapped.get("profile")!);
  await fetch(`${BASE}/api/books/bank-accounts/${nairaId}/statements`, { method: "POST", headers: { "X-Requested-By": "smartvie-pm", cookie: pm }, body: nextIn });
  const seen = (await api(pm, `/api/books/bank-accounts/${nairaId}/reconcile`)).body?.lines?.find((l: { connectedCompany?: { id: string } }) => l.connectedCompany?.id === company.body?.id);
  check("a line naming it is spotted", Boolean(seen));
  const asCost = await recPost(pm, "create", { statementLineId: seen?.id, accountId: rent.id, exchangeRate: "2000", rateSource: "Transfer" });
  check("and not posted to a cost unasked", asCost.status === 409 && asCost.body?.code === "LOOKS_CONNECTED", `got ${asCost.status}`);
  const lend = { statementLineId: seen?.id, companyId: company.body?.id, kind: "LOAN_GIVEN", exchangeRate: "2000", rateSource: "Transfer" };
  const [anonLend, contribLend, oddLend] = [await recPost("", "connected", lend), await recPost(contributor, "connected", lend), await recPost(pm, "connected", { ...lend, kind: "GIFT" })];
  check("recording it needs a session, a role and a known kind", anonLend.status === 401 && contribLend.status === 403 && oddLend.status === 400, `got ${anonLend.status} ${contribLend.status} ${oddLend.status}`);
  const lent = await recPost(pm, "connected", lend);
  const owed = (await api(pm, companies)).body?.companies?.find((c: { id: string }) => c.id === company.body?.id);
  check("PM records a loan, and it is owed", lent.status === 201 && owed?.owedToUs === 200, `got ${lent.status} ${owed?.owedToUs}`);
  // The loan was paid in naira, so saying it was agreed in naira fits; dollars would not.
  const patchCo = (jar: string, loanCurrency: string) => api(jar, `${companies}/${company.body?.id}`, { method: "PATCH", body: JSON.stringify({ loanCurrency }) });
  const [oddCur, contribCur, wrongCur, rightCur] = [await patchCo(pm, "XYZ"), await patchCo(contributor, "NGN"), await patchCo(pm, "USD"), await patchCo(pm, "NGN")];
  check("its loan currency needs a role, a known one, and to fit what is recorded", oddCur.status === 400 && contribCur.status === 403 && wrongCur.status === 409 && wrongCur.body?.code === "HAS_OTHER_CURRENCY" && rightCur.status === 200, `got ${oddCur.status} ${contribCur.status} ${wrongCur.status} ${rightCur.status}`);
  const inNaira = (await api(pm, companies)).body?.companies?.find((c: { id: string }) => c.id === company.body?.id);
  check("then it is owed in naira", inNaira?.foreign?.owedToUs === 400000 && inNaira.owedToUs === 200, JSON.stringify(inNaira?.foreign));
  const removeCo = await api(pm, `${companies}/${company.body?.id}`, { method: "DELETE" });
  check("then it cannot be deleted", removeCo.status === 409 && removeCo.body?.code === "COMPANY_IN_USE", `got ${removeCo.status}`);
  const noteCo = await api(pm, `${companies}/${company.body?.id}`, { method: "PATCH", body: JSON.stringify({ notes: "Agreed" }) });
  check("but can be changed", noteCo.status === 200, `got ${noteCo.status}`);
  const coUrl = `${BASE}${companies}/${company.body?.id}`;
  const statementAs = (jar: string, type: string, query = "from=2026-10-01&to=2026-10-31") => fetch(`${coUrl}/statement/${type}?${query}`, { headers: { cookie: jar } });
  const [stAnon, stContrib, stBad] = [await statementAs("", "csv"), await statementAs(contributor, "pdf"), await statementAs(pm, "csv", "from=2026-10-31&to=2026-10-01")];
  check("its statement needs a session, a role and a real period", stAnon.status === 401 && stContrib.status === 403 && stBad.status === 400, `got ${stAnon.status} ${stContrib.status} ${stBad.status}`);
  const [stCsv, stPdf] = [await statementAs(pm, "csv"), await statementAs(pm, "pdf")];
  check("it downloads as CSV", stCsv.status === 200 && (await stCsv.text()).includes("Closing balance,,,4000.00"), `got ${stCsv.status}`);
  check("and as a PDF", stPdf.status === 200 && Buffer.from(await stPdf.arrayBuffer()).subarray(0, 5).toString() === "%PDF-", `got ${stPdf.status}`);
  // The schedule is for a financial year, so ask which one October 2026 is in.
  const yearEnds = (await api(pm, "/api/books/year-end")).body?.years as { start: string; end: string }[];
  const yearOf = yearEnds.find((y) => y.start <= "2026-10-03" && y.end >= "2026-10-03")!.end;
  const scheduleAs = (jar: string, type: string, end = yearOf) => fetch(`${BASE}/api/books/year-end/${end}/connected-companies/${type}`, { headers: { cookie: jar } });
  const [scAnon, scContrib, scBad] = [await scheduleAs("", "csv"), await scheduleAs(contributor, "pdf"), await scheduleAs(pm, "csv", "2026-10-03")];
  check("the accountant's schedule needs a session, a role and a year end", scAnon.status === 401 && scContrib.status === 403 && scBad.status === 404, `got ${scAnon.status} ${scContrib.status} ${scBad.status}`);
  const [scCsv, scPdf] = [await scheduleAs(pm, "csv"), await scheduleAs(pm, "pdf")];
  check("PM downloads it as CSV and PDF", scCsv.status === 200 && (await scCsv.text()).includes(companyBody.name) && scPdf.status === 200 && scPdf.headers.get("content-type") === "application/pdf", `got ${scCsv.status} ${scPdf.status}`);
  const fileFor = (jar: string, content: string, kind = "LOAN_AGREEMENT") => {
    const form = new FormData();
    form.set("file", new File([content], "agreement.pdf", { type: "application/pdf" }));
    form.set("kind", kind);
    return fetch(`${coUrl}/documents`, { method: "POST", headers: { "X-Requested-By": "smartvie-pm", cookie: jar }, body: form });
  };
  const [fAnon, fContrib, fKind, fHtml] = [await fileFor("", "%PDF-1"), await fileFor(contributor, "%PDF-1"), await fileFor(pm, "%PDF-1", "GIFT"), await fileFor(pm, "<html>")];
  check("paperwork needs a session, a role, a known kind and a real PDF", fAnon.status === 401 && fContrib.status === 403 && fKind.status === 400 && fHtml.status === 422, `got ${fAnon.status} ${fContrib.status} ${fKind.status} ${fHtml.status}`);
  const onFile = await fileFor(pm, "%PDF-1.4 signed");
  const docUrl = `${coUrl}/documents/${(await onFile.json()).id}`;
  const got = await fetch(docUrl, { headers: { cookie: pm } });
  check("PM files the agreement, and it comes back as a sandboxed download", onFile.status === 201 && (await got.text()) === "%PDF-1.4 signed" && Boolean(got.headers.get("content-disposition")?.startsWith("attachment")) && Boolean(got.headers.get("content-security-policy")?.includes("sandbox")), `got ${onFile.status} ${got.status} ${got.headers.get("content-security-policy")}`);
  const [gAnon, gContrib, dContrib] = [await fetch(docUrl), await fetch(docUrl, { headers: { cookie: contributor } }), await fetch(docUrl, { method: "DELETE", headers: { "X-Requested-By": "smartvie-pm", cookie: contributor } })];
  check("others cannot read or remove it", gAnon.status === 401 && gContrib.status === 403 && dContrib.status === 403, `got ${gAnon.status} ${gContrib.status} ${dContrib.status}`);
  const off = await fetch(docUrl, { method: "DELETE", headers: { "X-Requested-By": "smartvie-pm", cookie: pm } });
  check("whoever filed it can take it off", off.status === 200, `got ${off.status}`);

  console.log("\nVAT return");
  await checkVatReturn({ admin, pm, contributor });
  await checkShareRegister({ pm, contributor });

  console.log("\nPassword policy");
  const newUserEmail = `books-policy-${Date.now()}@example.test`;
  const createUser = (password: string, extra: object = {}) =>
    api(admin, "/api/users", {
      method: "POST",
      body: JSON.stringify({ name: "Policy Check", email: newUserEmail, password, role: "VIEWER", ...extra }),
    });
  const tooShort = await createUser("Abcd1234");
  check("an 8-character password is refused with a message that says why",
    tooShort.status === 400 && /at least 12/.test(tooShort.body?.error ?? ""), `got ${tooShort.status} ${tooShort.body?.error}`);
  const decorated = await createUser("Password123456!");
  check("a common word with numbers added is refused",
    decorated.status === 400 && /common word/.test(decorated.body?.error ?? ""), `got ${decorated.status} ${decorated.body?.error}`);
  const ownName = await createUser("policy-check-and-more-words");
  check("a password built from the user's own name is refused",
    ownName.status === 400 && /name or email/.test(ownName.body?.error ?? ""), `got ${ownName.status} ${ownName.body?.error}`);
  const longPw = await createUser("x9".repeat(40));
  check("a password over bcrypt's 72-byte limit is refused, not silently truncated",
    longPw.status === 400 && /too long/.test(longPw.body?.error ?? ""), `got ${longPw.status} ${longPw.body?.error}`);
  const policyUser = await createUser("lamp-cloud-seven-horse-staple");
  check("a strong password is accepted", policyUser.status === 201, `got ${policyUser.status}`);
  if (policyUser.status === 201) {
    const weakReset = await api(admin, `/api/users/${policyUser.body.id}`, {
      method: "PATCH",
      body: JSON.stringify({ password: "Welcome2026!!!!" }),
    });
    check("an admin password reset has to meet the policy too", weakReset.status === 400, `got ${weakReset.status}`);
    const ownNameReset = await api(admin, `/api/users/${policyUser.body.id}`, {
      method: "PATCH",
      body: JSON.stringify({ password: "my name is Policy Check" }),
    });
    check("a reset is checked against the user's stored name", ownNameReset.status === 400, `got ${ownNameReset.status}`);
    const fine = await api(admin, `/api/users/${policyUser.body.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Renamed Person" }),
    });
    check("an edit with no password still works", fine.status === 200, `got ${fine.status}`);
    await api(admin, `/api/users/${policyUser.body.id}`, { method: "DELETE" });
  }

  console.log("\nTwo-factor enrolment");
  if (!process.env.DATABASE_URL) {
    console.log("  skip  set DATABASE_URL (and run the server with DATA_ENCRYPTION_KEYS) to run these");
  } else {
    const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const email = "books-mfa@example.test";
    try {
      // Start from "never enrolled", so the check can be run again.
      await db.query(
        `UPDATE users SET "totpSecretEnc" = NULL, "totpEnabledAt" = NULL, "totpLastUsedStep" = NULL WHERE email = $1`, [email]);
      await db.query(`DELETE FROM recovery_codes WHERE "userId" = (SELECT id FROM users WHERE email = $1)`, [email]);
      await db.query("DELETE FROM rate_limits");

      const user = await login(email);
      const get = (path: string) => api(user, path);
      const post = (path: string, body?: object) =>
        api(user, path, { method: "POST", body: body ? JSON.stringify(body) : undefined });

      for (const [method, path] of [["GET", "/api/account/mfa"], ["POST", "/api/account/mfa/begin"],
        ["POST", "/api/account/mfa/confirm"], ["POST", "/api/account/mfa/recovery-codes"]] as const) {
        check(`${method} ${path} needs a session`, (await api("", path, { method })).status === 401);
      }

      const off = await get("/api/account/mfa");
      check("a new user has two-factor off", off.status === 200 && off.body?.enabled === false);

      const begun = await post("/api/account/mfa/begin");
      const secret: string = begun.body?.secret;
      check("starting setup returns a secret and a scannable URI",
        begun.status === 200 && /^[A-Z2-7]{32}$/.test(secret) && begun.body.uri.startsWith("otpauth://totp/") &&
        begun.body.uri.includes(secret));
      const stored = await db.query(`SELECT "totpSecretEnc", "totpEnabledAt" FROM users WHERE email = $1`, [email]);
      check("the secret is stored encrypted and is not live yet",
        stored.rows[0].totpSecretEnc?.startsWith("v1.") && !stored.rows[0].totpSecretEnc.includes(secret) &&
        stored.rows[0].totpEnabledAt === null);
      check("it is not readable back through the status endpoint",
        !JSON.stringify((await get("/api/account/mfa")).body).includes(secret));

      const restarted = await post("/api/account/mfa/begin");
      check("starting again just replaces the pending secret", restarted.status === 200 && restarted.body.secret !== secret);
      const liveSecret: string = restarted.body.secret;

      const wrong = await post("/api/account/mfa/confirm", { code: "000000" });
      check("a wrong code does not turn it on", wrong.status === 400 && (await get("/api/account/mfa")).body?.enabled === false,
        `got ${wrong.status}`);
      const staleSecretCode = await post("/api/account/mfa/confirm", { code: totpAt(secret, Date.now()) });
      check("a code from the abandoned secret does not work either", staleSecretCode.status === 400);
      const notNumeric = await post("/api/account/mfa/confirm", { code: "" });
      check("an empty code is refused", notNumeric.status === 400);

      const confirmed = await post("/api/account/mfa/confirm", { code: totpAt(liveSecret, Date.now()) });
      const codes: string[] = confirmed.body?.recoveryCodes ?? [];
      check("the right code turns it on and returns ten recovery codes",
        confirmed.status === 200 && codes.length === 10 && new Set(codes).size === 10, `got ${confirmed.status}`);
      const on = await get("/api/account/mfa");
      check("status now says on, with ten codes left",
        on.body?.enabled === true && on.body?.recoveryCodesRemaining === 10 && !JSON.stringify(on.body).includes(codes[0]));
      check("setup cannot be started again while it is on", (await post("/api/account/mfa/begin")).status === 409);

      const rawResponse = await fetch(`${BASE}/api/account/mfa/begin`, {
        method: "POST", headers: { cookie: user, "X-Requested-By": "smartvie-pm" } });
      check("secret-bearing responses are marked uncacheable", rawResponse.headers.get("cache-control") === "no-store");

      const next = Date.now() + 30_000; // the enrolment code used this step; the next one is a fresh one
      check("new recovery codes need a code, not nothing", (await post("/api/account/mfa/recovery-codes", {})).status === 400);
      check("and not a recovery code", (await post("/api/account/mfa/recovery-codes", { code: codes[0] })).status === 400);
      check("and not a wrong code", (await post("/api/account/mfa/recovery-codes", { code: "000000" })).status === 400);
      const replay = await post("/api/account/mfa/recovery-codes", { code: totpAt(liveSecret, Date.now()) });
      check("the code that just turned it on cannot be used again", replay.status === 400);
      const regenerated = await post("/api/account/mfa/recovery-codes", { code: totpAt(liveSecret, next) });
      check("a fresh code replaces the recovery codes",
        regenerated.status === 200 && regenerated.body?.recoveryCodes?.length === 10 &&
        regenerated.body.recoveryCodes.every((c: string) => !codes.includes(c)), `got ${regenerated.status}`);
      const unused = await db.query(
        `SELECT count(*)::int AS n FROM recovery_codes WHERE "userId" = (SELECT id FROM users WHERE email = $1) AND "usedAt" IS NULL`, [email]);
      check("only the new ten are valid", unused.rows[0].n === 10);
      const auditRows = await db.query(
        `SELECT action FROM audit_logs WHERE "entityId" = (SELECT id::text FROM users WHERE email = $1) AND action LIKE 'mfa.%' ORDER BY "occurredAt"`, [email]);
      check("enabling and regenerating are audited",
        auditRows.rows.some((r) => r.action === "mfa.enable") && auditRows.rows.some((r) => r.action === "mfa.recovery_regenerate"));
      check("and the audit trail holds no secret or code",
        !JSON.stringify((await db.query(`SELECT before, after FROM audit_logs WHERE action LIKE 'mfa.%'`)).rows).includes(liveSecret));

      console.log("\nTwo-factor sign-in");
      const recovery: string[] = regenerated.body.recoveryCodes;
      let n = 0;
      const ip = () => `10.7.${Math.floor(n / 250)}.${(n++ % 250) + 1}`;
      // A code is good once; the test clock is the real one, so clear the replay marker to get a usable code.
      const freshCode = async () => {
        await db.query(`UPDATE users SET "totpLastUsedStep" = NULL WHERE email = $1`, [email]);
        return totpAt(liveSecret, Date.now());
      };
      const resetCounters = () => db.query("DELETE FROM rate_limits");
      await resetCounters();

      const passwordOnly = await signInOutcome(email, PASSWORD, ip());
      check("the right password alone is not enough: it asks for a code",
        !passwordOnly.ok && passwordOnly.code === "mfa_required", `got ok=${passwordOnly.ok} code=${passwordOnly.code}`);
      const wrongPw = await signInOutcome(email, "not-the-password", ip());
      const ghost = await signInOutcome("nobody-here@example.test", "not-the-password", ip());
      check("a wrong password never says a code is needed — same answer as an unknown email",
        !wrongPw.ok && !ghost.ok && wrongPw.code === ghost.code && wrongPw.code !== "mfa_required",
        `wrong=${wrongPw.code} unknown=${ghost.code}`);
      const wrongPwWithCode = await signInOutcome(email, "not-the-password", ip(), await freshCode());
      check("a right code does not help with the wrong password", !wrongPwWithCode.ok && wrongPwWithCode.code !== "mfa_invalid");

      const badCode = await signInOutcome(email, PASSWORD, ip(), "000000");
      check("a wrong code is refused and named as such", !badCode.ok && badCode.code === "mfa_invalid", `got ${badCode.code}`);

      const code1 = await freshCode();
      const good = await signInOutcome(email, PASSWORD, ip(), code1);
      check("the password and a current code sign in", good.ok);
      check("and the session works", (await api(good.jar, "/api/account/mfa")).body?.enabled === true);
      const replayed = await signInOutcome(email, PASSWORD, ip(), code1);
      check("the same code cannot be used to sign in again", !replayed.ok && replayed.code === "mfa_invalid");
      const nextStep = await signInOutcome(email, PASSWORD, ip(), totpAt(liveSecret, Date.now() + 30_000));
      check("the next step's code does work", nextStep.ok);

      const viaRecovery = await signInOutcome(email, PASSWORD, ip(), recovery[0].toLowerCase().replace(/-/g, " "));
      check("a recovery code signs in, however it is typed", viaRecovery.ok);
      const recoveryAgain = await signInOutcome(email, PASSWORD, ip(), recovery[0]);
      check("but only once", !recoveryAgain.ok && recoveryAgain.code === "mfa_invalid");
      const unusedLeft = await db.query(
        `SELECT count(*)::int AS n FROM recovery_codes WHERE "userId" = (SELECT id FROM users WHERE email = $1) AND "usedAt" IS NULL`, [email]);
      check("and nine are left", unusedLeft.rows[0].n === 9);

      await resetCounters();
      for (let i = 0; i < 5; i++) await signInOutcome(email, PASSWORD, ip(), "000000");
      const lockedOut = await signInOutcome(email, PASSWORD, ip(), await freshCode());
      check("five wrong codes lock the second step, even against a right code",
        !lockedOut.ok && lockedOut.code === "too_many_attempts", `got ${lockedOut.code}`);
      const lockedPw = await signInOutcome(email, "not-the-password", ip());
      check("while a wrong password still just fails", !lockedPw.ok && lockedPw.code !== "too_many_attempts");
      await db.query(`UPDATE rate_limits SET "expiresAt" = (now() AT TIME ZONE 'utc') - interval '1 minute' WHERE key = $1`, [`mfa:${email}`]);
      check("the lock lifts after its hour", (await signInOutcome(email, PASSWORD, ip(), await freshCode())).ok);

      const mfaUserId = (await db.query(`SELECT id FROM users WHERE email = $1`, [email])).rows[0].id;
      const authCount = async (action: string) =>
        (await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE "entityId" = $1 AND action = $2`, [mfaUserId, action])).rows[0].n;
      const loginsBefore = await authCount("auth.login");
      const authenticatorSignIn = await signInOutcome(email, PASSWORD, ip(), await freshCode());
      const methodRows = (await db.query(
        `SELECT after FROM audit_logs WHERE "entityId" = $1 AND action = 'auth.login' ORDER BY "occurredAt" DESC LIMIT 1`, [mfaUserId])).rows;
      check("signing in with an authenticator code is audited as such",
        authenticatorSignIn.ok && (await authCount("auth.login")) === loginsBefore + 1 && methodRows[0]?.after?.method === "password+authenticator");
      const viaRecoveryRow = (await db.query(
        `SELECT count(*)::int AS n FROM audit_logs WHERE "entityId" = $1 AND action = 'auth.login' AND after->>'method' = 'password+recovery_code'`, [mfaUserId])).rows[0].n;
      check("and signing in with a recovery code is audited as that", viaRecoveryRow >= 1);

      await resetCounters();
      const mfaFailedBefore = await authCount("auth.mfa_failed");
      const lockoutsBefore = await authCount("auth.lockout");
      for (let i = 0; i < 5; i++) await signInOutcome(email, PASSWORD, ip(), "000000");
      for (let i = 0; i < 3; i++) await signInOutcome(email, PASSWORD, ip(), "000000"); // refused: already locked
      check("five wrong codes leave five audit rows — the three made while locked leave none",
        (await authCount("auth.mfa_failed")) === mfaFailedBefore + 5, `got +${(await authCount("auth.mfa_failed")) - mfaFailedBefore}`);
      const lock = (await db.query(
        `SELECT after, "ipAddress" FROM audit_logs WHERE "entityId" = $1 AND action = 'auth.lockout' ORDER BY "occurredAt" DESC LIMIT 1`, [mfaUserId])).rows[0];
      check("the lock is recorded exactly once, naming the second step",
        (await authCount("auth.lockout")) === lockoutsBefore + 1 && lock?.after?.kind === "second_step");
      await resetCounters();

      const plain = await signInOutcome("books-contributor@example.test", PASSWORD, ip(), "123456");
      check("a code sent for an account without two-factor is simply ignored", plain.ok);

      console.log("\nAdmin reset of two-factor");
      await resetCounters();
      const listed = await api(admin, `/api/users?search=${email}`);
      const target = listed.body?.data?.find((u: any) => u.email === email);
      check("an admin's user list says who has two-factor on", target?.mfaEnabled === true);
      check("a PM's list does not", (await api(pm, `/api/users?search=${email}`)).body?.data?.[0]?.mfaEnabled === undefined);
      const reset = (jar: Jar, id: string, body: object) =>
        api(jar, `/api/users/${id}/mfa/reset`, { method: "POST", body: JSON.stringify(body) });
      check("a PM cannot reset it", (await reset(pm, target.id, { reason: "lost phone" })).status === 403);
      check("it needs a reason", (await reset(admin, target.id, {})).status === 400);
      const adminSelf = (await api(admin, "/api/users?search=books-admin@example.test")).body.data[0];
      check("an admin cannot reset their own", (await reset(admin, adminSelf.id, { reason: "lost phone" })).status === 400);

      const victim = await signInOutcome(email, PASSWORD, ip(), await freshCode());
      check("(the user is signed in before the reset)", victim.ok && (await api(victim.jar, "/api/account/mfa")).status === 200);
      const done = await reset(admin, target.id, { reason: "lost phone, new handset" });
      check("an admin can reset it", done.status === 200, `got ${done.status}`);
      check("which signs the user out everywhere", (await api(victim.jar, "/api/account/mfa")).status === 401);
      const after = await db.query(
        `SELECT "totpSecretEnc", "totpEnabledAt", (SELECT count(*)::int FROM recovery_codes WHERE "userId" = users.id) AS codes FROM users WHERE email = $1`, [email]);
      check("and removes the secret and recovery codes",
        after.rows[0].totpSecretEnc === null && after.rows[0].totpEnabledAt === null && after.rows[0].codes === 0);
      check("so the password alone now signs in", (await signInOutcome(email, PASSWORD, ip())).ok);
      const resetAudit = await db.query(
        `SELECT reason, "actorLabel" FROM audit_logs WHERE action = 'mfa.disable' AND "entityId" = $1
         AND "actorLabel" = 'books-admin@example.test' ORDER BY "occurredAt" DESC LIMIT 1`, [target.id]);
      check("the reset is audited with who did it and why",
        resetAudit.rows[0]?.reason === "lost phone, new handset" && resetAudit.rows[0]?.actorLabel === "books-admin@example.test");
      check("resetting again says there is nothing to reset", (await reset(admin, target.id, { reason: "again" })).status === 409);
    } finally {
      await db.end();
    }
  }

  console.log("\nStep-up for dangerous actions");
  if (!process.env.DATABASE_URL) {
    console.log("  skip  set DATABASE_URL (and run the server with DATA_ENCRYPTION_KEYS) to run these");
  } else {
    const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const email = "books-stepup@example.test";
    try {
      await db.query(`UPDATE users SET "totpSecretEnc" = NULL, "totpEnabledAt" = NULL, "totpLastUsedStep" = NULL WHERE email = $1`, [email]);
      await db.query(`DELETE FROM recovery_codes WHERE "userId" = (SELECT id FROM users WHERE email = $1)`, [email]);
      await db.query(`DELETE FROM step_up_verifications`);
      await db.query("DELETE FROM rate_limits");

      let n = 0;
      const ip = () => `10.9.${Math.floor(n / 250)}.${(n++ % 250) + 1}`;
      const post = (jar: Jar, path: string, body?: object) => api(jar, path, { method: "POST", body: body ? JSON.stringify(body) : undefined });
      const needsStepUp = (r: { status: number; body: any }) => r.status === 403 && r.body?.code === "step_up_required";
      const make = (jar: Jar, tag: string) =>
        post(jar, "/api/users", { name: `Stepup ${tag}`, email: `stepup-${tag}-${Date.now()}@example.test`, password: "lamp-cloud-seven-horse-staple", role: "VIEWER" });
      const ageAll = () => db.query(`UPDATE step_up_verifications SET "verifiedAt" = (now() AT TIME ZONE 'utc') - interval '10 minutes'`);

      // 1. no second factor yet: nothing to ask with, so nothing is asked
      const a = await login(email);
      const first = await make(a, "first");
      check("an admin with no second factor is not asked for one", first.status === 201, `got ${first.status}`);
      const throwaway = first.body?.id as string;

      // 2. enrol
      const begun = await post(a, "/api/account/mfa/begin");
      const secret: string = begun.body?.secret;
      const confirmed = await post(a, "/api/account/mfa/confirm", { code: totpAt(secret, Date.now()) });
      check("(the admin enrols two-factor)", confirmed.status === 200);
      const freshCode = async () => {
        await db.query(`UPDATE users SET "totpLastUsedStep" = NULL WHERE email = $1`, [email]);
        return totpAt(secret, Date.now());
      };

      // 3. an existing session that has not confirmed is stopped at each dangerous action
      const settings = (await api(a, "/api/books/settings")).body;
      const flip = (v: string) => (v === "30-99-50" ? "20-00-00" : "30-99-50");
      const changed = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ bankSortCode: flip(settings.bankSortCode ?? "") }) });
      check("changing the bank details is stopped until confirmed", needsStepUp(changed), `got ${changed.status} ${changed.body?.code}`);
      const unchangedBank = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ bankSortCode: settings.bankSortCode ?? "" }) });
      check("but a save that leaves the bank details as they were goes straight through", unchangedBank.status === 200, `got ${unchangedBank.status}`);
      const roleChange = await api(a, `/api/users/${throwaway}`, { method: "PATCH", body: JSON.stringify({ role: "CONTRIBUTOR" }) });
      check("changing someone's role is stopped", needsStepUp(roleChange));
      const rename = await api(a, `/api/users/${throwaway}`, { method: "PATCH", body: JSON.stringify({ name: "Renamed Quietly" }) });
      check("but renaming them is not", rename.status === 200, `got ${rename.status}`);
      check("creating a user is stopped", needsStepUp(await make(a, "blocked")));
      check("deleting a user is stopped", needsStepUp(await api(a, `/api/users/${throwaway}`, { method: "DELETE" })));
      check("resetting someone's two-factor is stopped",
        needsStepUp(await post(a, `/api/users/${throwaway}/mfa/reset`, { reason: "test" })));
      check("adding a bank account is stopped",
        needsStepUp(await post(a, "/api/books/bank-accounts", { name: "x", ledgerAccountId: "00000000-0000-0000-0000-000000000000", sortCode: "11-11-11", accountNumber: "12345678" })));
      check("reversing a journal is not asked to confirm (everyday work)", !needsStepUp(await post(a, "/api/books/journals/00000000-0000-0000-0000-000000000000/reverse", { date: "2026-01-01" })));
      check("approving an invoice is not asked to confirm (everyday work)", !needsStepUp(await post(a, "/api/books/invoices/00000000-0000-0000-0000-000000000000/approve")));
      check("voiding an invoice is not asked to confirm (everyday work)", !needsStepUp(await post(a, "/api/books/invoices/00000000-0000-0000-0000-000000000000/void", { reason: "test" })));
      check("approving a credit note is not asked to confirm (everyday work)", !needsStepUp(await post(a, "/api/books/credit-notes/00000000-0000-0000-0000-000000000000/approve")));
      check("voiding a credit note is not asked to confirm (everyday work)", !needsStepUp(await post(a, "/api/books/credit-notes/00000000-0000-0000-0000-000000000000/void", { reason: "test" })));
      // Locking forward is routine; to test re-opening there has to be a lock to re-open.
      const lockBefore: string | null = settings.lockDate ?? null;
      const lockSet = await api(a, "/api/books/settings/lock-date", { method: "PUT", body: JSON.stringify({ lockDate: "2020-01-01" }) });
      const reopen = await api(a, "/api/books/settings/lock-date", { method: "PUT", body: JSON.stringify({ lockDate: null, reason: "step-up check" }) });
      check("re-opening a locked period is stopped",
        (lockSet.status === 200 || lockBefore !== null) && needsStepUp(reopen), `lock ${lockSet.status}; reopen ${reopen.status} ${reopen.body?.code}`);

      // the second-approver control: weakening it is dangerous, strengthening it is not
      await db.query(`UPDATE company_settings SET "requireSecondApprover" = true`);
      const turnOff = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ requireSecondApprover: false }) });
      check("switching the second-approver control off is stopped until confirmed", needsStepUp(turnOff), `got ${turnOff.status} ${turnOff.body?.code}`);
      const keepOn = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ requireSecondApprover: true }) });
      check("leaving it on, or switching it on, is not", keepOn.status === 200, `got ${keepOn.status}`);

      // 4. confirming
      check("a wrong code does not confirm", (await post(a, "/api/account/step-up", { code: "000000" })).status === 400);
      const asRecovery = await post(a, "/api/account/step-up", { code: "ABCD-EFGH-IJKL-MNOP" });
      check("a recovery code is not accepted here", asRecovery.status === 400);
      check("and nothing was unlocked by those", needsStepUp(await api(a, `/api/users/${throwaway}`, { method: "PATCH", body: JSON.stringify({ role: "CONTRIBUTOR" }) })));
      const good = await post(a, "/api/account/step-up", { code: await freshCode() });
      check("the right code confirms the session", good.status === 200 && good.body?.validForSeconds === 300, `got ${good.status}`);

      // 5. and the same session can now do them
      const promoted = await api(a, `/api/users/${throwaway}`, { method: "PATCH", body: JSON.stringify({ role: "CONTRIBUTOR" }) });
      check("the role change now goes through", promoted.status === 200, `got ${promoted.status}`);
      const offNow = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ requireSecondApprover: false }) });
      check("and so does switching the second-approver control off", offNow.status === 200, `got ${offNow.status}`);
      const bankNow = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ bankSortCode: flip(settings.bankSortCode ?? "") }) });
      check("and so does the bank change", bankNow.status === 200, `got ${bankNow.status}`);
      // The invoice account number is sealed at rest and masked on the way out (S3.1).
      const numPut = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ bankAccountNumber: "55667788" }) });
      check("saving an account number succeeds", numPut.status === 200, `got ${numPut.status}`);
      check("and the response masks it", numPut.body?.bankAccountNumber === "••••7788" && !JSON.stringify(numPut.body).includes("55667788"));
      check("the settings API masks it too", (await api(a, "/api/books/settings")).body?.bankAccountNumber === "••••7788");
      const stored = (await db.query(`SELECT "bankAccountNumber" AS n FROM company_settings`)).rows[0].n as string;
      check("the database holds it sealed", stored.startsWith("v1.") && !stored.includes("55667788"));
      const settingsAudit = await db.query(`SELECT after FROM audit_logs WHERE action = 'books.settings' ORDER BY "occurredAt" DESC LIMIT 1`);
      check("the audit row holds it masked, never whole or sealed",
        !JSON.stringify(settingsAudit.rows[0]?.after).includes("55667788") && !JSON.stringify(settingsAudit.rows[0]?.after).includes("v1."));
      const maskedBack = await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ bankAccountNumber: "••••7788" }) });
      check("a masked value cannot be saved over the real number", maskedBack.status === 400 || maskedBack.status === 422, `got ${maskedBack.status}`);
      const noticeRow = (await db.query(`SELECT "bankDetailsChangedAt" AS at, "bankDetailsChangedBy" AS by FROM company_settings`)).rows[0];
      check("changing the bank details stamps who and when", noticeRow.at !== null && noticeRow.by === email, JSON.stringify(noticeRow));
      await api(a, "/api/books/settings", { method: "PUT", body: JSON.stringify({ bankSortCode: settings.bankSortCode ?? "" }) }); // put it back
      const reopened = await api(a, "/api/books/settings/lock-date", { method: "PUT", body: JSON.stringify({ lockDate: null, reason: "step-up check" }) });
      check("and re-opening the period", reopened.status === 200, `got ${reopened.status}`);
      if (lockBefore) await api(a, "/api/books/settings/lock-date", { method: "PUT", body: JSON.stringify({ lockDate: lockBefore.slice(0, 10) }) }); // put it back
      const audit = await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'mfa.step_up' AND "actorLabel" = $1`, [email]);
      check("confirming is audited", audit.rows[0].n >= 1);

      // 6. signing in with a code counts, and is per session
      const b = await signInOutcome(email, PASSWORD, ip(), await freshCode());
      check("a session that signed in with a code is not asked straight away", b.ok && (await api(b.jar, `/api/users/${throwaway}`, { method: "PATCH", body: JSON.stringify({ role: "VIEWER" }) })).status === 200);
      await ageAll();
      // Creating a user is dangerous every time. (A role change to the role someone already has is a
      // no-op the server rightly doesn't ask about, which makes it a poor probe once another session has made it.)
      const asked = async (jar: Jar) => needsStepUp(await make(jar, "probe"));
      check("after five minutes both sessions are asked again", (await asked(a)) && (await asked(b.jar)));
      check("confirming one session again…", (await post(a, "/api/account/step-up", { code: await freshCode() })).status === 200);
      check("…unlocks that one", !(await asked(a)));
      check("…and not the other browser", await asked(b.jar));

      // 7. not a new way to guess codes
      await db.query("DELETE FROM rate_limits");
      for (let i = 0; i < 5; i++) await post(b.jar, "/api/account/step-up", { code: "000000" });
      const locked = await post(b.jar, "/api/account/step-up", { code: await freshCode() });
      check("five wrong codes lock confirming, like signing in", locked.status === 429, `got ${locked.status}`);
      await db.query("DELETE FROM rate_limits");

      // 8. who is not asked
      check("someone without the permission gets a plain refusal, not a prompt",
        (await api(contributor, "/api/users", { method: "POST", body: JSON.stringify({ name: "x", email: "x@example.test", password: "lamp-cloud-seven-horse-staple" }) })).body?.code !== "step_up_required");
      check("confirming needs a session", (await api("", "/api/account/step-up", { method: "POST", body: JSON.stringify({ code: "123456" }) })).status === 401 ||
        (await api("", "/api/account/step-up", { method: "POST", body: JSON.stringify({ code: "123456" }) })).status === 403);
    } finally {
      await db.end();
    }
  }

  console.log("\nUser changes are audited");
  if (!process.env.DATABASE_URL) {
    console.log("  skip  set DATABASE_URL to run these");
  } else {
    const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const stamp = Date.now();
      const made = await api(admin, "/api/users", {
        method: "POST",
        body: JSON.stringify({ name: "Audit Subject", email: `audit-subject-${stamp}@example.test`, password: "lamp-cloud-seven-horse-staple", role: "VIEWER" }),
      });
      const id: string = made.body?.id;
      check("(a user is created)", made.status === 201, `got ${made.status}`);
      const patch = (body: object) => api(admin, `/api/users/${id}`, { method: "PATCH", body: JSON.stringify(body) });
      await patch({ role: "CONTRIBUTOR" });
      await patch({ isActive: false });
      await patch({ isActive: true });
      await patch({ password: "horse-cloud-seven-lamp-staple" });
      await patch({ name: "Audit Renamed" });
      const dup = await patch({ email: "books-pm@example.test" }); // already taken: must fail and leave nothing
      check("(a clashing email is refused)", dup.status === 409, `got ${dup.status}`);
      await api(admin, `/api/users/${id}`, { method: "DELETE" });

      const rows = (await db.query(
        `SELECT action, "actorType", "actorLabel", before, after FROM audit_logs WHERE "entityId" = $1 ORDER BY "occurredAt", id`, [id])).rows;
      const actionsSeen = rows.map((r) => r.action);
      check("each kind of change has its own audit row, in order",
        JSON.stringify(actionsSeen) === JSON.stringify(
          ["user.create", "user.role_change", "user.deactivate", "user.activate", "user.password_reset", "user.update", "user.delete"]),
        actionsSeen.join(", "));
      check("attributed to the admin who did it",
        rows.every((r) => r.actorType === "USER" && r.actorLabel === "books-admin@example.test"));
      check("the role change records from and to",
        rows[1].before?.role === "VIEWER" && rows[1].after?.role === "CONTRIBUTOR");
      check("a password reset records that it happened and that the person must replace it",
        rows[4].after?.mustChangePassword === true);
      check("no password or hash appears in any row",
        !JSON.stringify(rows).match(/\$2[aby]\$|lamp-cloud-seven|horse-cloud-seven|"password"/));
      check("the refused edit left no audit row", !actionsSeen.includes("user.update") || actionsSeen.filter((a) => a === "user.update").length === 1);
      check("the deletion keeps who was removed", rows[6].before?.email === `audit-subject-${stamp}@example.test`);
    } finally {
      await db.end();
    }
  }

  console.log("\nSign-in events are audited");
  if (!process.env.DATABASE_URL) {
    console.log("  skip  set DATABASE_URL to run these");
  } else {
    const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await db.query("DELETE FROM rate_limits");
      const victim = "books-lockout@example.test";
      const victimId = (await db.query(`SELECT id FROM users WHERE email = $1`, [victim])).rows[0].id;
      const rowsFor = async (action: string) =>
        (await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE "entityId" = $1 AND action = $2`, [victimId, action])).rows[0].n;
      const totalAuth = async () => (await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action LIKE 'auth.%'`)).rows[0].n;
      let n = 0;
      const ip = () => `10.11.${Math.floor(n / 250)}.${(n++ % 250) + 1}`;

      const okIp = ip();
      const loginsBefore = await rowsFor("auth.login");
      check("(a sign-in succeeds)", (await signInOutcome(victim, PASSWORD, okIp)).ok);
      const login = (await db.query(
        `SELECT "actorType", "actorLabel", "ipAddress", after FROM audit_logs WHERE "entityId" = $1 AND action = 'auth.login' ORDER BY "occurredAt" DESC LIMIT 1`, [victimId])).rows[0];
      check("a sign-in is audited, as the user, with its IP and browser",
        (await rowsFor("auth.login")) === loginsBefore + 1 && login.actorType === "USER" && login.actorLabel === victim &&
        login.ipAddress === okIp && login.after?.userAgent === "CheckBrowser/1.0" && login.after?.method === "password", JSON.stringify(login));

      const failedBefore = await rowsFor("auth.login_failed");
      await signInOutcome(victim, "not-the-password", ip());
      const failed = (await db.query(
        `SELECT "actorType", "ipAddress", after FROM audit_logs WHERE "entityId" = $1 AND action = 'auth.login_failed' ORDER BY "occurredAt" DESC LIMIT 1`, [victimId])).rows[0];
      check("a wrong password for a real account is audited, as something done to it",
        (await rowsFor("auth.login_failed")) === failedBefore + 1 && failed.actorType === "SYSTEM" && failed.after?.reason === "wrong_password");

      const authBeforeGhosts = await totalAuth();
      for (let i = 0; i < 12; i++) await signInOutcome(`ghost-${i}@example.test`, "not-the-password", ip());
      check("guesses at emails with no account leave nothing behind (the table can't be pruned)", (await totalAuth()) === authBeforeGhosts);

      await db.query("DELETE FROM rate_limits");
      const f0 = await rowsFor("auth.login_failed");
      const l0 = await rowsFor("auth.lockout");
      for (let i = 0; i < 10; i++) await signInOutcome(victim, "not-the-password", ip());
      for (let i = 0; i < 4; i++) await signInOutcome(victim, "not-the-password", ip()); // refused: locked
      check("ten failures leave ten rows — the four made while locked leave none",
        (await rowsFor("auth.login_failed")) === f0 + 10, `got +${(await rowsFor("auth.login_failed")) - f0}`);
      check("and the lock itself is recorded exactly once", (await rowsFor("auth.lockout")) === l0 + 1);
      check("no row anywhere contains a password",
        (await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action LIKE 'auth.%' AND (after::text LIKE '%not-the-password%' OR after::text LIKE '%horse-staple%')`)).rows[0].n === 0);
      await db.query("DELETE FROM rate_limits");
    } finally {
      await db.end();
    }
  }

  console.log("\nSeparation of duties");
  if (!process.env.DATABASE_URL) {
    console.log("  skip  set DATABASE_URL to run these");
  } else {
    const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const setFlag = (value: boolean) =>
        api(admin, "/api/books/settings", { method: "PUT", body: JSON.stringify({ requireSecondApprover: value }) });
      const refused = (r: { status: number; body: any }) => r.status === 403 && r.body?.code === "SEPARATION_OF_DUTIES";
      const customer = await api(pm, "/api/books/contacts", { method: "POST", body: JSON.stringify({ name: `HTTP separation ${Date.now()}` }) });
      const draftInvoice = (jar: Jar, approve = false) =>
        api(jar, "/api/books/invoices", {
          method: "POST",
          body: JSON.stringify({
            contactId: customer.body?.id, issueDate: "2026-08-03",
            lines: [{ name: "Separation check", unit: "day", quantity: "1", unitPrice: "100.00" }], approve,
          }),
        });
      const approve = (jar: Jar, id: string) => api(jar, `/api/books/invoices/${id}/approve`, { method: "POST" });
      const auditAfter = async (action: string, entityId: string) =>
        (await db.query(`SELECT after FROM audit_logs WHERE action = $1 AND "entityId" = $2 ORDER BY "occurredAt" DESC LIMIT 1`, [action, entityId])).rows[0]?.after;

      check("a PM cannot change the control", (await api(pm, "/api/books/settings", { method: "PUT", body: JSON.stringify({ requireSecondApprover: true }) })).status === 403);

      // --- off (the default): self-approval goes through, but is marked
      check("(the control starts off)", (await setFlag(false)).status === 200);
      const solo = await draftInvoice(admin, true);
      check("with it off, an admin can raise and approve their own invoice", solo.status === 201 && solo.body?.status === "APPROVED", `got ${solo.status}`);
      check("and that is marked as a self-approval in the audit log", (await auditAfter("invoice.approve", solo.body?.id))?.selfApproved === true);

      // --- on
      check("(the control is switched on)", (await setFlag(true)).status === 200);
      const pmDraft = await draftInvoice(pm);
      const byAnother = await approve(admin, pmDraft.body?.id);
      check("with it on, an invoice raised by someone else is approved as normal", byAnother.status === 200, `got ${byAnother.status} ${byAnother.body?.code}`);
      check("and is not marked as a self-approval", (await auditAfter("invoice.approve", pmDraft.body?.id))?.selfApproved === undefined);

      const ownDraft = await draftInvoice(admin);
      const own = await approve(admin, ownDraft.body?.id);
      check("but not by the person who raised it", refused(own), `got ${own.status} ${own.body?.code}`);
      check("and the refusal says what to do", /someone else has to approve/.test(own.body?.error ?? ""), own.body?.error);
      check("the invoice is still a draft", (await api(admin, `/api/books/invoices/${ownDraft.body?.id}`)).body?.status === "DRAFT");
      const before = (await db.query(`SELECT count(*)::int AS n FROM invoices`)).rows[0].n;
      const oneGo = await draftInvoice(admin, true);
      check("raising and approving in one step is refused too", refused(oneGo), `got ${oneGo.status}`);
      check("and leaves no half-made invoice behind", (await db.query(`SELECT count(*)::int AS n FROM invoices`)).rows[0].n === before);
      const voided = await api(admin, `/api/books/invoices/${pmDraft.body?.id}/void`, { method: "POST", body: JSON.stringify({ reason: "separation check" }) });
      check("voiding something you approved is not blocked", voided.status === 200, `got ${voided.status} ${voided.body?.code}`);

      // credit notes
      const base = await draftInvoice(pm);
      await approve(admin, base.body?.id);
      const creditBody = JSON.stringify({
        contactId: customer.body?.id, invoiceId: base.body?.id, issueDate: "2026-08-04",
        lines: [{ name: "Separation check", unit: "day", quantity: "0.5", unitPrice: "100.00" }], approve: false,
      });
      const pmCredit = await api(pm, "/api/books/credit-notes", { method: "POST", body: creditBody });
      const creditByAnother = await api(admin, `/api/books/credit-notes/${pmCredit.body?.id}/approve`, { method: "POST" });
      check("a credit note raised by someone else is approved as normal", creditByAnother.status === 200, `got ${creditByAnother.status} ${creditByAnother.body?.code}`);
      const ownCredit = await api(admin, "/api/books/credit-notes", { method: "POST", body: creditBody });
      const ownCreditApprove = await api(admin, `/api/books/credit-notes/${ownCredit.body?.id}/approve`, { method: "POST" });
      check("but not by the person who raised it", refused(ownCreditApprove), `got ${ownCreditApprove.status} ${ownCreditApprove.body?.code}`);

      // journals: creator/poster cannot reverse
      const postJournal = async (jar: Jar, memo: string) => {
        const d = await api(jar, "/api/books/journals", {
          method: "POST",
          body: journal("2026-08-05", memo, [{ accountId: bank.id, debit: "10.00" }, { accountId: grant.id, credit: "10.00" }]),
        });
        return api(jar, `/api/books/journals/${d.body?.id}/post`, { method: "POST" });
      };
      const reverseIt = (jar: Jar, id: string) =>
        api(jar, `/api/books/journals/${id}/reverse`, { method: "POST", body: JSON.stringify({ date: "2026-08-06" }) });
      const j1 = await postJournal(pm, "separation check 1");
      const selfReverse = await reverseIt(pm, j1.body?.id);
      check("with it on, the person who posted a journal cannot reverse it", refused(selfReverse), `got ${selfReverse.status} ${selfReverse.body?.code}`);
      const otherReverse = await reverseIt(admin, j1.body?.id);
      check("but someone else can", otherReverse.status === 201, `got ${otherReverse.status}`);

      // --- back off: allowed, and marked
      check("(the control is switched off again)", (await setFlag(false)).status === 200);
      const j2 = await postJournal(pm, "separation check 2");
      const allowedSelf = await reverseIt(pm, j2.body?.id);
      check("with it off, reversing your own journal is allowed", allowedSelf.status === 201, `got ${allowedSelf.status}`);
      check("and marked for review", (await auditAfter("journal.reverse_self", j2.body?.id))?.selfApproved === true);
    } finally {
      await api(admin, "/api/books/settings", { method: "PUT", body: JSON.stringify({ requireSecondApprover: false }) });
      await db.end();
    }
  }

  console.log("\nSession revocation");
  // PM is the victim: a live PM session reads the chart (200), a revoked one is
  // refused as unauthenticated (401) — a Contributor would be 403 either way.
  const pmList = await api(admin, "/api/users?search=books-pm@example.test");
  const pmUser = pmList.body?.data?.find((u: any) => u.email === "books-pm@example.test");
  check("Admin can find the PM user", pmUser?.id !== undefined, `got ${pmList.status}`);
  const patchPm = (body: object) =>
    api(admin, `/api/users/${pmUser.id}`, { method: "PATCH", body: JSON.stringify(body) });
  const alive = async (jar: Jar) => (await api(jar, "/api/books/accounts")).status;

  const sessionA = await login("books-pm@example.test");
  check("a signed-in PM can read the books", (await alive(sessionA)) === 200);

  const harmless = await patchPm({ name: pmUser.name });
  check("an edit that changes nothing sensitive keeps the session",
    harmless.status === 200 && (await alive(sessionA)) === 200, `got ${harmless.status}`);

  await patchPm({ isActive: false });
  check("deactivating a user ends their session on the next request", (await alive(sessionA)) === 401);
  let signInRefused = false;
  try { await login("books-pm@example.test"); } catch { signInRefused = true; }
  check("a deactivated user cannot sign in", signInRefused);

  await patchPm({ isActive: true });
  check("reactivating does not revive the old session", (await alive(sessionA)) === 401);
  const sessionB = await login("books-pm@example.test");
  check("a fresh sign-in works after reactivation", (await alive(sessionB)) === 200);

  await patchPm({ role: "VIEWER" });
  check("changing a user's role ends their session", (await alive(sessionB)) === 401);
  await patchPm({ role: "PM" });

  const TEMP = "lamp-cloud-seven-horse-staple";
  const sessionC = await login("books-pm@example.test");
  const reset = await patchPm({ password: TEMP });
  check("an admin password reset ends the user's sessions",
    reset.status === 200 && (await alive(sessionC)) === 401, `got ${reset.status}`);

  console.log("\nForced password change");
  const change = (jar: Jar, body: object) =>
    api(jar, "/api/account/password", { method: "POST", body: JSON.stringify(body) });
  const pending = await login("books-pm@example.test", TEMP);
  check("a user holding an admin-set password is treated as signed out by the API",
    (await alive(pending)) === 401);
  const pendingPage = await fetch(`${BASE}/dashboard`, { headers: { cookie: pending }, redirect: "manual" });
  check("and is sent to the change-password page instead of the app",
    pendingPage.status >= 300 && pendingPage.status < 400 &&
      (pendingPage.headers.get("location") ?? "").endsWith("/change-password"),
    `got ${pendingPage.status} ${pendingPage.headers.get("location")}`);
  const stillSignInPage = await fetch(`${BASE}/change-password`, { headers: { cookie: pending }, redirect: "manual" });
  check("the change-password page itself is reachable", stillSignInPage.status === 200, `got ${stillSignInPage.status}`);

  check("changing a password needs a session",
    (await api("", "/api/account/password", { method: "POST", body: JSON.stringify({ currentPassword: TEMP, newPassword: PASSWORD }) })).status === 401);
  const wrongCurrent = await change(pending, { currentPassword: "not-my-password", newPassword: PASSWORD });
  check("the current password must be right", wrongCurrent.status === 400 && /incorrect/.test(wrongCurrent.body?.error ?? ""),
    `got ${wrongCurrent.status} ${wrongCurrent.body?.error}`);
  const weakNew = await change(pending, { currentPassword: TEMP, newPassword: "Password123456!" });
  check("the new password has to meet the policy", weakNew.status === 400 && /common word/.test(weakNew.body?.error ?? ""),
    `got ${weakNew.status} ${weakNew.body?.error}`);
  const nameNew = await change(pending, { currentPassword: TEMP, newPassword: "books pm forever and ever" });
  check("and cannot be built from the user's own name", nameNew.status === 400, `got ${nameNew.status}`);
  const sameNew = await change(pending, { currentPassword: TEMP, newPassword: TEMP });
  check("and must differ from the current one", sameNew.status === 400, `got ${sameNew.status}`);
  check("none of those got through: the user is still pending", (await alive(pending)) === 401);

  const changed = await change(pending, { currentPassword: TEMP, newPassword: PASSWORD });
  check("the right current password and a good new one change it", changed.status === 200, `got ${changed.status}`);
  check("the old password no longer signs in", !(await attemptLogin("books-pm@example.test", TEMP, "10.9.0.1")));
  const restored = await login("books-pm@example.test");
  check("the new password signs in, and the user is no longer pending", (await alive(restored)) === 200);

  // A self-service change from an ordinary session, with no forced flag involved.
  const ordinary = await change(restored, { currentPassword: PASSWORD, newPassword: TEMP });
  check("anyone can change their own password from settings", ordinary.status === 200, `got ${ordinary.status}`);
  check("which ends their session", (await alive(restored)) === 401);
  const back = await login("books-pm@example.test", TEMP);
  check("and the user is not made to change it again", (await alive(back)) === 200);
  await change(back, { currentPassword: TEMP, newPassword: PASSWORD }); // leave the seeded password in place


  console.log("\nLogin throttling");
  if (!process.env.DATABASE_URL) {
    console.log("  skip  set DATABASE_URL to the throwaway database to run these (they reset the lock counters)");
  } else {
    const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const reset = () => db.query("DELETE FROM rate_limits");
    const victim = "books-lockout@example.test";
    const wrongFrom = async (email: string, count: number, prefix: string) => {
      for (let i = 1; i <= count; i++) await attemptLogin(email, "not-the-password", `${prefix}.${i}`);
    };
    try {
      await reset();
      check("the right password signs in", await attemptLogin(victim, PASSWORD, "10.0.0.1"));

      await wrongFrom(victim, 9, "10.1.0");
      check("nine wrong guesses from nine addresses do not lock the account",
        await attemptLogin(victim, PASSWORD, "10.1.1.1"));

      await wrongFrom(victim, 10, "10.2.0");
      check("ten wrong guesses lock the account, even against the right password",
        !(await attemptLogin(victim, PASSWORD, "10.2.1.1")));

      // The column is a UTC timestamp without a zone; plain now() would be local time.
      await db.query("UPDATE rate_limits SET \"expiresAt\" = (now() AT TIME ZONE 'utc') - interval '1 minute' WHERE key = $1", [
        `account:${victim}`,
      ]);
      check("the lock lifts once its window has passed", await attemptLogin(victim, PASSWORD, "10.2.2.1"));

      await reset();
      await wrongFrom("nobody@example.test", 10, "10.3.0");
      const counted = await db.query("SELECT attempts FROM rate_limits WHERE key = 'account:nobody@example.test'");
      check("an email with no account is counted and locked exactly like a real one",
        counted.rows[0]?.attempts === 10, `got ${counted.rows[0]?.attempts}`);

      await reset();
      const spray = "10.4.0.1";
      for (let i = 0; i < 4; i++) await attemptLogin("nobody@example.test", "not-the-password", spray);
      check("a successful sign-in is allowed while the address is under its limit",
        await attemptLogin(victim, PASSWORD, spray));
      await attemptLogin("nobody@example.test", "not-the-password", spray);
      check("a success does not reset the address's failures: the fifth failure still blocks it",
        !(await attemptLogin(victim, PASSWORD, spray)));

      await reset();
      const timings: number[] = [];
      for (let i = 1; i <= 3; i++) {
        const start = performance.now();
        await attemptLogin(`ghost${i}@example.test`, "not-the-password", `10.5.0.${i}`);
        timings.push(performance.now() - start);
      }
      check("an unknown email is as slow as a wrong password (a hash is still computed)",
        Math.min(...timings) > 100, `fastest ${Math.round(Math.min(...timings))}ms`);
    } finally {
      await reset();
      await db.end();
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
