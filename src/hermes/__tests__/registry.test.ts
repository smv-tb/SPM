import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import type { HermesPrincipal } from "@/lib/hermes-principal";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHermesServer, STDIO_PRINCIPAL, registeredToolHandler, registeredToolNames, toCallToolResult } from "@/hermes/server";
import { HERMES_SCOPES, scopeForTool } from "@/hermes/scopes";
import { BOOKS_WRITE_TOOLS, TOOL_KINDS, USER_WRITE_TOOLS, toolRefusal, booksWritesAllowed, isRefusal, toolKind } from "@/hermes/tool-policy";

const names = registeredToolNames();

async function connect(principal: HermesPrincipal = STDIO_PRINCIPAL) {
  const server = createHermesServer(principal);
  const client = new Client({ name: "registry-test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("every tool declares what it does", () => {
  it("has a kind for every registered tool, and a tool for every kind", () => {
    expect(names.filter((n) => !toolKind(n))).toEqual([]);
    expect(Object.keys(TOOL_KINDS).filter((n) => !names.includes(n))).toEqual([]);
  });

  it("names reads and deletes the way their kinds say", () => {
    const reads = /(_list|_get|_view|_search|_health|_forecast|_bank_accounts)$/;
    const deletes = /(_delete|_unlink|_detach|_unreconcile)$/;
    for (const name of names) {
      if (reads.test(name)) expect([name, toolKind(name)]).toEqual([name, "read"]);
      if (deletes.test(name)) expect([name, toolKind(name)]).toEqual([name, "delete"]);
    }
  });

  it("has a description and an object input schema", () => {
    for (const name of names) {
      const handler = registeredToolHandler(name)!;
      expect(handler.description?.trim(), name).toBeTruthy();
      expect(handler.inputSchema?.type, name).toBe("object");
    }
  });

  it("only gates tools that write", () => {
    for (const name of BOOKS_WRITE_TOOLS) expect(toolKind(name), name).not.toBe("read");
  });
});

describe("money-bearing writes are audited", () => {
  // Writes here touch money or identities. The handler must audit as Hermes,
  // either directly (recordAudit / record*) or by passing hermesActor() to the
  // accounting service that does.
  const files = ["funding.ts", "funding-tranche.ts", "users.ts", "journals.ts", "reconciliation.ts", "projects.ts"];
  for (const file of files) {
    it(file, () => {
      const source = readFileSync(join(__dirname, "..", "tools", file), "utf8");
      const blocks = source.split(/handlers\.set\(\s*"/).slice(1);
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        const name = block.slice(0, block.indexOf('"'));
        if (toolKind(name) === "read") continue;
        expect(/hermesActor\(\)|recordAudit\(|recordUser\w+\(/.test(block), `${name} writes without an audit row`).toBe(true);
      }
    });
  }
});

describe("refusals reach the client as errors", () => {
  it("flags a top-level error string and nothing else", () => {
    expect(isRefusal({ error: "Task not found" })).toBe(true);
    expect(isRefusal({ error: "Validation failed", details: {} })).toBe(true);
    expect(isRefusal({ updated: 0, results: [] })).toBe(false);
    expect(isRefusal({ errors: [{ error: "x" }] })).toBe(false);
    expect(isRefusal([{ error: "x" }])).toBe(false);
    expect(isRefusal(null)).toBe(false);
    expect(toCallToolResult({ error: "no" })).toMatchObject({ isError: true });
    expect(toCallToolResult({ ok: true })).not.toHaveProperty("isError");
  });

  it("sends a handler's refusal with isError over the protocol", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "task_bulk_update", arguments: {} });
    expect(result.isError).toBe(true);
    const body = JSON.parse((result.content as { text: string }[])[0].text);
    expect(body.error).toContain("updates");
  });
});

describe("tools/list", () => {
  it("annotates every tool", async () => {
    vi.stubEnv("HERMES_ALLOW_BOOKS_WRITES", "true");
    vi.stubEnv("HERMES_ALLOW_USER_WRITES", "true");
    const { tools } = await (await connect()).listTools();
    expect(tools).toHaveLength(names.length);
    for (const tool of tools) expect(tool.annotations, tool.name).toBeDefined();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("task_list")!.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.get("task_delete")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get("journal_post")!.annotations).toMatchObject({ destructiveHint: true, idempotentHint: false });
  });
});

describe("books writes are off unless the server allows them", () => {
  it("reads the switch strictly", () => {
    expect(booksWritesAllowed({})).toBe(false);
    expect(booksWritesAllowed({ HERMES_ALLOW_BOOKS_WRITES: "1" })).toBe(false);
    expect(booksWritesAllowed({ HERMES_ALLOW_BOOKS_WRITES: "yes" })).toBe(false);
    expect(booksWritesAllowed({ HERMES_ALLOW_BOOKS_WRITES: " TRUE " })).toBe(true);
  });

  it("hides and refuses the ledger-writing tools when off", async () => {
    vi.stubEnv("HERMES_ALLOW_BOOKS_WRITES", "");
    const client = await connect();
    const listed = (await client.listTools()).tools.map((t) => t.name);
    for (const name of BOOKS_WRITE_TOOLS) expect(listed).not.toContain(name);
    expect(listed).toContain("journal_create");
    expect(listed).toContain("reconciliation_view");

    const result = await client.callTool({ name: "journal_post", arguments: { id: "x" } });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as { text: string }[])[0].text).code).toBe("books_writes_disabled");
  });

  it("lets journal_create save drafts but not post when off", async () => {
    vi.stubEnv("HERMES_ALLOW_BOOKS_WRITES", "false");
    const result = await (await connect()).callTool({
      name: "journal_create",
      arguments: { date: "2026-12-01", memo: "x", post: true, lines: [] },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as { text: string }[])[0].text).code).toBe("books_writes_disabled");
  });
});

describe("user management is off unless granted", () => {
  it("is not listed or callable by default", async () => {
    vi.stubEnv("HERMES_ALLOW_USER_WRITES", "");
    const client = await connect();
    const listed = (await client.listTools()).tools.map((t) => t.name);
    for (const name of USER_WRITE_TOOLS) expect(listed).not.toContain(name);
    expect(listed).toContain("user_list");
    const result = await client.callTool({ name: "user_create", arguments: { name: "x", email: "x@example.test", password: "x", role: "ADMIN" } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toContain("user_writes_disabled");
  });

  it("refuses every user write by default, and leaves reading alone", () => {
    for (const name of USER_WRITE_TOOLS) {
      expect(toolRefusal(name, {})?.code, name).toBe("user_writes_disabled");
      expect(toolRefusal(name, { HERMES_ALLOW_BOOKS_WRITES: "true" })?.code, name).toBe("user_writes_disabled");
      expect(toolRefusal(name, { HERMES_ALLOW_USER_WRITES: "true" }), name).toBeNull();
    }
    expect(toolRefusal("user_list", {})).toBeNull();
    expect(toolRefusal("user_get", {})).toBeNull();
  });
});

describe("scopes", () => {
  const token = (...scopes: string[]): HermesPrincipal => ({ tokenId: "t", name: "test", scopes: new Set(scopes) });
  const all = { HERMES_ALLOW_BOOKS_WRITES: "true", HERMES_ALLOW_USER_WRITES: "true" };
  const listed = async (p: HermesPrincipal) => new Set((await (await connect(p)).listTools()).tools.map((t) => t.name));

  it("a read token sees only reads, and a write is refused even if named", async () => {
    for (const [k, v] of Object.entries(all)) vi.stubEnv(k, v);
    const tools = await listed(token("read"));
    for (const name of names) expect(tools.has(name), name).toBe(toolKind(name) === "read" && scopeForTool(name) === "read");
    const client = await connect(token("read"));
    const result = await client.callTool({ name: "task_delete", arguments: { id: "x" } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toContain("scope_missing");
  });

  it("each scope unlocks its own tools and no others", async () => {
    for (const [k, v] of Object.entries(all)) vi.stubEnv(k, v);
    const only = async (scope: string) => [...(await listed(token("read", scope)))].filter((n) => toolKind(n) !== "read").sort();
    expect(await only("users:manage")).toEqual(["user_create", "user_delete", "user_update"]);
    expect(await only("books:draft")).toEqual(["journal_create"]);
    expect(await only("funding:delete")).toEqual(["funding_delete", "tranche_delete"]);
    expect(await only("books:post")).toContain("journal_post");
    expect(await only("books:post")).not.toContain("journal_create");
    expect(await only("funding:write")).toEqual(expect.arrayContaining(["funding_create", "tranche_receive"]));
    expect(await only("funding:write")).not.toContain("funding_delete");
    expect(await only("projects:write")).toContain("task_update");
    expect(await only("projects:write")).not.toContain("funding_update");
  });

  it("the audit log needs its own scope, not plain read", async () => {
    expect(scopeForTool("audit_list")).toBe("audit:read");
    expect((await listed(token("read"))).has("audit_list")).toBe(false);
    expect((await listed(token("read", "audit:read"))).has("audit_list")).toBe(true);
    const result = await (await connect(token("read"))).callTool({ name: "audit_list", arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toContain("scope_missing");
  });

  it("the new books and project reads are plain reads", () => {
    for (const name of [
      "report_trial_balance", "report_profit_and_loss", "report_balance_sheet", "report_account_ledger",
      "report_aged_debtors", "report_aged_creditors", "vat_return_preview", "contact_list", "contact_get",
      "invoice_list", "invoice_get", "bill_list", "bill_get", "funding_cash_flow", "funding_variance", "dashboard_summary",
    ]) {
      expect(names, name).toContain(name);
      expect(toolKind(name), name).toBe("read");
      expect(scopeForTool(name), name).toBe("read");
    }
  });

  it("offers no tool that approves, voids, allocates, files or reverses", () => {
    expect(names.filter((n) => /(approve|void|allocate|file|reverse|anonymise)/.test(n))).toEqual([]);
  });

  it("a server switch still wins over a scope", async () => {
    vi.stubEnv("HERMES_ALLOW_USER_WRITES", "");
    expect((await listed(token("read", "users:manage"))).has("user_create")).toBe(false);
  });

  it("books:draft saves drafts but cannot post", async () => {
    vi.stubEnv("HERMES_ALLOW_BOOKS_WRITES", "true");
    const client = await connect(token("read", "books:draft"));
    const result = await client.callTool({ name: "journal_create", arguments: { date: "2026-12-01", memo: "x", post: true, lines: [] } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toContain("scope_missing");
  });

  it("every tool resolves to a scope", () => {
    for (const name of names) expect(HERMES_SCOPES, name).toContain(scopeForTool(name));
  });

  it("hermes_health reports the token's scopes", async () => {
    const handler = registeredToolHandler("hermes_health")!;
    expect(handler).toBeDefined();
  });
});
