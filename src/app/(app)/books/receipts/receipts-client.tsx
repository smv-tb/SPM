"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { EmptyState } from "@/components/ui/empty-state";
import { RECEIPT_ACCEPT, uploadReceipt } from "@/components/books/ReceiptsPanel";
import { clientFetch } from "@/lib/client-fetch";
import { downloadCSV } from "@/lib/export-csv";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { WAIVER_REASONS } from "@/lib/accounting/receipts";
import type { MissingReceiptRow } from "@/lib/accounting/receipts-query";
import { CheckCircle2, Download, Paperclip } from "lucide-react";

interface Props {
  rows: MissingReceiptRow[];
  filters: { from: string; to: string; all: boolean };
  canEdit: boolean;
}

/** Pence as a plain "1234.56" for the CSV, so a spreadsheet reads it as a number. */
const pounds = (pence: number) => `${Math.trunc(pence / 100)}.${String(pence % 100).padStart(2, "0")}`;

export function ReceiptsClient({ rows, filters, canEdit }: Props) {
  const router = useRouter();
  const [from, setFrom] = useState(filters.from);
  const [to, setTo] = useState(filters.to);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const total = rows.reduce((sum, r) => sum + r.amount, 0);

  function apply(next: { from: string; to: string; all?: boolean }) {
    const params = new URLSearchParams();
    if (next.all) params.set("period", "all");
    else {
      if (next.from) params.set("from", next.from);
      if (next.to) params.set("to", next.to);
      if (!next.from && !next.to) params.set("period", "all");
    }
    router.push(`/books/receipts?${params}`);
  }

  async function attach(row: MissingReceiptRow, file: File) {
    setBusy(row.entryId);
    setMessage(null);
    const refused = await uploadReceipt(row.entryId, file);
    setBusy(null);
    setMessage(refused ? { tone: "error", text: refused } : { tone: "ok", text: `Receipt attached to “${row.memo}”.` });
    router.refresh();
  }

  async function waive(row: MissingReceiptRow, reason: string) {
    setBusy(row.entryId);
    setMessage(null);
    const res = await clientFetch(`/api/books/journals/${row.entryId}/receipt-waiver`, {
      method: "PUT",
      body: JSON.stringify({ reason }),
    });
    setBusy(null);
    if (!res.ok) {
      setMessage({ tone: "error", text: (await res.json().catch(() => ({}))).error ?? "Could not record that" });
      return;
    }
    setMessage({ tone: "ok", text: `“${row.memo}” marked as needing no receipt.` });
    router.refresh();
  }

  function exportCsv() {
    downloadCSV(
      rows.map((r) => ({
        date: r.date,
        journal: r.number ?? "",
        description: r.memo,
        reference: r.reference ?? "",
        accounts: r.accounts.join("; "),
        paidFrom: r.paidFrom.join("; "),
        amount: pounds(r.amount),
      })),
      `missing-receipts${filters.from ? `-from-${filters.from}` : ""}${filters.to ? `-to-${filters.to}` : ""}.csv`,
      [
        { key: "date", label: "Date" },
        { key: "journal", label: "Journal" },
        { key: "description", label: "Description" },
        { key: "reference", label: "Reference" },
        { key: "accounts", label: "Spent on" },
        { key: "paidFrom", label: "Paid from" },
        { key: "amount", label: "Amount" },
      ]
    );
  }

  const period = filters.all
    ? "all dates"
    : filters.from && filters.to
      ? `${formatDate(filters.from)} to ${formatDate(filters.to)}`
      : filters.from
        ? `since ${formatDate(filters.from)}`
        : `up to ${formatDate(filters.to)}`;

  return (
    <>
      <Topbar
        title="Missing receipts"
        subtitle="Posted spending with no proof of expense attached"
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Missing receipts", href: "/books/receipts" },
        ]}
        actions={
          rows.length > 0 ? (
            <Button variant="outline" size="sm" onClick={exportCsv}>
              <Download className="w-3.5 h-3.5" /> CSV
            </Button>
          ) : null
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <Card>
          <CardContent className="p-4 flex flex-wrap items-end gap-3">
            <div>
              <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="from">
                From
              </label>
              <Input id="from" type="date" className="w-44" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="to">
                To
              </label>
              <Input id="to" type="date" className="w-44" value={to} onChange={(e) => setTo(e.target.value)} />
            </div>
            <Button variant="outline" size="sm" onClick={() => apply({ from, to })}>
              Apply
            </Button>
            {!filters.all && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setFrom("");
                  setTo("");
                  apply({ from: "", to: "", all: true });
                }}
              >
                All dates
              </Button>
            )}
          </CardContent>
        </Card>

        <p className="text-sm text-muted-foreground">
          {rows.length === 0
            ? `Every posted expense ${period === "all dates" ? "" : `${period} `}has a receipt or a reason it needs none.`
            : `${rows.length} journal${rows.length === 1 ? "" : "s"} ${period}, ${formatPence(total)} of spending, with no receipt. Attach the receipt, or say why none is needed (a bank charge, payroll, depreciation). HMRC expects records to be kept for six years.`}
        </p>

        {message && (
          <div
            className={
              message.tone === "ok"
                ? "rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm text-emerald-700"
                : "rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700"
            }
          >
            {message.text}
          </div>
        )}

        <Card>
          <CardContent className="px-0 pb-0">
            {rows.length === 0 ? (
              <EmptyState icon={CheckCircle2} title="No missing receipts" description="Nothing to chase for this period." />
            ) : (
              // relative: contains the sr-only file inputs, which otherwise widen the whole page on phones.
              <div className="relative overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-border">
                    <tr>
                      <th className="text-left px-5 py-2 text-xs font-medium text-muted-foreground w-28">Date</th>
                      <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground">Description</th>
                      <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground">Spent on</th>
                      <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground">Paid from</th>
                      <th className="text-right px-3 py-2 text-xs font-medium text-muted-foreground w-28">Amount</th>
                      {canEdit && <th className="px-5 py-2 w-64" aria-label="Actions" />}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {rows.map((row) => (
                      <tr key={row.entryId} className="hover:bg-muted/20 align-top">
                        <td className="px-5 py-3 whitespace-nowrap">{formatDate(row.date)}</td>
                        <td className="px-3 py-3">
                          <Link href={`/books/journals/${row.entryId}#receipts`} className="font-medium hover:text-primary">
                            {row.number ? <span className="tabular-nums text-muted-foreground">#{row.number} </span> : null}
                            {row.memo}
                          </Link>
                          {row.bill && <span className="block text-xs text-muted-foreground">Bill: {row.bill.label}</span>}
                        </td>
                        <td className="px-3 py-3 text-muted-foreground">{row.accounts.join(", ")}</td>
                        <td className="px-3 py-3 text-muted-foreground">{row.paidFrom.join(", ")}</td>
                        <td className="px-3 py-3 text-right tabular-nums">{formatPence(row.amount)}</td>
                        {canEdit && (
                          <td className="px-5 py-3">
                            {row.bill ? (
                              <Link href={`/books/bills/${row.bill.id}`} className="text-primary hover:underline">
                                Attach on the bill
                              </Link>
                            ) : (
                              <div className="flex flex-wrap items-center gap-2">
                                <label
                                  className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-md border border-input text-sm cursor-pointer hover:bg-muted/40 ${busy === row.entryId ? "opacity-50 pointer-events-none" : ""}`}
                                >
                                  <Paperclip className="w-3.5 h-3.5" aria-hidden /> Attach
                                  <input
                                    type="file"
                                    accept={RECEIPT_ACCEPT}
                                    className="sr-only"
                                    aria-label={`Receipt for ${row.memo}`}
                                    disabled={busy !== null}
                                    onChange={(e) => {
                                      const file = e.target.files?.[0];
                                      e.target.value = "";
                                      if (file) void attach(row, file);
                                    }}
                                  />
                                </label>
                                <Select
                                  aria-label={`No receipt needed for ${row.memo}`}
                                  className="w-40 h-8"
                                  value=""
                                  disabled={busy !== null}
                                  onChange={(e) => e.target.value && void waive(row, e.target.value)}
                                >
                                  <option value="">None needed…</option>
                                  {WAIVER_REASONS.map((reason) => (
                                    <option key={reason} value={reason}>
                                      {reason.split(":")[0]}
                                    </option>
                                  ))}
                                </Select>
                              </div>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="border-t border-border bg-muted/30">
                    <tr className="font-semibold">
                      <td className="px-5 py-3" colSpan={4}>
                        Total
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">{formatPence(total)}</td>
                      {canEdit && <td />}
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
        {canEdit && (
          <p className="text-xs text-muted-foreground">
            For any other reason, open the journal and choose “No receipt needed…”.
          </p>
        )}
      </main>
    </>
  );
}
