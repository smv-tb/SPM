import { AsyncLocalStorage } from "node:async_hooks";
import type { AuditActor } from "@/lib/audit";

/**
 * Who is calling Hermes right now: the token that opened the session, with the
 * scopes it was issued. Tool handlers read it (never the arguments) to decide
 * what they may do and who to name in the audit log.
 */
export interface HermesPrincipal {
  /** `ApiToken.id`, or null for the legacy shared token and the local stdio server. */
  tokenId: string | null;
  /** What the audit log and alerts call the caller. */
  name: string;
  scopes: ReadonlySet<string>;
}

const store = new AsyncLocalStorage<HermesPrincipal>();

export const runAsPrincipal = <T>(principal: HermesPrincipal, fn: () => T): T => store.run(principal, fn);
export const currentPrincipal = (): HermesPrincipal | null => store.getStore() ?? null;

/** The actor to write on an audit row for whatever Hermes is doing right now. */
export function hermesActor(): AuditActor {
  return { type: "HERMES", label: currentPrincipal()?.name ?? null };
}
