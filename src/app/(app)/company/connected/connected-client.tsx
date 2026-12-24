"use client";

import { useState } from "react";
import Link from "next/link";
import { Building2, Plus } from "lucide-react";
import { Topbar } from "@/components/layout/topbar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { formatMoney } from "@/lib/currency";
import { formatPence, sumPence } from "@/lib/money";
import { describeConnection } from "@/lib/accounting/connected-company";
import type { SerializedConnectedCompany } from "@/lib/accounting/connected-companies";
import { ConnectedCompanyDialog } from "./connected-company-dialog";

interface Props {
  companies: SerializedConnectedCompany[];
  contacts: { id: string; name: string }[];
  accounts: { id: string; code: string; name: string }[];
  canEdit: boolean;
}

export function ConnectedClient({ companies, contacts, accounts, canEdit }: Props) {
  const [editing, setEditing] = useState<SerializedConnectedCompany | "new" | null>(null);

  const add = canEdit ? (
    <Button size="sm" onClick={() => setEditing("new")}>
      <Plus className="w-3.5 h-3.5" /> Add company
    </Button>
  ) : null;
  const amount = (value: number) => (value === 0 ? "—" : formatPence(value));

  // Under the pounds, what is really owed when the loan is in another currency.
  const abroad = ({ foreign }: SerializedConnectedCompany, key: "owedToUs" | "owedByUs") =>
    foreign && foreign[key] !== 0 ? (
      <span className="block text-xs text-muted-foreground">{formatMoney(foreign[key], foreign.currency)}</span>
    ) : null;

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
          something. Record it from the bank line when you reconcile. The balances here come from those entries. Open a company for its statement and paperwork.
        </p>
        <Card>
          <CardContent className="relative p-0 overflow-x-auto">
            {companies.length === 0 ? (
              <EmptyState
                icon={Building2}
                title="No connected companies"
                description="Add one before recording a loan to it or shares bought in it."
                actionLabel={canEdit ? "Add company" : undefined}
                onAction={canEdit ? () => setEditing("new") : undefined}
              />
            ) : (
              <table className="w-full min-w-[44rem] text-sm">
                <thead className="border-b border-border">
                  <tr className="text-xs text-muted-foreground">
                    <th className="text-left px-5 py-2 font-medium">Company</th>
                    <th className="text-left px-3 py-2 font-medium">Connection</th>
                    <th className="text-right px-3 py-2 font-medium">Invested</th>
                    <th className="text-right px-3 py-2 font-medium">They owe us</th>
                    <th className="text-right px-3 py-2 font-medium">We owe them</th>
                    {canEdit && <th className="px-5 py-2"><span className="sr-only">Edit</span></th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {companies.map((c) => (
                    <tr key={c.id} className={c.isArchived ? "opacity-60" : ""}>
                      <td className="px-5 py-3">
                        <Link href={`/company/connected/${c.id}`} className="font-medium hover:text-primary hover:underline">
                          {c.name}
                        </Link>{" "}
                        {c.isArchived && (
                          <Badge variant="neutral" size="sm">
                            Archived
                          </Badge>
                        )}
                        <span className="block text-xs text-muted-foreground">
                          {[c.country, c.registrationNumber, c.contactName && `Contact: ${c.contactName}`].filter(Boolean).join(" · ")}
                        </span>
                      </td>
                      <td className="px-3 py-3">{describeConnection(c)}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{amount(c.invested)}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{amount(c.owedToUs)}{abroad(c, "owedToUs")}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{amount(c.owedByUs)}{abroad(c, "owedByUs")}</td>
                      {canEdit && (
                        <td className="px-5 py-3 text-right">
                          <Button variant="ghost" size="sm" aria-label={`Edit ${c.name}`} onClick={() => setEditing(c)}>
                            Edit
                          </Button>
                        </td>
                      )}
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
                    <td className="px-3 py-3 text-right tabular-nums">{amount(sumPence(companies.map((c) => c.owedByUs)))}</td>
                    {canEdit && <td />}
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

      {editing && (
        <ConnectedCompanyDialog
          company={editing === "new" ? null : editing}
          contacts={contacts}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
