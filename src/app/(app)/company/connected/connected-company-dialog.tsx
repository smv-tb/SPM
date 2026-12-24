"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormLabel } from "@/components/ui/form-label";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { Textarea } from "@/components/ui/textarea";
import { clientFetch } from "@/lib/client-fetch";
import { BASE_CURRENCY, CURRENCY_LABEL, FOREIGN_CURRENCIES } from "@/lib/currency";
import { MAX_LOAN_TERMS, RELATIONSHIPS, RELATIONSHIP_LABEL, type Relationship } from "@/lib/accounting/connected-company";
import type { SerializedConnectedCompany } from "@/lib/accounting/connected-companies";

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
  loanCurrency: string;
  loanTerms: string;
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
  loanCurrency: BASE_CURRENCY,
  loanTerms: "",
  notes: "",
};

const editable = (company: SerializedConnectedCompany): Editing => ({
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
  loanCurrency: company.loanCurrency,
  loanTerms: company.loanTerms ?? "",
  notes: company.notes ?? "",
});

interface Props {
  /** The company to change, or null to add one. */
  company: SerializedConnectedCompany | null;
  contacts: { id: string; name: string }[];
  onClose: () => void;
  /** Where to go once it is deleted; otherwise the page reloads. */
  onDeleted?: () => void;
}

/** Adding or changing a connected company. Render it only while it is open. */
export function ConnectedCompanyDialog({ company, contacts, onClose, onDeleted }: Props) {
  const router = useRouter();
  const [editing, setEditing] = useState<Editing>(() => (company ? editable(company) : BLANK));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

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
    onClose();
    if (method === "DELETE" && onDeleted) onDeleted();
    else router.refresh();
  }

  function save() {
    const e = editing;
    const body = {
      name: e.name,
      country: e.country,
      registrationNumber: e.registrationNumber || null,
      relationship: e.relationship,
      percentHeld: e.percentHeld.trim() || null,
      connectedFrom: e.connectedFrom || null,
      connectedTo: e.connectedTo || null,
      contactId: e.contactId || null,
      loanCurrency: e.loanCurrency,
      loanTerms: e.loanTerms || null,
      notes: e.notes || null,
    };
    void (e.id
      ? send(`/api/company/connected-companies/${e.id}`, "PATCH", body)
      : send("/api/company/connected-companies", "POST", body));
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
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
              <FormLabel htmlFor="connected-loan-currency">Loans are agreed in</FormLabel>
              <Select
                id="connected-loan-currency"
                className="sm:w-1/2"
                value={editing.loanCurrency}
                onChange={(e) => setEditing({ ...editing, loanCurrency: e.target.value })}
              >
                <option value={BASE_CURRENCY}>GBP — Pound sterling</option>
                {FOREIGN_CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c} — {CURRENCY_LABEL[c]}
                  </option>
                ))}
              </Select>
              <p className="mt-1 text-xs text-muted-foreground">
                The currency the agreement says is owed back, whichever account pays it. Choose another currency only if the
                agreement does: the loan is then restated at each year-end rate. It is fixed once a loan is recorded.
              </p>
            </div>
            <div>
              <FormLabel htmlFor="connected-terms">Loan terms (optional)</FormLabel>
              <Textarea
                id="connected-terms"
                rows={2}
                maxLength={MAX_LOAN_TERMS}
                placeholder="Interest rate, and when it is to be repaid"
                value={editing.loanTerms}
                onChange={(e) => setEditing({ ...editing, loanTerms: e.target.value })}
              />
              <p className="mt-1 text-xs text-muted-foreground">
                Printed on its statement. Post any interest yourself, with a journal.
              </p>
            </div>
            <div>
              <FormLabel htmlFor="connected-notes">Notes (optional, not printed)</FormLabel>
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
          <DialogFooter className="flex-wrap justify-between gap-2 mt-4">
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
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {editing.id ? "Save" : "Add company"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
