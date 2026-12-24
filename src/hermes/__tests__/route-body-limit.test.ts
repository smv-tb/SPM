import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const auth = vi.fn();
vi.mock("@/hermes/auth", () => ({ withHermesAuth: (req: Request) => auth(req) }));

import { POST } from "@/app/api/hermes/route";

const principal = { tokenId: "t", name: "test", scopes: new Set(["read"]) };
const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } },
});
const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  POST(
    new Request("http://localhost/api/hermes", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body,
      // @ts-expect-error -- needed by Node for a streamed body
      duplex: "half",
    })
  );

describe("/api/hermes request size", () => {
  it("refuses an unauthenticated caller before reading the body", async () => {
    auth.mockResolvedValueOnce({ ok: false, error: "Unauthorized" });
    expect((await post("x".repeat(2 * 1024 * 1024))).status).toBe(401);
  });

  it("refuses a body over 1 MiB, declared or streamed", async () => {
    auth.mockResolvedValue({ ok: true, principal });
    expect((await post("x".repeat(1024 * 1024 + 1))).status).toBe(413);
    const chunk = new TextEncoder().encode("x".repeat(256 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 5; i++) c.enqueue(chunk);
        c.close();
      },
    });
    expect((await post(stream)).status).toBe(413);
  });

  it("passes a normal request through to the transport", async () => {
    auth.mockResolvedValue({ ok: true, principal });
    const res = await post(initialize);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeTruthy();
  });
});
