"use client";

import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { clientFetch } from "@/lib/client-fetch";
import { DEFAULT_SCOPES, HERMES_SCOPES, SCOPE_INFO } from "@/hermes/scopes";

interface TokenRow {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  allowedIps: string[];
  createdByLabel: string | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "never");
const statusOf = (t: TokenRow, now: number) => (t.revokedAt ? "Revoked" : new Date(t.expiresAt).getTime() <= now ? "Expired" : "Active");

/** Issue, list and revoke Hermes tokens. The secret is shown once, here, and is not stored anywhere that can show it again. */
export function ApiTokensManager() {
  const [tokens, setTokens] = useState<TokenRow[] | null>(null);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([...DEFAULT_SCOPES]);
  const [ips, setIps] = useState("");
  const [days, setDays] = useState(90);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null);
  const [now] = useState(() => Date.now());

  const load = useCallback(async () => {
    const res = await clientFetch("/api/api-tokens");
    if (res.ok) setTokens((await res.json()).data);
    else toast.error("Could not load the tokens");
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const toggle = (scope: string) => setScopes((s) => (s.includes(scope) ? s.filter((x) => x !== scope) : [...s, scope]));

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await clientFetch("/api/api-tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, scopes, allowedIps: ips.split(/[\s,]+/).filter(Boolean), expiresInDays: days }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const first = Object.values(body?.details?.fieldErrors ?? {}).flat()[0] as string | undefined;
        toast.error(first ?? body?.error ?? "Could not create the token");
        return;
      }
      setIssued({ name: body.data.name, token: body.token });
      setName("");
      setScopes([...DEFAULT_SCOPES]);
      setIps("");
      void load();
    } finally {
      setBusy(false);
    }
  }

  async function revoke(t: TokenRow) {
    if (!window.confirm(`Revoke "${t.name}" (${t.prefix})? Anything using it stops working at once. This cannot be undone.`)) return;
    const res = await clientFetch(`/api/api-tokens/${t.id}`, { method: "DELETE" });
    if (res.ok) {
      toast.success("Token revoked");
      void load();
    } else toast.error("Could not revoke the token");
  }

  return (
    <div className="space-y-8">
      {issued && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-2">
          <p className="text-sm font-semibold flex items-center gap-2">
            <ShieldAlert className="w-4 h-4" /> Copy the token for “{issued.name}” now. It is shown once and cannot be recovered.
          </p>
          <div className="flex gap-2">
            <code className="flex-1 break-all rounded bg-white border px-2 py-1.5 text-xs">{issued.token}</code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => navigator.clipboard.writeText(issued.token).then(() => toast.success("Copied"), () => toast.error("Copy failed: select it by hand"))}
            >
              <Copy className="w-3.5 h-3.5 mr-1" /> Copy
            </Button>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => setIssued(null)}>
            I have saved it
          </Button>
        </div>
      )}

      <form onSubmit={create} className="space-y-4">
        <h2 className="text-sm font-semibold flex items-center gap-2">
          <KeyRound className="w-4 h-4" /> New token
        </h2>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="text-sm space-y-1 block">
            <span className="font-medium">Name</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. n8n weekly report" maxLength={60} required />
          </label>
          <label className="text-sm space-y-1 block">
            <span className="font-medium">Expires after</span>
            <select className="w-full rounded-md border bg-background px-3 py-2 text-sm" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {[30, 90, 180, 365].map((d) => (
                <option key={d} value={d}>
                  {d} days
                </option>
              ))}
            </select>
          </label>
        </div>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">What it may do</legend>
          {HERMES_SCOPES.map((scope) => (
            <label key={scope} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={scopes.includes(scope)} onChange={() => toggle(scope)} />
              <span>
                <span className="font-medium">{SCOPE_INFO[scope].label}</span>
                {SCOPE_INFO[scope].sensitive && <span className="ml-2 rounded bg-amber-100 px-1.5 text-xs text-amber-800">sensitive</span>}
                <span className="block text-muted-foreground">{SCOPE_INFO[scope].description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <label className="text-sm space-y-1 block">
          <span className="font-medium">Only from these addresses</span>
          <Input value={ips} onChange={(e) => setIps(e.target.value)} placeholder="203.0.113.7, 10.0.0.0/24 — leave empty for any address" />
          <span className="block text-muted-foreground">Addresses or IPv4 ranges, separated by spaces or commas. An address you list is the only place the token will work from.</span>
        </label>
        <Button type="submit" disabled={busy || scopes.length === 0}>
          Create token
        </Button>
      </form>

      <div className="space-y-2">
        <h2 className="text-sm font-semibold">Tokens</h2>
        {tokens === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : tokens.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet. Until you make one, Hermes uses the old shared HERMES_API_TOKEN, which can edit project and funding data.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-border text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Name</th>
                  <th className="py-2 pr-3">Scopes</th>
                  <th className="py-2 pr-3">Addresses</th>
                  <th className="py-2 pr-3">Expires</th>
                  <th className="py-2 pr-3">Last used</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {tokens.map((t) => {
                  const status = statusOf(t, now);
                  return (
                    <tr key={t.id} className={status === "Active" ? "" : "text-muted-foreground"}>
                      <td className="py-2 pr-3">
                        <span className="font-medium">{t.name}</span>
                        <span className="block text-xs">svp_{t.prefix}… · by {t.createdByLabel ?? "a deleted user"}</span>
                      </td>
                      <td className="py-2 pr-3">{t.scopes.join(", ")}</td>
                      <td className="py-2 pr-3">{t.allowedIps.length ? t.allowedIps.join(", ") : "any"}</td>
                      <td className="py-2 pr-3">{when(t.expiresAt)}</td>
                      <td className="py-2 pr-3">
                        {when(t.lastUsedAt)}
                        {t.lastUsedIp && <span className="block text-xs">{t.lastUsedIp}</span>}
                      </td>
                      <td className="py-2 pr-3">{status}</td>
                      <td className="py-2 text-right">
                        {status === "Active" && (
                          <Button type="button" variant="outline" size="sm" onClick={() => revoke(t)}>
                            Revoke
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
