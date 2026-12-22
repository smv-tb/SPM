"use client";

/**
 * The pieces every books detail screen (invoice, credit note, bill, customer
 * payment, supplier payment) repeats: the action helper, the journal link,
 * the Details card, Void / Allocate / Delete draft, the edit-draft frame and
 * the sales lines table. Each screen keeps its own wording and decides what
 * to show; these only render it the same way everywhere.
 */

import { useState, type ComponentProps, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence, fromPence } from "@/lib/money";
import type { SerializedInvoice } from "@/lib/accounting/serialize";
import { LineVatNote } from "@/components/books/VatTotalRows";

type ErrorPayload = { error?: string; problems?: { message: string; line?: number }[] };

const defaultDescribe = (payload: ErrorPayload, status: number) => payload.error ?? `Request failed (${status})`;

/**
 * Busy flag, error text and a POST that refreshes the page on success —
 * shared by every button and dialog on a detail screen, so one request at a
 * time and one place the refusal shows.
 */
export function useDocumentAction(describe: (payload: ErrorPayload, status: number) => string = defaultDescribe) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function act(path: string, body?: unknown) {
    setBusy(true);
    setError("");
    const res = await clientFetch(path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
    setBusy(false);
    if (!res.ok) {
      setError(describe(await res.json().catch(() => ({})), res.status));
      return false;
    }
    router.refresh();
    return true;
  }

  return { busy, setBusy, error, setError, act, router };
}

export type DocumentAction = ReturnType<typeof useDocumentAction>;

export function ErrorText({ error }: { error: string }) {
  return error ? <p className="text-sm text-red-600">{error}</p> : null;
}

/** "Posted as journal #12", linking to the journal. */
export function PostedAs({ journalEntryId, journalNumber }: { journalEntryId: string | null; journalNumber: number | null }) {
  return (
    <span className="text-sm text-muted-foreground">
      Posted as{" "}
      <Link href={`/books/journals/${journalEntryId}`} className="text-primary hover:underline">
        journal #{journalNumber}
      </Link>
    </span>
  );
}

export function DetailsCard({ children }: { children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Details</CardTitle>
      </CardHeader>
      <CardContent className="p-5 pt-0 space-y-3 text-sm">{children}</CardContent>
    </Card>
  );
}

/** One labelled value in the Details card. Pass `children` for anything more than one line. */
export function DetailField({
  label,
  value,
  valueClassName,
  children,
}: {
  label: string;
  value?: ReactNode;
  valueClassName?: string;
  children?: ReactNode;
}) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wider text-muted-foreground">{label}</p>
      {children ?? <p className={valueClassName}>{value}</p>}
    </div>
  );
}

type Breadcrumbs = ComponentProps<typeof Topbar>["breadcrumbs"];

/** The page shown while a draft is being edited: its form in a card under a Topbar. */
export function EditDraftFrame({
  title,
  subtitle,
  breadcrumbs,
  mainClassName = "p-6",
  children,
}: {
  title: string;
  subtitle: string;
  breadcrumbs: Breadcrumbs;
  mainClassName?: string;
  children: ReactNode;
}) {
  return (
    <>
      <Topbar title={title} subtitle={subtitle} breadcrumbs={breadcrumbs} />
      <main className={`flex-1 overflow-auto ${mainClassName}`}>
        <Card>
          <CardContent className="p-5">{children}</CardContent>
        </Card>
      </main>
    </>
  );
}

/** Deletes a draft after asking, then leaves for the list. */
export function DeleteDraftButton({
  action,
  url,
  listHref,
  question = "Delete this draft?",
}: {
  action: DocumentAction;
  url: string;
  listHref: string;
  question?: string;
}) {
  const { busy, setBusy, setError, router } = action;
  return (
    <Button
      variant="ghost"
      disabled={busy}
      onClick={async () => {
        if (!(await confirmDialog(question))) return;
        setBusy(true);
        const res = await clientFetch(url, { method: "DELETE" });
        setBusy(false);
        if (res.ok) router.push(listHref);
        else setError("Could not delete this draft");
      }}
    >
      Delete draft
    </Button>
  );
}

/** Asks for a reason, then POSTs it to `url`. The reason is kept if the dialog is closed and reopened. */
export function VoidDialog({
  action,
  open,
  onOpenChange,
  url,
  title,
  explanation,
  confirmLabel,
}: {
  action: DocumentAction;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  url: string;
  title: ReactNode;
  explanation: ReactNode;
  confirmLabel: string;
}) {
  const [reason, setReason] = useState("");
  const { busy, error, act } = action;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{explanation}</p>
          <div>
            <FormLabel htmlFor="void-reason">Reason</FormLabel>
            <Input id="void-reason" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <ErrorText error={error} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            disabled={busy || reason.trim().length === 0}
            onClick={async () => {
              if (await act(url, { reason })) onOpenChange(false);
            }}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface AllocationTarget {
  id: string;
  label: string | null;
  amountDue: number;
}

/**
 * Applies unallocated money (credit, a receipt, a supplier payment) to one of
 * the contact's open documents. A blank amount lets the server apply as much
 * as the document still owes.
 */
export function AllocateDialog({
  action,
  open,
  onOpenChange,
  url,
  title,
  intro,
  remaining,
  targets,
  document,
}: {
  action: DocumentAction;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  url: string;
  title: ReactNode;
  intro: ReactNode;
  remaining: number;
  targets: AllocationTarget[];
  document: "invoice" | "bill";
}) {
  const [target, setTarget] = useState(targets[0]?.id ?? "");
  const [amount, setAmount] = useState("");
  const { busy, error, act } = action;
  const chosen = targets.find((t) => t.id === target) ?? null;
  const fieldId = `allocate-${document}`;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{intro}</p>
          <div>
            <FormLabel htmlFor={fieldId}>{document === "invoice" ? "Invoice" : "Bill"}</FormLabel>
            <Select id={fieldId} value={target} onChange={(e) => setTarget(e.target.value)}>
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label} — {formatPence(t.amountDue)} due
                </option>
              ))}
            </Select>
          </div>
          <div>
            <FormLabel htmlFor="allocate-amount">Amount</FormLabel>
            <Input
              id="allocate-amount"
              inputMode="decimal"
              placeholder={chosen ? fromPence(Math.min(remaining, chosen.amountDue)) : "0.00"}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Leave blank to apply as much as the {document} still owes.
            </p>
          </div>
          <ErrorText error={error} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            disabled={busy || !target}
            onClick={async () => {
              const key = document === "invoice" ? "invoiceId" : "billId";
              const body = { [key]: target, ...(amount.trim() ? { amount: amount.trim() } : {}) };
              if (await act(url, body)) {
                onOpenChange(false);
                setAmount("");
              }
            }}
          >
            Allocate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type SalesLine = NonNullable<SerializedInvoice["lines"]>[number];

/** The lines of an invoice or credit note; `footer` is the document's own totals rows. */
export function SalesLinesTable({ lines, footer }: { lines: SalesLine[]; footer: ReactNode }) {
  return (
    <Card className="md:col-span-2">
      <CardHeader>
        <CardTitle>Lines</CardTitle>
      </CardHeader>
      <CardContent className="px-0 pb-0">
        <table className="w-full text-sm">
          <thead className="text-xs uppercase tracking-wider text-muted-foreground">
            <tr className="border-b border-border">
              <th className="px-5 py-2 text-left font-semibold">Item</th>
              <th className="px-3 py-2 text-right font-semibold">Qty</th>
              <th className="px-3 py-2 text-right font-semibold">Unit price</th>
              <th className="px-5 py-2 text-right font-semibold">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {lines.map((line) => (
              <tr key={line.id}>
                <td className="px-5 py-3">
                  <span className="font-medium">
                    {line.code ? `${line.code} ` : ""}
                    {line.name}
                  </span>
                  {line.description && (
                    <span className="block text-xs text-muted-foreground">{line.description}</span>
                  )}
                  <LineVatNote line={line} />
                </td>
                <td className="px-3 py-3 text-right tabular-nums">{line.quantity}</td>
                <td className="px-3 py-3 text-right tabular-nums">
                  {formatPence(line.unitPrice)}
                  <span className="text-muted-foreground"> /{line.unit}</span>
                </td>
                <td className="px-5 py-3 text-right tabular-nums">{formatPence(line.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-border">{footer}</tfoot>
        </table>
      </CardContent>
    </Card>
  );
}
