"use client";

import { useState } from "react";
import Link from "next/link";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { CREDIT_NOTE_STATUS_LABEL, type CreditNoteStatus } from "@/lib/accounting/credit-note";
import {
  InvoiceForm,
  type InvoiceCustomer,
  type InvoiceProduct,
} from "@/components/books/InvoiceForm";
import type { SerializedCreditNote } from "@/lib/accounting/serialize";
import { CREDIT_NOTE_STATUS_VARIANT } from "../credit-notes-client";
import type { BankAccountOption } from "@/lib/accounting/bank-accounts";
import { RefundDialog } from "@/components/books/PaymentDialogs";
import { VatTotalRows } from "@/components/books/VatTotalRows";
import {
  AllocateDialog,
  DeleteDraftButton,
  DetailField,
  DetailsCard,
  EditDraftFrame,
  ErrorText,
  PostedAs,
  SalesLinesTable,
  VoidDialog,
  useDocumentAction,
} from "@/components/books/DocumentDetail";

interface OpenInvoice {
  id: string;
  number: string | null;
  amountDue: number;
}

interface Props {
  creditNote: SerializedCreditNote;
  customers: InvoiceCustomer[];
  products: InvoiceProduct[];
  /** The customer's invoices that unallocated credit could still settle. */
  openInvoices: OpenInvoice[];
  bankAccounts: BankAccountOption[];
  canEdit: boolean;
  canApprove: boolean;
  showVatCodes: boolean;
}

export function CreditNoteDetailClient({
  creditNote: note,
  customers,
  products,
  openInvoices,
  bankAccounts,
  canEdit,
  canApprove,
  showVatCodes,
}: Props) {
  const action = useDocumentAction();
  const { busy, error, act, router } = action;
  const [editing, setEditing] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [allocating, setAllocating] = useState(false);
  const [refunding, setRefunding] = useState(false);

  const status = note.status as CreditNoteStatus;
  const draft = status === "DRAFT";
  const base = `/api/books/credit-notes/${note.id}`;

  if (editing) {
    return (
      <EditDraftFrame
        title="Edit draft credit note"
        subtitle={note.billToName}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Credit notes", href: "/books/credit-notes" },
          { label: "Draft", href: `/books/credit-notes/${note.id}` },
        ]}
      >
        <InvoiceForm
          document="creditNote"
          customers={customers}
          products={products}
          canApprove={canApprove}
          showVatCodes={showVatCodes}
          invoice={{
            id: note.id,
            contactId: note.contactId,
            invoiceId: note.invoiceId,
            issueDate: note.issueDate,
            reference: note.reference,
            notes: note.notes,
            lines: note.lines ?? [],
          }}
          onSaved={() => {
            setEditing(false);
            router.refresh();
          }}
          onCancel={() => setEditing(false)}
        />
      </EditDraftFrame>
    );
  }

  return (
    <>
      <Topbar
        title={note.number ?? "Draft credit note"}
        subtitle={note.billToName}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Credit notes", href: "/books/credit-notes" },
          { label: note.number ?? "Draft", href: `/books/credit-notes/${note.id}` },
        ]}
        actions={
          <div className="flex gap-2">
            <Button variant="outline" size="sm" asChild>
              <a href={`${base}/pdf`} target="_blank" rel="noreferrer">
                PDF
              </a>
            </Button>
            {draft && canEdit && (
              <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                Edit
              </Button>
            )}
            {draft && canApprove && (
              <Button size="sm" disabled={busy} onClick={() => act(`${base}/approve`)}>
                Approve
              </Button>
            )}
            {note.remaining > 0 && openInvoices.length > 0 && canApprove && (
              <Button size="sm" disabled={busy} onClick={() => setAllocating(true)}>
                Allocate credit
              </Button>
            )}
            {note.remaining > 0 && canApprove && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setRefunding(true)}>
                Refund
              </Button>
            )}
          </div>
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant={CREDIT_NOTE_STATUS_VARIANT[status] ?? "neutral"}>
            {CREDIT_NOTE_STATUS_LABEL[status] ?? status}
          </Badge>
          {note.invoiceId && (
            <span className="text-sm text-muted-foreground">
              Against{" "}
              <Link href={`/books/invoices/${note.invoiceId}`} className="text-primary hover:underline">
                invoice {note.invoiceNumber}
              </Link>
            </span>
          )}
          {note.journalNumber !== null && (
            <PostedAs journalEntryId={note.journalEntryId} journalNumber={note.journalNumber} />
          )}
        </div>

        <ErrorText error={error} />

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <SalesLinesTable
            lines={note.lines ?? []}
            footer={
              <>
                <VatTotalRows lines={note.lines ?? []} subtotal={note.subtotal} labelSpan={3} />
                <tr>
                  <td className="px-5 py-3 font-semibold" colSpan={3}>
                    Total credit
                  </td>
                  <td className="px-5 py-3 text-right font-semibold tabular-nums">
                    {formatPence(note.total)}
                  </td>
                </tr>
              </>
            }
          />

          <DetailsCard>
            <DetailField label="Credited to">
              <p className="font-medium">{note.billToName}</p>
              {note.billToAddress && (
                <p className="whitespace-pre-line text-muted-foreground">{note.billToAddress}</p>
              )}
            </DetailField>
            <DetailField label="Issued" value={formatDate(note.issueDate)} />
            {note.reference && <DetailField label="Reference" value={note.reference} />}
            {note.notes && <DetailField label="Notes" value={note.notes} valueClassName="whitespace-pre-line" />}
          </DetailsCard>
        </div>

        {status !== "DRAFT" && (
          <Card>
            <CardHeader>
              <CardTitle>Allocations</CardTitle>
            </CardHeader>
            <CardContent className="p-5 pt-0 text-sm space-y-2">
              {status === "VOID" && note.allocations.length > 0 && (
                <p className="text-muted-foreground">
                  Voiding released these allocations; the invoices they settled are owed again.
                </p>
              )}
              {note.allocations.length === 0 ? (
                <p className="text-muted-foreground">
                  {status === "VOID" ? "It was never applied to an invoice." : "Not yet applied to any invoice."}
                </p>
              ) : (
                note.allocations.map((a) => (
                  <div key={a.id} className={`flex justify-between ${a.releasedOn ? "text-muted-foreground line-through" : ""}`}>
                    <span>
                      {a.invoiceId ? (
                        <Link href={`/books/invoices/${a.invoiceId}`} className="text-primary hover:underline">
                          {a.invoiceNumber}
                        </Link>
                      ) : (
                        <Link href={`/books/payments/${a.refundId}`} className="text-primary hover:underline">
                          Refunded to the customer
                        </Link>
                      )}
                      {a.date && <span className="text-muted-foreground"> on {formatDate(a.date)}</span>}
                      {a.releasedOn && <span className="no-underline"> — released {formatDate(a.releasedOn)}</span>}
                    </span>
                    <span className="tabular-nums">{formatPence(a.amount)}</span>
                  </div>
                ))
              )}
              {note.remaining > 0 && (
                <p className="pt-2 border-t border-border flex justify-between font-medium">
                  <span>Unallocated credit</span>
                  <span className="tabular-nums">{formatPence(note.remaining)}</span>
                </p>
              )}
              {note.remaining > 0 && openInvoices.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  {note.billToName} has no open invoices to apply it to. It stays as credit until
                  one is raised, or it is refunded.
                </p>
              )}
            </CardContent>
          </Card>
        )}

        <div className="flex flex-wrap gap-2">
          {draft && canEdit && (
            <DeleteDraftButton action={action} url={base} listHref="/books/credit-notes" />
          )}
          {canApprove && status !== "VOID" && (
            <Button variant="ghost" disabled={busy} onClick={() => setVoiding(true)}>
              Void
            </Button>
          )}
        </div>
      </main>

      <VoidDialog
        action={action}
        open={voiding}
        onOpenChange={setVoiding}
        url={`${base}/void`}
        title={`Void ${note.number ?? "this draft"}?`}
        explanation={
          note.journalNumber !== null
            ? "The posted journal is reversed, not deleted, and the number stays used. Invoices this credit settled become owed again."
            : "The draft is marked void and keeps no number."
        }
        confirmLabel="Void credit note"
      />

      {note.remaining > 0 && (
        <RefundDialog
          open={refunding}
          onOpenChange={setRefunding}
          bankAccounts={bankAccounts}
          source={{ creditNoteId: note.id }}
          remaining={note.remaining}
          label={`credit note ${note.number}`}
          onRecorded={(id) => router.push(`/books/payments/${id}`)}
        />
      )}

      <AllocateDialog
        action={action}
        open={allocating}
        onOpenChange={setAllocating}
        url={`${base}/allocate`}
        title={<>Allocate credit from {note.number}</>}
        intro={
          <>
            {formatPence(note.remaining)} of this credit is unallocated. Applying it reduces
            what the customer owes on the invoice; nothing new is posted.
          </>
        }
        remaining={note.remaining}
        targets={openInvoices.map((i) => ({ id: i.id, label: i.number, amountDue: i.amountDue }))}
        document="invoice"
      />
    </>
  );
}
