"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { EmptyState } from "@/components/ui/empty-state";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { JournalForm, type BooksAccount, type BooksYear } from "@/components/books/JournalForm";
import { PersonalCostForm } from "@/components/books/PersonalCostForm";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { BookOpen, Plus, Wallet } from "lucide-react";

export interface JournalRow {
  id: string;
  number: number | null;
  date: string;
  memo: string;
  reference: string | null;
  status: string;
  sourceType: string;
  totalDebit: number;
}

interface Props {
  initialEntries: JournalRow[];
  accounts: BooksAccount[];
  companies: { id: string; name: string }[];
  canPost: boolean;
  year: BooksYear;
  /** Opens the form for an accrual or prepayment at this year end. */
  adjustYearEnd: string | null;
  filters: { status: string; from: string; to: string };
  pagination: { page: number; pageSize: number; total: number };
}

export function JournalsClient({ initialEntries, accounts, companies, canPost, year, adjustYearEnd, filters, pagination }: Props) {
  const router = useRouter();
  const [creating, setCreating] = useState(canPost && adjustYearEnd !== null);
  const [paidPersonally, setPaidPersonally] = useState(false);
  const [receiptWarning, setReceiptWarning] = useState<{ journalId: string; text: string } | null>(null);
  const [status, setStatus] = useState(filters.status);
  const [from, setFrom] = useState(filters.from);
  const [to, setTo] = useState(filters.to);

  // Filtering happens on the server so paging and totals stay consistent.
  function applyFilters(next: { status?: string; from?: string; to?: string }) {
    const params = new URLSearchParams();
    const merged = { status, from, to, ...next };
    if (merged.status) params.set("status", merged.status);
    if (merged.from) params.set("from", merged.from);
    if (merged.to) params.set("to", merged.to);
    router.push(`/books/journals${params.toString() ? `?${params}` : ""}`);
  }

  // Paging follows the filters as applied (in the URL), not unsaved edits in the inputs.
  function goToPage(page: number) {
    const params = new URLSearchParams();
    if (filters.status) params.set("status", filters.status);
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
    if (page > 1) params.set("page", String(page));
    router.push(`/books/journals${params.toString() ? `?${params}` : ""}`);
  }

  function closeForm() {
    setCreating(false);
    // Opened from the year-end page: drop that from the address, so the next journal starts blank.
    if (adjustYearEnd) router.replace("/books/journals");
  }

  const firstShown = (pagination.page - 1) * pagination.pageSize + 1;
  const lastShown = Math.min(pagination.page * pagination.pageSize, pagination.total);
  const filtered = Boolean(filters.status || filters.from || filters.to);

  return (
    <>
      <Topbar
        title="Journals"
        subtitle="Every entry in the general ledger"
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Journals", href: "/books/journals" },
        ]}
        actions={
          canPost ? (
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setPaidPersonally(true)}>
                <Wallet className="w-3.5 h-3.5" /> Paid personally
              </Button>
              <Button size="sm" onClick={() => setCreating(true)}>
                <Plus className="w-3.5 h-3.5" /> New journal
              </Button>
            </div>
          ) : null
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        {receiptWarning && (
          <p role="alert" className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">
            The cost was posted, but its receipt was not attached: {receiptWarning.text}.{" "}
            <Link href={`/books/journals/${receiptWarning.journalId}`} className="underline">
              Attach it on the journal
            </Link>
          </p>
        )}
        <Card>
          <CardContent className="p-4 flex flex-wrap items-end gap-3">
            <div>
              <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="status">
                Status
              </label>
              <Select
                id="status"
                className="w-40"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  applyFilters({ status: e.target.value });
                }}
              >
                <option value="">All</option>
                <option value="DRAFT">Drafts</option>
                <option value="POSTED">Posted</option>
              </Select>
            </div>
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
            <Button variant="outline" size="sm" onClick={() => applyFilters({})}>
              Apply
            </Button>
            {(status || from || to) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setStatus("");
                  setFrom("");
                  setTo("");
                  router.push("/books/journals");
                }}
              >
                Clear
              </Button>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="px-0 pb-0">
            {initialEntries.length === 0 ? (
              <EmptyState
                icon={BookOpen}
                title={filtered ? "No journals match these filters" : "No journals yet"}
                description={
                  filtered
                    ? "Clear or widen the filters to see more."
                    : canPost
                      ? "Record a journal to start the books, or post one from an imported bank line later."
                      : "Nothing has been posted to the ledger yet."
                }
                actionLabel={canPost && !filtered ? "New journal" : undefined}
                onAction={canPost && !filtered ? () => setCreating(true) : undefined}
              />
            ) : (
              <table className="w-full text-sm">
                <thead className="border-b border-border">
                  <tr>
                    <th className="text-left px-5 py-2 text-xs font-medium text-muted-foreground w-24">No.</th>
                    <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground w-32">Date</th>
                    <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground w-full">
                      Description
                    </th>
                    <th className="text-right px-3 py-2 text-xs font-medium text-muted-foreground w-32">Amount</th>
                    <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground w-28">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {initialEntries.map((entry) => (
                    <tr key={entry.id} className="hover:bg-muted/20">
                      <td className="px-5 py-3 tabular-nums text-muted-foreground">
                        <Link href={`/books/journals/${entry.id}`} className="hover:text-primary">
                          {entry.number ?? "—"}
                        </Link>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">{formatDate(entry.date)}</td>
                      <td className="px-3 py-3">
                        <Link href={`/books/journals/${entry.id}`} className="font-medium hover:text-primary">
                          {entry.memo}
                        </Link>
                        {entry.reference && (
                          <span className="text-muted-foreground"> · {entry.reference}</span>
                        )}
                        {entry.sourceType === "REVERSAL" && (
                          <Badge variant="neutral" size="sm" className="ml-2">
                            Reversal
                          </Badge>
                        )}
                        {entry.sourceType === "ADJUSTMENT" && (
                          <Badge variant="neutral" size="sm" className="ml-2">
                            Auto-reversing
                          </Badge>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">{formatPence(entry.totalDebit)}</td>
                      <td className="px-3 py-3">
                        <Badge variant={entry.status === "POSTED" ? "success" : "neutral"} size="sm">
                          {entry.status === "POSTED" ? "Posted" : "Draft"}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {pagination.total > pagination.pageSize && (
              <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-border text-sm">
                <span className="text-muted-foreground tabular-nums">
                  {firstShown}–{lastShown} of {pagination.total}
                </span>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={pagination.page <= 1}
                    onClick={() => goToPage(pagination.page - 1)}
                  >
                    Previous
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={lastShown >= pagination.total}
                    onClick={() => goToPage(pagination.page + 1)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </main>

      <Dialog open={paidPersonally} onOpenChange={setPaidPersonally}>
        <DialogContent className="max-w-2xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Cost paid personally</DialogTitle>
          </DialogHeader>
          <PersonalCostForm
            accounts={accounts}
            onCancel={() => setPaidPersonally(false)}
            onPosted={(journalId, warning) => {
              setPaidPersonally(false);
              setReceiptWarning(warning ? { journalId, text: warning } : null);
              if (warning) router.refresh();
              else router.push(`/books/journals/${journalId}`);
            }}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={creating} onOpenChange={(open) => (open ? setCreating(true) : closeForm())}>
        <DialogContent className="max-w-4xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New journal</DialogTitle>
          </DialogHeader>
          <JournalForm
            accounts={accounts}
            companies={companies}
            year={year}
            adjustYearEnd={adjustYearEnd}
            onCancel={closeForm}
            onSaved={() => {
              closeForm();
              router.refresh();
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
