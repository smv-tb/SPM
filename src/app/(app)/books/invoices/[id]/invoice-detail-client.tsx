"use client";

import { useState } from "react";
import Link from "next/link";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { calendarDateKey } from "@/lib/accounting/dates";
import { describePaymentTerms } from "@/lib/accounting/sales";
import { INVOICE_STATUS_LABEL, isEditable, type InvoiceStatus } from "@/lib/accounting/invoice";
import {
  InvoiceForm,
  type InvoiceCustomer,
  type InvoiceProduct,
} from "@/components/books/InvoiceForm";
import type { SerializedInvoice } from "@/lib/accounting/serialize";
import type { BankAccountOption } from "@/lib/accounting/bank-accounts";
import { RecordPaymentDialog } from "@/components/books/PaymentDialogs";
import { BANK_CHANGE_NOTICE_APPROVALS, type BankChangeNotice } from "@/lib/accounting/bank-details-change";
import { VatTotalRows } from "@/components/books/VatTotalRows";
import {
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

interface Props {
  invoice: SerializedInvoice;
  bankAccounts: BankAccountOption[];
  customers: InvoiceCustomer[];
  products: InvoiceProduct[];
  canEdit: boolean;
  canApprove: boolean;
  showVatCodes: boolean;
  /** Set while the payee details changed recently and fewer than three invoices have been approved since. */
  bankChangeNotice: BankChangeNotice | null;
}

const STATUS_VARIANT: Record<string, "neutral" | "warning" | "success" | "danger"> = {
  DRAFT: "neutral",
  APPROVED: "warning",
  SENT: "warning",
  PART_PAID: "warning",
  PAID: "success",
  VOID: "danger",
};

export function InvoiceDetailClient({
  invoice,
  bankAccounts,
  customers,
  products,
  canEdit,
  canApprove,
  showVatCodes,
  bankChangeNotice,
}: Props) {
  const action = useDocumentAction();
  const { busy, error, act, router } = action;
  const [editing, setEditing] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [paying, setPaying] = useState(false);

  const status = invoice.status as InvoiceStatus;
  const draft = isEditable(status);
  const live = status !== "DRAFT" && status !== "VOID";
  const settled = invoice.credited + invoice.paid;

  if (editing) {
    return (
      <EditDraftFrame
        title="Edit draft"
        subtitle={invoice.billToName}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Invoices", href: "/books/invoices" },
          { label: "Draft", href: `/books/invoices/${invoice.id}` },
        ]}
      >
        <InvoiceForm
          customers={customers}
          products={products}
          canApprove={canApprove}
          showVatCodes={showVatCodes}
          invoice={{
            id: invoice.id,
            contactId: invoice.contactId,
            issueDate: invoice.issueDate,
            paymentTermsDays: invoice.paymentTermsDays,
            reference: invoice.reference,
            notes: invoice.notes,
            lines: invoice.lines ?? [],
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
        title={invoice.number ?? "Draft invoice"}
        subtitle={invoice.billToName}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Invoices", href: "/books/invoices" },
          { label: invoice.number ?? "Draft", href: `/books/invoices/${invoice.id}` },
        ]}
        actions={
          <div className="flex gap-2">
            <Button variant="outline" size="sm" asChild>
              {/* Opens in the browser's viewer; saving it keeps the
                  Invoice-INVnnn.pdf name that goes out by email. */}
              <a href={`/api/books/invoices/${invoice.id}/pdf`} target="_blank" rel="noreferrer">
                PDF
              </a>
            </Button>
            {draft && canEdit && (
              <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                Edit
              </Button>
            )}
            {draft && canApprove && (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => act(`/api/books/invoices/${invoice.id}/approve`)}
              >
                Approve
              </Button>
            )}
            {live && canEdit && invoice.amountDue > 0 && (
              <Button size="sm" onClick={() => setPaying(true)}>
                Record payment
              </Button>
            )}
            {live && canEdit && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => router.push(`/books/credit-notes/new?invoice=${invoice.id}`)}
              >
                Credit note
              </Button>
            )}
            {live && !invoice.sentAt && canEdit && (
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  act(`/api/books/invoices/${invoice.id}/send`, { sentAt: calendarDateKey() })
                }
              >
                Mark sent
              </Button>
            )}
          </div>
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant={STATUS_VARIANT[status] ?? "neutral"}>
            {INVOICE_STATUS_LABEL[status] ?? status}
          </Badge>
          {invoice.isImported && <Badge variant="neutral">Imported</Badge>}
          {invoice.journalNumber !== null && (
            <PostedAs journalEntryId={invoice.journalEntryId} journalNumber={invoice.journalNumber} />
          )}
        </div>

        <ErrorText error={error} />

        {draft && canApprove && bankChangeNotice && (
          <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <strong>Bank details changed on {formatDate(bankChangeNotice.changedAt)}</strong>
            {bankChangeNotice.changedBy ? ` by ${bankChangeNotice.changedBy}` : ""}. Before approving, check that
            the details printed on this invoice are the ones you expect — swapping them is how invoice fraud works.
            This reminder shows on the next {BANK_CHANGE_NOTICE_APPROVALS} invoices approved.
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <SalesLinesTable
            lines={invoice.lines ?? []}
            footer={
              <>
                <VatTotalRows lines={invoice.lines ?? []} subtotal={invoice.subtotal} labelSpan={3} alwaysSubtotal />
                <tr>
                  <td className="px-5 py-3 font-semibold" colSpan={3}>
                    Total
                  </td>
                  <td className="px-5 py-3 text-right font-semibold tabular-nums">
                    {formatPence(invoice.total)}
                  </td>
                </tr>
                {invoice.credits.map((credit) => (
                  <tr key={credit.id ?? credit.creditNoteId}>
                    <td className="px-5 py-2 text-muted-foreground" colSpan={3}>
                      Less credit note{" "}
                      <Link
                        href={`/books/credit-notes/${credit.creditNoteId}`}
                        className="text-primary hover:underline"
                      >
                        {credit.creditNoteNumber}
                      </Link>
                    </td>
                    <td className="px-5 py-2 text-right tabular-nums">
                      -{formatPence(credit.amount)}
                    </td>
                  </tr>
                ))}
                {invoice.payments.map((payment) => (
                  <tr key={payment.id ?? payment.paymentId}>
                    <td className="px-5 py-2 text-muted-foreground" colSpan={3}>
                      Less{" "}
                      <Link
                        href={`/books/payments/${payment.paymentId}`}
                        className="text-primary hover:underline"
                      >
                        payment received {payment.paymentDate ? formatDate(payment.paymentDate) : ""}
                      </Link>
                      {payment.reference && <span> ({payment.reference})</span>}
                    </td>
                    <td className="px-5 py-2 text-right tabular-nums">
                      -{formatPence(payment.amount)}
                    </td>
                  </tr>
                ))}
                {live && settled > 0 && (
                  <tr className="border-t border-border">
                    <td className="px-5 py-3 font-semibold" colSpan={3}>
                      Amount due
                    </td>
                    <td className="px-5 py-3 text-right font-semibold tabular-nums">
                      {formatPence(invoice.amountDue)}
                    </td>
                  </tr>
                )}
              </>
            }
          />

          <DetailsCard>
            <DetailField label="Billed to">
              <p className="font-medium">{invoice.billToName}</p>
              {invoice.billToAddress && (
                <p className="whitespace-pre-line text-muted-foreground">{invoice.billToAddress}</p>
              )}
              {invoice.taxId && (
                <p className="text-xs text-muted-foreground">Taxpayer ID {invoice.taxId}</p>
              )}
            </DetailField>
            <div className="grid grid-cols-2 gap-2">
              <DetailField label="Issued" value={formatDate(invoice.issueDate)} />
              <DetailField label="Due" value={formatDate(invoice.dueDate)} />
            </div>
            <DetailField label="Terms" value={describePaymentTerms(invoice.paymentTermsDays)} />
            {invoice.sentAt && <DetailField label="Sent" value={formatDate(invoice.sentAt.slice(0, 10))} />}
            {invoice.reference && <DetailField label="Reference" value={invoice.reference} />}
            {invoice.notes && <DetailField label="Notes" value={invoice.notes} valueClassName="whitespace-pre-line" />}
          </DetailsCard>
        </div>

        <div className="flex flex-wrap gap-2">
          {draft && canEdit && (
            <DeleteDraftButton action={action} url={`/api/books/invoices/${invoice.id}`} listHref="/books/invoices" />
          )}
          {/* A credited invoice is already partly reversed: voiding it too
              would credit the customer twice, so the credit goes first. */}
          {canApprove && status !== "VOID" && status !== "PAID" && settled === 0 && (
            <Button variant="ghost" disabled={busy} onClick={() => setVoiding(true)}>
              Void
            </Button>
          )}
        </div>

        {status !== "DRAFT" && status !== "VOID" && (
          <p className="text-sm text-muted-foreground">
            An approved invoice cannot be edited — correct it with a credit note or void it, so the
            books keep both the sale and its cancellation.
            {settled > 0 &&
              " It has credit or payments applied, so it can no longer be voided: credit what is unpaid instead, or void those first."}
          </p>
        )}
      </main>

      {live && (
        <RecordPaymentDialog
          open={paying}
          onOpenChange={setPaying}
          bankAccounts={bankAccounts}
          invoice={{
            id: invoice.id,
            number: invoice.number,
            contactId: invoice.contactId,
            amountDue: invoice.amountDue,
          }}
          onRecorded={() => router.refresh()}
        />
      )}

      <VoidDialog
        action={action}
        open={voiding}
        onOpenChange={setVoiding}
        url={`/api/books/invoices/${invoice.id}/void`}
        title={`Void ${invoice.number ?? "this draft"}?`}
        explanation={
          invoice.journalNumber !== null
            ? "The posted journal is reversed, not deleted, and the number stays used."
            : "The draft is marked void and keeps no number."
        }
        confirmLabel="Void invoice"
      />
    </>
  );
}
