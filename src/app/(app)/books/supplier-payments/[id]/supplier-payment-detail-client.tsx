"use client";

import { useState } from "react";
import Link from "next/link";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import type { SerializedSupplierPayment } from "@/lib/accounting/serialize";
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
  payment: SerializedSupplierPayment;
  openBills: { id: string; label: string; amountDue: number }[];
  canEdit: boolean;
  canApprove: boolean;
}

export function SupplierPaymentDetailClient({ payment, openBills, canEdit, canApprove }: Props) {
  const action = useDocumentAction();
  const { busy, error } = action;
  const [allocating, setAllocating] = useState(false);
  const [voiding, setVoiding] = useState(false);

  const base = `/api/books/supplier-payments/${payment.id}`;
  const live = payment.status === "POSTED";

  return (
    <>
      <Topbar
        title={`Payment ${formatPence(payment.amount)}`}
        subtitle={`${payment.contactName} — ${formatDate(payment.date)}`}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Bill payments", href: "/books/supplier-payments" },
          { label: formatDate(payment.date), href: `/books/supplier-payments/${payment.id}` },
        ]}
        actions={
          live && payment.remaining > 0 && openBills.length > 0 && canEdit ? (
            <Button size="sm" disabled={busy} onClick={() => setAllocating(true)}>
              Allocate
            </Button>
          ) : null
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant={live ? "success" : "danger"}>{live ? "Posted" : "Void"}</Badge>
          <PostedAs journalEntryId={payment.journalEntryId} journalNumber={payment.journalNumber} />
        </div>

        <ErrorText error={error} />

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card className="md:col-span-2">
            <CardHeader>
              <CardTitle>Bills it paid</CardTitle>
            </CardHeader>
            <CardContent className="p-5 pt-0 text-sm space-y-2">
              {!live && (
                <p className="text-muted-foreground">Voiding released what it paid; those bills are owed again.</p>
              )}
              {payment.allocations.length === 0 ? (
                <p className="text-muted-foreground">Not yet applied to any bill.</p>
              ) : (
                payment.allocations.map((a) => (
                  <div key={a.id} className={`flex justify-between ${a.releasedOn ? "text-muted-foreground line-through" : ""}`}>
                    <span>
                      <Link href={`/books/bills/${a.billId}`} className="text-primary hover:underline">
                        {a.billReference ?? "Bill"}
                      </Link>
                      {a.date && <span className="text-muted-foreground"> on {formatDate(a.date)}</span>}
                      {a.releasedOn && <span> — released {formatDate(a.releasedOn)}</span>}
                    </span>
                    <span className="tabular-nums">{formatPence(a.amount)}</span>
                  </div>
                ))
              )}
              {payment.remaining > 0 && (
                <p className="pt-2 border-t border-border flex justify-between font-medium">
                  <span>Paid on account</span>
                  <span className="tabular-nums">{formatPence(payment.remaining)}</span>
                </p>
              )}
              {payment.remaining > 0 && openBills.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  {payment.contactName} has no open bills to apply it to: it stays on account until their next bill
                  is entered.
                </p>
              )}
            </CardContent>
          </Card>

          <DetailsCard>
            <DetailField label="Supplier" value={payment.contactName} valueClassName="font-medium" />
            <DetailField label="Paid from">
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
        title="Void this payment?"
        explanation="Its journal is reversed and the bills it paid are owed again. Use this for a payment recorded by mistake. If the bank has already matched it, unmatch it on the reconcile screen first."
        confirmLabel="Void payment"
      />

      <AllocateDialog
        action={action}
        open={allocating}
        onOpenChange={setAllocating}
        url={`${base}/allocate`}
        title="Allocate this payment"
        intro={
          <>
            {formatPence(payment.remaining)} is paid on account. Applying it settles the bill; nothing new is
            posted.
          </>
        }
        remaining={payment.remaining}
        targets={openBills}
        document="bill"
      />
    </>
  );
}
