import { randomUUID } from "node:crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createHermesServer } from "@/hermes/server";
import { withHermesAuth } from "@/hermes/auth";
import { MAX_SESSIONS_PER_TOKEN } from "@/hermes/api-tokens";

export const dynamic = "force-dynamic";

interface HermesSession {
  /** The token that opened it (null: the legacy shared token). Another token may not use it. */
  tokenId: string | null;
  server: Server;
  transport: WebStandardStreamableHTTPServerTransport;
  lastSeen: number;
}

const sessions = new Map<string, HermesSession>();

const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;

function pruneIdleSessions(): void {
  const now = Date.now();
  for (const [sessionId, session] of sessions) {
    if (now - session.lastSeen > SESSION_IDLE_TTL_MS) {
      sessions.delete(sessionId);
      void session.transport.close();
    }
  }
}

/** At most MAX_SESSIONS_PER_TOKEN per token: opening one more closes the longest idle, so an agent that reconnects in a loop cannot pile them up or lock itself out. */
function evictOldestSessions(tokenId: string | null): void {
  const mine = [...sessions.entries()].filter(([, s]) => s.tokenId === tokenId).sort((a, b) => a[1].lastSeen - b[1].lastSeen);
  for (const [sid, s] of mine.slice(0, Math.max(0, mine.length - (MAX_SESSIONS_PER_TOKEN - 1)))) {
    sessions.delete(sid);
    void s.transport.close();
  }
}

function unauthorized(message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 401,
    headers: { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
  });
}

/**
 * The largest request body Hermes reads. The biggest legitimate call is a
 * 200-item bulk update, far below this; without a cap the transport would
 * buffer whatever it is sent.
 */
const MAX_BODY_BYTES = 1024 * 1024;

function tooLarge(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: `Request body over ${MAX_BODY_BYTES} bytes` }, id: null }),
    { status: 413, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * The request with its body read up to MAX_BODY_BYTES, or a 413. A declared
 * Content-Length is checked first; a chunked body is counted as it arrives.
 */
async function withBodyLimit(req: Request): Promise<Request | Response> {
  if (req.method !== "POST" || !req.body) return req;
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      void reader.cancel();
      return tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Request(req.url, { method: req.method, headers: req.headers, body, signal: req.signal });
}

function badRequest(message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }),
    { status: 400, headers: { "Content-Type": "application/json" } }
  );
}

async function handleMcpRequest(incoming: Request): Promise<Response> {
  const auth = await withHermesAuth(incoming);
  if (!auth.ok) return unauthorized(auth.error);
  const { principal } = auth;

  // Authenticated first, so an anonymous caller cannot make us read a megabyte.
  const req = await withBodyLimit(incoming);
  if (req instanceof Response) return req;

  pruneIdleSessions();

  const sessionId = req.headers.get("mcp-session-id") ?? undefined;
  let session = sessionId ? sessions.get(sessionId) : undefined;

  // A session belongs to the token that opened it. Another token gets the same
  // answer as for a session that does not exist.
  if (session && session.tokenId !== principal.tokenId) session = undefined;

  if (!session) {
    if (req.method !== "POST") {
      return badRequest("Bad Request: no valid session found for this request");
    }

    evictOldestSessions(principal.tokenId);
    const server = createHermesServer(principal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        session!.lastSeen = Date.now();
        sessions.set(sid, session!);
      },
      onsessionclosed: (sid) => {
        sessions.delete(sid);
      },
    });
    session = { tokenId: principal.tokenId, server, transport, lastSeen: Date.now() };
    await server.connect(transport);
    return transport.handleRequest(req);
  }

  session.lastSeen = Date.now();
  return session.transport.handleRequest(req);
}

export async function POST(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}

export async function GET(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}

export async function DELETE(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}
