"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { FormLabel } from "@/components/ui/form-label";
import { formatMoney } from "@/lib/currency";
import { formatDate } from "@/lib/utils";
import { downloadCSV } from "@/lib/export-csv";
import {
  bankReconciliationColumn,
  bankReconciliationCsv,
  bankReconciliationNote,
  bankReconciliationRows,
  bankReconciliationSterling,
  bankReconciliationWarning,
  type BankReconciliationReport,
} from "@/lib/accounting/bank-reconciliation-report";
import type { SerializedBankAccount } from "@/lib/accounting/serialize";
import { Download, FileText } from "lucide-react";

interface Props {
  account: SerializedBankAccount;
  report: BankReconciliationReport;
  /** The statement balance typed in, as typed. */
  balance: string;
  problem: string | null;
}

export function ReportClient({ account, report, balance: initialBalance, problem }: Props) {
  const router = useRouter();
  const [asAt, setAsAt] = useState(report.asAt);
  const [balance, setBalance] = useState(initialBalance);
  const owed = account.kind === "CREDIT_CARD";
  const path = `/books/bank/${account.id}/report`;
  const warning = bankReconciliationWarning(report);
  const queryOf = (date: string, amount: string) =>
    new URLSearchParams({ asAt: date, ...(amount.trim() ? { balance: amount.trim() } : {}) });

  return (
    <>
      <Topbar
        title="Bank reconciliation"
        subtitle={`${account.name} as at ${formatDate(report.asAt)}`}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Bank", href: "/books/bank" },
          { label: account.name, href: `/books/bank/${account.id}` },
          { label: "Reconciliation report", href: path },
        ]}
        actions={
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                downloadCSV(
                  bankReconciliationCsv(report, owed),
                  `bank-reconciliation-${account.ledgerAccountCode}-${report.asAt}.csv`
                )
              }
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </Button>
            <Button variant="outline" size="sm" asChild>
              <a
                href={`/api/books/bank-accounts/${account.id}/reconciliation-report/pdf?${queryOf(report.asAt, initialBalance)}`}
                target="_blank"
                rel="noreferrer"
              >
                <FileText className="w-3.5 h-3.5" /> PDF
              </a>
            </Button>
          </div>
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            router.push(`${path}?${queryOf(asAt, balance)}`);
          }}
        >
          <div>
            <FormLabel htmlFor="rec-as-at">As at</FormLabel>
            <Input id="rec-as-at" type="date" required value={asAt} onChange={(e) => setAsAt(e.target.value)} />
          </div>
          {report.balanceSource !== "STATEMENT" && (
            <div>
              <FormLabel htmlFor="rec-balance">{owed ? "Owed per the statement" : "Balance on the statement"}</FormLabel>
              <Input
                id="rec-balance"
                inputMode="decimal"
                placeholder="0.00"
                value={balance}
                onChange={(e) => setBalance(e.target.value)}
              />
            </div>
          )}
          <Button type="submit" variant="outline">
            Show
          </Button>
        </form>

        {problem && <p className="text-sm text-red-600">{problem}</p>}

        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-sm ${
            report.status === "AGREES"
              ? "bg-emerald-50 border-emerald-200 text-emerald-800"
              : "bg-amber-50 border-amber-200 text-amber-800"
          }`}
        >
          {[bankReconciliationNote(report), bankReconciliationSterling(report)].filter(Boolean).join(" ")}
        </div>
        {warning && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-800">{warning}</div>
        )}

        <Card>
          <CardContent className="px-0 py-0 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="px-5 py-3 text-left font-semibold">Item</th>
                  <th className="px-5 py-3 text-right font-semibold">{bankReconciliationColumn(report, owed)}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {bankReconciliationRows(report, owed).map((row, i) => (
                  <tr
                    key={i}
                    className={
                      row.kind === "detail"
                        ? "text-muted-foreground"
                        : row.kind === "line"
                          ? ""
                          : "font-semibold"
                    }
                  >
                    <td className={`py-2 pr-5 ${row.kind === "detail" ? "pl-10" : "pl-5"}`}>{row.label}</td>
                    <td className="px-5 py-2 text-right tabular-nums whitespace-nowrap">
                      {row.amounts[0] === null ? "" : formatMoney(row.amounts[0], report.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      </main>
    </>
  );
}
