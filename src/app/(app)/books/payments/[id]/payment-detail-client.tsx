"use client";

import { useState } from "react";
import Link from "next/link";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { PAYMENT_KIND_LABEL, type PaymentKind } from "@/lib/accounting/payment";
import type { SerializedPayment } from "@/lib/accounting/serialize";
import type { BankAccountOption } from "@/lib/accounting/bank-accounts";
import { RefundDialog } from "@/components/books/PaymentDialogs";
import {
  AllocateDialog,
  DetailField,
  DetailsCard,
  ErrorText,
  PostedAs,
  VoidDialog,
  useDocumentAction,
} from "@/components/books/DocumentDetail";

interface Props {
  payment: SerializedPayment;
  openInvoices: { id: string; number: string | null; amountDue: number }[];
  bankAccounts: BankAccountOption[];
  canEdit: boolean;
  canApprove: boolean;
}

export function PaymentDetailClient({ payment, openInvoices, bankAccounts, canEdit, canApprove }: Props) {
  const action = useDocumentAction();
  const { busy, error, router } = action;
  const [allocating, setAllocating] = useState(false);
  const [refunding, setRefunding] = useState(false);
  const [voiding, setVoiding] = useState(false);

  const base = `/api/books/payments/${payment.id}`;
  const receipt = payment.kind === "RECEIPT";
  const live = payment.status === "POSTED";
  const label = PAYMENT_KIND_LABEL[payment.kind as PaymentKind] ?? payment.kind;

  return (
    <>
      <Topbar
        title={`${label} ${formatPence(payment.amount)}`}
        subtitle={`${payment.contactName} — ${formatDate(payment.date)}`}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Payments", href: "/books/payments" },
          { label: formatDate(payment.date), href: `/books/payments/${payment.id}` },
        ]}
        actions={
          <div className="flex gap-2">
            {live && payment.remaining > 0 && openInvoices.length > 0 && canEdit && (
              <Button size="sm" disabled={busy} onClick={() => setAllocating(true)}>
                Allocate
              </Button>
            )}
            {live && payment.remaining > 0 && canApprove && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setRefunding(true)}>
                Refund
              </Button>
            )}
          </div>
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant={live ? "success" : "danger"}>{live ? "Posted" : "Void"}</Badge>
          {payment.journalNumber !== null && (
            <PostedAs journalEntryId={payment.journalEntryId} journalNumber={payment.journalNumber} />
          )}
        </div>

        <ErrorText error={error} />

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card className="md:col-span-2">
            <CardHeader>
              <CardTitle>{receipt ? "Where the money went" : "What it paid back"}</CardTitle>
            </CardHeader>
            <CardContent className="p-5 pt-0 text-sm space-y-2">
              {!live && (
                <p className="text-muted-foreground">
                  {receipt
                    ? "Voiding released what it paid; those invoices are owed again."
                    : "Voiding released the credit it paid back; it can be used again."}
                </p>
              )}
              {receipt ? (
                payment.allocations.length === 0 ? (
                  <p className="text-muted-foreground">Not yet applied to any invoice.</p>
                ) : (
                  payment.allocations.map((a) => (
                    <div key={a.id} className={`flex justify-between ${a.releasedOn ? "text-muted-foreground line-through" : ""}`}>
                      <span>
                        {a.invoiceId ? (
                          <Link href={`/books/invoices/${a.invoiceId}`} className="text-primary hover:underline">
                            {a.invoiceNumber}
                          </Link>
                        ) : (
                          <Link href={`/books/payments/${a.refundId}`} className="text-primary hover:underline">
                            Refunded
                          </Link>
                        )}
                        {a.date && <span className="text-muted-foreground"> on {formatDate(a.date)}</span>}
                        {a.releasedOn && <span> — released {formatDate(a.releasedOn)}</span>}
                      </span>
                      <span className="tabular-nums">{formatPence(a.amount)}</span>
                    </div>
                  ))
                )
              ) : (
                payment.refundOf.map((s) => (
                  <div key={s.paymentId ?? s.creditNoteId} className="flex justify-between">
                    <Link
                      href={s.paymentId ? `/books/payments/${s.paymentId}` : `/books/credit-notes/${s.creditNoteId}`}
                      className="text-primary hover:underline"
                    >
                      {s.label}
                    </Link>
                    <span className="tabular-nums">{formatPence(s.amount)}</span>
                  </div>
                ))
              )}
              {payment.remaining > 0 && (
                <p className="pt-2 border-t border-border flex justify-between font-medium">
                  <span>Unallocated</span>
                  <span className="tabular-nums">{formatPence(payment.remaining)}</span>
                </p>
              )}
              {payment.remaining > 0 && openInvoices.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  {payment.contactName} has no open invoices to apply it to: it stays as their credit
                  until one is raised, or it is refunded.
                </p>
              )}
            </CardContent>
          </Card>

          <DetailsCard>
            <DetailField label="Customer" value={payment.contactName} valueClassName="font-medium" />
            <DetailField label="Bank account">
              <p>
                {payment.bankAccountCode} {payment.bankAccountName}
              </p>
            </DetailField>
            {payment.reference && <DetailField label="Reference" value={payment.reference} />}
            {payment.notes && <DetailField label="Notes" value={payment.notes} valueClassName="whitespace-pre-line" />}
          </DetailsCard>
        </div>

        {live && canApprove && (
          <Button variant="ghost" disabled={busy} onClick={() => setVoiding(true)}>
            Void
          </Button>
        )}
      </main>

      <VoidDialog
        action={action}
        open={voiding}
        onOpenChange={setVoiding}
        url={`${base}/void`}
        title={`Void this ${receipt ? "payment" : "refund"}?`}
        explanation={
          receipt
            ? "Its journal is reversed and the invoices it paid are owed again. Use this for a payment recorded by mistake — not for one that bounced later, which needs its own entry."
            : "Its journal is reversed and the credit it paid back is available again."
        }
        confirmLabel={`Void ${receipt ? "payment" : "refund"}`}
      />

      <AllocateDialog
        action={action}
        open={allocating}
        onOpenChange={setAllocating}
        url={`${base}/allocate`}
        title="Allocate this payment"
        intro={
          <>
            {formatPence(payment.remaining)} is unallocated. Applying it settles the invoice; nothing new
            is posted.
          </>
        }
        remaining={payment.remaining}
        targets={openInvoices.map((i) => ({ id: i.id, label: i.number, amountDue: i.amountDue }))}
        document="invoice"
      />

      {live && payment.remaining > 0 && (
        <RefundDialog
          open={refunding}
          onOpenChange={setRefunding}
          bankAccounts={bankAccounts}
          source={{ paymentId: payment.id }}
          remaining={payment.remaining}
          label="this payment"
          onRecorded={(id) => router.push(`/books/payments/${id}`)}
        />
      )}
    </>
  );
}
