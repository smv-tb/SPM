"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Building2, Plus } from "lucide-react";
import { Topbar } from "@/components/layout/topbar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { FormLabel } from "@/components/ui/form-label";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { Textarea } from "@/components/ui/textarea";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence, sumPence } from "@/lib/money";
import { RELATIONSHIPS, RELATIONSHIP_LABEL, type Relationship } from "@/lib/accounting/connected-company";
import type { SerializedConnectedCompany } from "@/lib/accounting/connected-companies";

interface Props {
  companies: SerializedConnectedCompany[];
  contacts: { id: string; name: string }[];
  accounts: { id: string; code: string; name: string }[];
  canEdit: boolean;
}

interface Editing {
  id: string | null;
  isArchived: boolean;
  name: string;
  country: string;
  registrationNumber: string;
  relationship: Relationship | "";
  percentHeld: string;
  connectedFrom: string;
  connectedTo: string;
  contactId: string;
  notes: string;
}

const BLANK: Editing = {
  id: null,
  isArchived: false,
  name: "",
  country: "",
  registrationNumber: "",
  relationship: "",
  percentHeld: "",
  connectedFrom: "",
  connectedTo: "",
  contactId: "",
  notes: "",
};

const describe = (c: SerializedConnectedCompany) =>
  `${RELATIONSHIP_LABEL[c.relationship]}${c.percentHeld ? ` · ${c.percentHeld}%` : ""}`;

export function ConnectedClient({ companies, contacts, accounts, canEdit }: Props) {
  const router = useRouter();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function open(company?: SerializedConnectedCompany) {
    setError("");
    setEditing(
      company
        ? {
            id: company.id,
            isArchived: company.isArchived,
            name: company.name,
            country: company.country,
            registrationNumber: company.registrationNumber ?? "",
            relationship: company.relationship,
            percentHeld: company.percentHeld ?? "",
            connectedFrom: company.connectedFrom ?? "",
            connectedTo: company.connectedTo ?? "",
            contactId: company.contactId ?? "",
            notes: company.notes ?? "",
          }
        : BLANK
    );
  }

  async function send(path: string, method: "POST" | "PATCH" | "DELETE", body?: object) {
    setBusy(true);
    setError("");
    const res = await clientFetch(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    setBusy(false);
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const field = Object.values((payload.details?.fieldErrors ?? {}) as Record<string, string[]>)[0]?.[0];
      setError(field ?? payload.error ?? `Request failed (${res.status})`);
      return;
    }
    setEditing(null);
    router.refresh();
  }

  function save(e: Editing) {
    const body = {
      name: e.name,
      country: e.country,
      registrationNumber: e.registrationNumber || null,
      relationship: e.relationship,
      percentHeld: e.percentHeld.trim() || null,
      connectedFrom: e.connectedFrom || null,
      connectedTo: e.connectedTo || null,
      contactId: e.contactId || null,
      notes: e.notes || null,
    };
    void (e.id
      ? send(`/api/company/connected-companies/${e.id}`, "PATCH", body)
      : send("/api/company/connected-companies", "POST", body));
  }

  const add = canEdit ? (
    <Button size="sm" onClick={() => open()}>
      <Plus className="w-3.5 h-3.5" /> Add company
    </Button>
  ) : null;
  const amount = (value: number) => (value === 0 ? "—" : formatPence(value));

  return (
    <>
      <Topbar
        title="Connected companies"
        subtitle="Companies you own, that own you, or that share your owner"
        breadcrumbs={[{ label: "Company", href: "/company/shares" }, { label: "Connected companies", href: "/company/connected" }]}
        actions={companies.length > 0 ? add : null}
      />
      <main className="flex-1 overflow-auto p-6 space-y-5">
        <p className="text-sm text-muted-foreground max-w-3xl">
          Each one is a separate company with books of its own, so money sent to it is a loan, shares or a payment for
          something. Record it from the bank line when you reconcile. The balances here come from those entries.
        </p>
        <Card>
          <CardContent className="p-0 overflow-x-auto">
            {companies.length === 0 ? (
              <EmptyState
                icon={Building2}
                title="No connected companies"
                description="Add one before recording a loan to it or shares bought in it."
                actionLabel={canEdit ? "Add company" : undefined}
                onAction={canEdit ? () => open() : undefined}
              />
            ) : (
              <table className="w-full min-w-[44rem] text-sm">
                <thead className="border-b border-border">
                  <tr className="text-xs text-muted-foreground">
                    <th className="text-left px-5 py-2 font-medium">Company</th>
                    <th className="text-left px-3 py-2 font-medium">Connection</th>
                    <th className="text-right px-3 py-2 font-medium">Invested</th>
                    <th className="text-right px-3 py-2 font-medium">They owe us</th>
                    <th className="text-right px-5 py-2 font-medium">We owe them</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {companies.map((c) => (
                    <tr key={c.id} className={c.isArchived ? "opacity-60" : ""}>
                      <td className="px-5 py-3">
                        {canEdit ? (
                          <button type="button" className="font-medium text-left hover:text-primary" onClick={() => open(c)}>
                            {c.name}
                          </button>
                        ) : (
                          <span className="font-medium">{c.name}</span>
                        )}{" "}
                        {c.isArchived && (
                          <Badge variant="neutral" size="sm">
                            Archived
                          </Badge>
                        )}
                        <span className="block text-xs text-muted-foreground">
                          {[c.country, c.registrationNumber, c.contactName && `Contact: ${c.contactName}`].filter(Boolean).join(" · ")}
                        </span>
                      </td>
                      <td className="px-3 py-3">{describe(c)}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{amount(c.invested)}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{amount(c.owedToUs)}</td>
                      <td className="px-5 py-3 text-right tabular-nums">{amount(c.owedByUs)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-border bg-muted/30 font-semibold">
                  <tr>
                    <td className="px-5 py-3" colSpan={2}>
                      Total
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">{amount(sumPence(companies.map((c) => c.invested)))}</td>
                    <td className="px-3 py-3 text-right tabular-nums">{amount(sumPence(companies.map((c) => c.owedToUs)))}</td>
                    <td className="px-5 py-3 text-right tabular-nums">{amount(sumPence(companies.map((c) => c.owedByUs)))}</td>
                  </tr>
                </tfoot>
              </table>
            )}
          </CardContent>
        </Card>
        {companies.length > 0 && (
          <p className="text-xs text-muted-foreground">
            In the ledger:{" "}
            {accounts.map((a, i) => (
              <span key={a.id}>
                {i > 0 && ", "}
                <Link href={`/books/accounts/${a.id}`} className="hover:underline">
                  {a.code} {a.name}
                </Link>
              </span>
            ))}
            .
          </p>
        )}
      </main>

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-w-2xl">
          {editing && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                save(editing);
              }}
            >
              <DialogHeader>
                <DialogTitle>{editing.id ? "Edit connected company" : "Add connected company"}</DialogTitle>
              </DialogHeader>
              <div className="space-y-3 max-h-[60vh] overflow-auto px-1 -mx-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <FormLabel htmlFor="connected-name">Name</FormLabel>
                    <Input
                      id="connected-name"
                      required
                      maxLength={200}
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    />
                  </div>
                  <div>
                    <FormLabel htmlFor="connected-country">Country of registration</FormLabel>
                    <Input
                      id="connected-country"
                      required
                      maxLength={100}
                      value={editing.country}
                      onChange={(e) => setEditing({ ...editing, country: e.target.value })}
                    />
                  </div>
                  <div>
                    <FormLabel htmlFor="connected-relationship">Connection</FormLabel>
                    <Select
                      id="connected-relationship"
                      required
                      value={editing.relationship}
                      onChange={(e) => setEditing({ ...editing, relationship: e.target.value as Relationship })}
                    >
                      <option value="" disabled>
                        Choose…
                      </option>
                      {RELATIONSHIPS.map((r) => (
                        <option key={r} value={r}>
                          {RELATIONSHIP_LABEL[r]}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <FormLabel htmlFor="connected-percent">
                      Percentage of shares held{editing.relationship === "SUBSIDIARY" ? "" : " (optional)"}
                    </FormLabel>
                    <Input
                      id="connected-percent"
                      inputMode="decimal"
                      placeholder="100"
                      required={editing.relationship === "SUBSIDIARY"}
                      value={editing.percentHeld}
                      onChange={(e) => setEditing({ ...editing, percentHeld: e.target.value })}
                    />
                  </div>
                  <div>
                    <FormLabel htmlFor="connected-number">Registration number (optional)</FormLabel>
                    <Input
                      id="connected-number"
                      maxLength={50}
                      value={editing.registrationNumber}
                      onChange={(e) => setEditing({ ...editing, registrationNumber: e.target.value })}
                    />
                  </div>
                  <div>
                    <FormLabel htmlFor="connected-contact">Contact (optional)</FormLabel>
                    <Select
                      id="connected-contact"
                      value={editing.contactId}
                      onChange={(e) => setEditing({ ...editing, contactId: e.target.value })}
                    >
                      <option value="">Not a customer or supplier</option>
                      {contacts.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <FormLabel htmlFor="connected-from">Connected from (optional)</FormLabel>
                    <Input
                      id="connected-from"
                      type="date"
                      value={editing.connectedFrom}
                      onChange={(e) => setEditing({ ...editing, connectedFrom: e.target.value })}
                    />
                  </div>
                  <div>
                    <FormLabel htmlFor="connected-to">Until (optional)</FormLabel>
                    <Input
                      id="connected-to"
                      type="date"
                      value={editing.connectedTo}
                      onChange={(e) => setEditing({ ...editing, connectedTo: e.target.value })}
                    />
                  </div>
                </div>
                <div>
                  <FormLabel htmlFor="connected-notes">Notes (optional)</FormLabel>
                  <Textarea
                    id="connected-notes"
                    rows={3}
                    maxLength={2000}
                    value={editing.notes}
                    onChange={(e) => setEditing({ ...editing, notes: e.target.value })}
                  />
                </div>
              </div>
              {error && (
                <p role="alert" className="mt-3 text-sm text-red-600">
                  {error}
                </p>
              )}
              <DialogFooter className="justify-between mt-4">
                <div className="flex gap-2">
                  {editing.id && (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        onClick={async () => {
                          if (await confirmDialog(`Delete ${editing.name}? This only works if it has nothing in the books.`)) {
                            await send(`/api/company/connected-companies/${editing.id}`, "DELETE");
                          }
                        }}
                      >
                        Delete
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          send(`/api/company/connected-companies/${editing.id}`, "PATCH", { isArchived: !editing.isArchived })
                        }
                      >
                        {editing.isArchived ? "Restore" : "Archive"}
                      </Button>
                    </>
                  )}
                </div>
                <div className="flex gap-2">
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={busy}>
                    {editing.id ? "Save" : "Add company"}
                  </Button>
                </div>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
