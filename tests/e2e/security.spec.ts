/**
 * Security regression suite (security roadmap S6.4, pentest "Operation Airtight").
 *
 * Replays, against a running app, the attacks the pentest tried by hand, so a
 * later change that reopens one fails here:
 *
 *   - every page and every API handler refuses a caller with no session
 *   - CSRF: mutations need X-Requested-By, cross-site GETs are refused
 *   - security headers and the CSP are present
 *   - lockout: per account (even an account that doesn't exist) and per IP
 *   - a Contributor is kept out of the books
 *   - two-factor: required once enrolled, wrong and replayed codes refused,
 *     recovery codes single-use, and changing the password ends other sessions
 *
 * Everything goes over HTTP (no browser), so it runs once, on the chromium
 * project only. Like the HTTP checks it needs a dev server on a throwaway
 * database seeded by prisma/checks/seed-users.ts (see prisma/checks/README.md,
 * section 9). Without a wrapper the dev server reads the rightmost
 * X-Forwarded-For hop as the client IP, so each request here claims its own
 * address: the lockout tests then can't lock out the rest of the suite, and the
 * route sweep stays under the API rate limit.
 *
 * Never run this against production: it locks accounts and changes a password.
 */
import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { totpAt } from '../../src/lib/mfa/totp';
import { skipWithout } from './helpers';

test.describe.configure({ mode: 'serial' });

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'HTTP-only suite: runs once, on chromium');
});

// ── helpers ────────────────────────────────────────────────────────────────

/** A fresh address in TEST-NET-2 (198.51.100.0/24 is documentation-only), so no real client is ever named. */
let ipCounter = randomBytes(1)[0];
const freshIp = () => `198.51.${100 + (ipCounter++ % 100)}.${1 + randomBytes(1)[0] % 254}`;

const randomEmail = (label: string) => `${label}-${randomBytes(6).toString('hex')}@example.test`;

const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

async function newContext(baseURL: string | undefined): Promise<APIRequestContext> {
  return playwrightRequest.newContext({ baseURL, maxRedirects: 0 });
}

interface SignIn {
  ok: boolean;
  /** Why it did not complete, as NextAuth tells the page: `?code=mfa_required` etc. */
  code: string | null;
}

/** One credentials sign-in in `ctx`, from `ip`. The session cookie, if issued, stays in `ctx`. */
async function signIn(ctx: APIRequestContext, email: string, password: string, ip: string, code?: string): Promise<SignIn> {
  const csrf = await ctx.get('/api/auth/csrf', { headers: { 'x-forwarded-for': ip } });
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const res = await ctx.post('/api/auth/callback/credentials', {
    headers: { 'x-forwarded-for': ip },
    form: { csrfToken, email, password, ...(code ? { code } : {}), callbackUrl: '/' },
    maxRedirects: 0,
  });
  const location = res.headers()['location'] ?? null;
  const cookies = (await ctx.storageState()).cookies;
  return {
    ok: cookies.some((c) => c.name.endsWith('session-token') && c.value !== ''),
    code: location ? new URL(location, 'http://x').searchParams.get('code') : null,
  };
}

/** An API call the way clientFetch makes it (CSRF header on), from its own IP. */
async function api(ctx: APIRequestContext, method: string, path: string, data?: unknown) {
  const res = await ctx.fetch(path, {
    method,
    headers: { 'X-Requested-By': 'smartvie-pm', 'x-forwarded-for': freshIp() },
    ...(data !== undefined ? { data } : {}),
  });
  return res;
}

function walk(dir: string, file: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : walk(full, file);
    return name === file ? [full] : [];
  });
}

/** `src/app/(app)/books/[id]/page.tsx` → `/books/<placeholder>`. Route groups vanish, params get a placeholder. */
function urlFor(appDir: string, file: string): string {
  const segments = relative(appDir, file).split(sep).slice(0, -1)
    .filter((s) => !/^\(.*\)$/.test(s))
    .map((s) => (/^\[.*\]$/.test(s) ? PLACEHOLDER_ID : s));
  return '/' + segments.join('/');
}

const APP_DIR = join(process.cwd(), 'src/app');
const API_DIR = join(APP_DIR, 'api');
const HANDLER_EXPORT = /export\s+(?:const|async\s+function|function)\s+(GET|POST|PUT|PATCH|DELETE)\b/g;

/**
 * Handlers that answer without a session on purpose — the same list as OPEN in
 * src/lib/__tests__/api-route-guards.test.ts, where each carries its reason.
 */
const OPEN_HANDLERS = new Set([
  'health#GET',
  'csp-report#POST',
  'auth/[...nextauth]#GET',
  'auth/[...nextauth]#POST',
]);

// ── 1. No session, no access ───────────────────────────────────────────────

test.describe('without a session', () => {
  test('every API handler answers 401', async ({ baseURL }) => {
    test.setTimeout(15 * 60_000); // dev compiles each route on first hit
    const ctx = await newContext(baseURL);
    const handlers = walk(API_DIR, 'route.ts').flatMap((file) => {
      const id = relative(API_DIR, file).split(sep).slice(0, -1).join('/');
      const url = '/api' + urlFor(API_DIR, file).replace(/^\/$/, '');
      const methods = [...readFileSync(file, 'utf8').matchAll(HANDLER_EXPORT)].map((m) => m[1]);
      return methods.filter((m) => !OPEN_HANDLERS.has(`${id}#${m}`)).map((method) => ({ id: `${method} ${id}`, method, url }));
    });
    expect(handlers.length, 'the route sweep found the handlers').toBeGreaterThan(100);

    const wrong: string[] = [];
    for (let i = 0; i < handlers.length; i += 6) {
      await Promise.all(handlers.slice(i, i + 6).map(async ({ id, method, url }) => {
        // CSRF header on, so the proxy lets it through and the route's own guard answers.
        const res = await api(ctx, method, url, method === 'GET' ? undefined : {});
        if (res.status() !== 401) wrong.push(`${id} → ${res.status()}`);
      }));
    }
    expect(wrong, 'handlers that did not refuse an anonymous caller with 401').toEqual([]);
    await ctx.dispose();
  });

  test('every page sends the caller to sign in', async ({ baseURL }) => {
    test.setTimeout(15 * 60_000);
    const ctx = await playwrightRequest.newContext({ baseURL }); // follows redirects
    const pages = [
      ...walk(join(APP_DIR, '(app)'), 'page.tsx').map((f) => urlFor(APP_DIR, f)),
      '/', '/change-password', '/setup-two-factor',
    ];
    expect(pages.length, 'the page sweep found the pages').toBeGreaterThan(40);

    const wrong: string[] = [];
    for (let i = 0; i < pages.length; i += 4) {
      await Promise.all(pages.slice(i, i + 4).map(async (path) => {
        const res = await ctx.get(path, { headers: { 'x-forwarded-for': freshIp() } });
        const landed = new URL(res.url()).pathname;
        if (landed !== '/login') wrong.push(`${path} → ${landed} (${res.status()})`);
      }));
    }
    expect(wrong, 'pages that did not redirect an anonymous caller to /login').toEqual([]);
    await ctx.dispose();
  });

  test('Hermes refuses a missing and a made-up token alike', async ({ baseURL }) => {
    const ctx = await newContext(baseURL);
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const none = await ctx.post('/api/hermes', { data: body, headers: { 'x-forwarded-for': freshIp() } });
    const fake = await ctx.post('/api/hermes', {
      data: body,
      headers: { 'x-forwarded-for': freshIp(), authorization: `Bearer svp_00000000_${'0'.repeat(64)}` },
    });
    expect(none.status()).toBe(401);
    expect(fake.status()).toBe(401);
    // No oracle: a well-formed but unknown token gets exactly the answer no token gets.
    expect(await fake.text()).toBe(await none.text());
    await ctx.dispose();
  });
});

// ── 2. CSRF and headers ────────────────────────────────────────────────────

test.describe('CSRF and headers', () => {
  test('a mutation without X-Requested-By is refused before the route runs', async ({ baseURL }) => {
    const ctx = await newContext(baseURL);
    const res = await ctx.post('/api/tasks', { data: {}, headers: { 'x-forwarded-for': freshIp() } });
    expect(res.status()).toBe(403);
    expect((await res.json()).error).toMatch(/CSRF/);
    await ctx.dispose();
  });

  test('a GET from another site is refused, and a garbled Origin too', async ({ baseURL }) => {
    const ctx = await newContext(baseURL);
    const cross = await ctx.get('/api/tasks', { headers: { origin: 'https://attacker.example', 'x-forwarded-for': freshIp() } });
    expect(cross.status()).toBe(403);
    const garbled = await ctx.get('/api/tasks', { headers: { origin: 'not a url', 'x-forwarded-for': freshIp() } });
    expect(garbled.status()).toBe(400);
    await ctx.dispose();
  });

  test('pages carry the security headers and a CSP', async ({ baseURL }) => {
    const ctx = await newContext(baseURL);
    const res = await ctx.get('/login', { headers: { 'x-forwarded-for': freshIp() } });
    const h = res.headers();
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(h['cross-origin-opener-policy']).toBe('same-origin');
    expect(h['strict-transport-security']).toMatch(/max-age=\d+/);
    const csp = h['content-security-policy'] ?? '';
    for (const directive of ["default-src 'self'", "object-src 'none'", "frame-src 'none'", "base-uri 'self'", "form-action 'self'"]) {
      expect(csp, `CSP has ${directive}`).toContain(directive);
    }
    // The nonce-based policy (S5.1), still report-only, is minted per request.
    expect(h['content-security-policy-report-only'] ?? '').toMatch(/'nonce-[A-Za-z0-9+/=_-]+'/);
    await ctx.dispose();
  });
});

// ── 3. Lockout ─────────────────────────────────────────────────────────────

test.describe('sign-in throttling', () => {
  test('an account locks after 10 wrong passwords, from any number of IPs — even one that does not exist', async ({ baseURL }) => {
    const email = randomEmail('lockout');
    for (let i = 1; i <= 10; i++) {
      const ctx = await newContext(baseURL);
      const attempt = await signIn(ctx, email, `wrong-password-${i}`, freshIp());
      expect(attempt.ok).toBe(false);
      expect(attempt.code, `attempt ${i} is a plain refusal`).not.toBe('too_many_attempts');
      await ctx.dispose();
    }
    const ctx = await newContext(baseURL);
    // Same answer an attacker would get for a real account, so the lock reveals nothing either.
    expect((await signIn(ctx, email, 'wrong-password-11', freshIp())).code).toBe('too_many_attempts');
    await ctx.dispose();
  });

  test('one IP is stopped after 5 failures, whatever emails it tries', async ({ baseURL }) => {
    const ip = freshIp();
    for (let i = 1; i <= 5; i++) {
      const ctx = await newContext(baseURL);
      expect((await signIn(ctx, randomEmail('spray'), 'wrong-password', ip)).code).not.toBe('too_many_attempts');
      await ctx.dispose();
    }
    const ctx = await newContext(baseURL);
    expect((await signIn(ctx, randomEmail('spray'), 'wrong-password', ip)).code).toBe('too_many_attempts');
    await ctx.dispose();
  });
});

// ── 4. Roles ───────────────────────────────────────────────────────────────

test.describe('roles', () => {
  const contributor = { email: process.env.E2E_CONTRIBUTOR_EMAIL ?? '', password: process.env.E2E_CONTRIBUTOR_PASSWORD ?? '' };

  test('a Contributor cannot read or write the books', async ({ baseURL }) => {
    skipWithout(!contributor.email || !contributor.password, 'E2E_CONTRIBUTOR_EMAIL/PASSWORD not set', test.skip);
    const ctx = await newContext(baseURL);
    expect((await signIn(ctx, contributor.email, contributor.password, freshIp())).ok).toBe(true);
    for (const path of ['/api/books/accounts', '/api/books/journals', '/api/books/invoices', '/api/books/bank-accounts', '/api/company/share-register']) {
      expect((await api(ctx, 'GET', path)).status(), `GET ${path}`).toBe(403);
    }
    expect((await api(ctx, 'POST', '/api/books/journals', { date: '2026-01-01', memo: 'x', lines: [] })).status()).toBe(403);
    await ctx.dispose();
  });

  test('a wrong password for a real account looks the same as for an unknown one', async ({ baseURL }) => {
    skipWithout(!contributor.email, 'E2E_CONTRIBUTOR_EMAIL not set', test.skip);
    const a = await newContext(baseURL);
    const b = await newContext(baseURL);
    const real = await signIn(a, contributor.email, 'definitely-not-it', freshIp());
    const unknown = await signIn(b, randomEmail('nobody'), 'definitely-not-it', freshIp());
    expect(real).toEqual(unknown);
    // Clear the one failure so later runs never creep towards the lock.
    expect((await signIn(a, contributor.email, contributor.password, freshIp())).ok).toBe(true);
    await a.dispose();
    await b.dispose();
  });
});

// ── 5. Two-factor and session revocation ───────────────────────────────────

test.describe('two-factor and sessions', () => {
  // Seeded by prisma/checks/seed-users.ts with two-factor cleared on every seed.
  const email = 'books-e2e-security@example.test';
  const password = process.env.E2E_SECURITY_PASSWORD ?? process.env.E2E_CONTRIBUTOR_PASSWORD ?? '';
  const otherPassword = 'quartz-meadow-lantern-river-nine';

  test('enrol, sign in with a code, refuse replays, use recovery codes once, revoke on password change', async ({ baseURL }) => {
    skipWithout(!password, 'E2E_SECURITY_PASSWORD (or E2E_CONTRIBUTOR_PASSWORD) not set', test.skip);
    const contexts: APIRequestContext[] = [];
    const fresh = async () => { const c = await newContext(baseURL); contexts.push(c); return c; };

    try {
      // Before enrolment the password alone is enough.
      const setup = await fresh();
      const first = await signIn(setup, email, password, freshIp());
      skipWithout(first.code === 'mfa_required', `${email} already has two-factor: re-run prisma/checks/seed-users.ts`, test.skip);
      expect(first.ok, `${email} signs in (seeded?)`).toBe(true);

      const begun = await api(setup, 'POST', '/api/account/mfa/begin');
      expect(begun.status()).toBe(200);
      const { secret } = (await begun.json()) as { secret: string };
      const enrolCode = totpAt(secret, Date.now());
      const confirmed = await api(setup, 'POST', '/api/account/mfa/confirm', { code: enrolCode });
      expect(confirmed.status()).toBe(200);
      const { recoveryCodes } = (await confirmed.json()) as { recoveryCodes: string[] };
      expect(recoveryCodes).toHaveLength(10);

      // Now the password alone is not enough, and says so only to someone who has it.
      expect(await signIn(await fresh(), email, password, freshIp())).toEqual({ ok: false, code: 'mfa_required' });
      expect((await signIn(await fresh(), email, 'not-the-password', freshIp(), enrolCode)).code).not.toBe('mfa_required');

      // A wrong code, and the code already spent on enrolment (a replay), are refused.
      const wrongCode = String((Number(enrolCode) + 1) % 1_000_000).padStart(6, '0');
      expect(await signIn(await fresh(), email, password, freshIp(), wrongCode)).toEqual({ ok: false, code: 'mfa_invalid' });
      expect(await signIn(await fresh(), email, password, freshIp(), enrolCode)).toEqual({ ok: false, code: 'mfa_invalid' });

      // A recovery code works once.
      const sessionA = await fresh();
      expect((await signIn(sessionA, email, password, freshIp(), recoveryCodes[0])).ok).toBe(true);
      expect(await signIn(await fresh(), email, password, freshIp(), recoveryCodes[0])).toEqual({ ok: false, code: 'mfa_invalid' });
      const sessionB = await fresh();
      expect((await signIn(sessionB, email, password, freshIp(), recoveryCodes[1])).ok).toBe(true);

      // Changing the password in one session ends the others at once.
      expect((await api(sessionA, 'GET', '/api/account/mfa')).status()).toBe(200);
      const changed = await api(sessionB, 'POST', '/api/account/password', { currentPassword: password, newPassword: otherPassword });
      expect(changed.status()).toBe(200);
      expect((await api(sessionA, 'GET', '/api/account/mfa')).status(), 'the old session is revoked').toBe(401);
      expect((await signIn(await fresh(), email, password, freshIp(), recoveryCodes[2])).ok, 'the old password is dead').toBe(false);

      // Put the password back so the next run (after a re-seed) starts the same way.
      const restore = await fresh();
      expect((await signIn(restore, email, otherPassword, freshIp(), recoveryCodes[3])).ok).toBe(true);
      expect((await api(restore, 'POST', '/api/account/password', { currentPassword: otherPassword, newPassword: password })).status()).toBe(200);
    } finally {
      await Promise.all(contexts.map((c) => c.dispose()));
    }
  });
});
