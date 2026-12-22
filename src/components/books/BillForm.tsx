"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { formatPence, fromPence, toPence } from "@/lib/money";
import { calendarDateKey, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { describePaymentTerms, dueDateFrom } from "@/lib/accounting/sales";
import { chargedRateBp, lineVatPence, vatCodesFor, vatTotalsByCode } from "@/lib/accounting/vat-codes";
import { Plus } from "lucide-react";
import {
  FormFooter,
  LineAmountCell,
  ProblemList,
  VatBreakdown,
  safeLineAmount,
  useDocumentSave,
} from "@/components/books/document-form";

export interface BillSupplier {
  id: string;
  name: string;
  paymentTermsDays: number;
}

/** An account a bill line may be booked to (see `isBillAccount`). */
export interface BillAccountOption {
  id: string;
  code: string;
  name: string;
  type: string;
}

interface BillLineValue {
  description: string;
  accountId: string;
  quantity: string;
  unitPrice: string;
  vatCode: string;
  /** The supplier's VAT when it differs from ours by rounding; blank means "work it out". */
  vatAmount: string;
}

export interface ExistingBill {
  id: string;
  contactId: string;
  supplierReference: string | null;
  issueDate: string;
  dueDate: string;
  notes: string | null;
  lines: {
    description: string;
    accountId: string | null;
    quantity: string;
    unitPrice: number;
    vatCode?: string | null;
    vatAmount?: number;
  }[];
}

interface Props {
  suppliers: BillSupplier[];
  accounts: BillAccountOption[];
  bill?: ExistingBill | null;
  /** Approving posts to the ledger: Admin only. */
  canApprove: boolean;
  /** The company is VAT registered: lines offer a VAT code. */
  showVatCodes?: boolean;
  onSaved: (id: string) => void;
  onCancel: () => void;
}

const PURCHASE_VAT_CODES = vatCodesFor("purchases");

const emptyLine = (): BillLineValue => ({
  description: "",
  accountId: "",
  quantity: "1",
  unitPrice: "",
  vatCode: "",
  vatAmount: "",
});

/** The line's VAT: the supplier's figure when typed, otherwise ours. */
function safeVat(line: BillLineValue, amount: number): number {
  if (line.vatAmount.trim() !== "") {
    try {
      return toPence(line.vatAmount);
    } catch {
      return 0;
    }
  }
  return lineVatPence(amount, line.vatCode || null);
}

function dueFrom(issueDate: string, terms: number): string {
  try {
    return ledgerDateKey(dueDateFrom(toLedgerDate(issueDate), terms));
  } catch {
    return issueDate;
  }
}

export function BillForm({
  suppliers,
  accounts,
  bill,
  canApprove,
  showVatCodes = false,
  onSaved,
  onCancel,
}: Props) {
  const [contactId, setContactId] = useState(bill?.contactId ?? "");
  const [reference, setReference] = useState(bill?.supplierReference ?? "");
  const [issueDate, setIssueDate] = useState(bill?.issueDate ?? calendarDateKey());
  const [dueDate, setDueDate] = useState(bill?.dueDate ?? calendarDateKey());
  // Until someone types a due date, it follows the bill date and the supplier's terms.
  const [dueTouched, setDueTouched] = useState(Boolean(bill));
  const [notes, setNotes] = useState(bill?.notes ?? "");
  const [lines, setLines] = useState<BillLineValue[]>(
    bill?.lines.map((l) => ({
      description: l.description,
      accountId: l.accountId ?? "",
      quantity: l.quantity,
      unitPrice: fromPence(l.unitPrice),
      vatCode: l.vatCode ?? "",
      // Shown only when it is the supplier's own figure, not the one we would work out.
      vatAmount:
        l.vatAmount != null && l.vatAmount !== lineVatPence(safeLineAmount({ ...l, unitPrice: fromPence(l.unitPrice) }), l.vatCode)
          ? fromPence(l.vatAmount)
          : "",
    })) ?? [emptyLine()]
  );
  const { busy, error, generalProblems, problemsFor, save } = useDocumentSave(onSaved);

  const supplier = suppliers.find((s) => s.id === contactId) ?? null;
  const priced = useMemo(
    () =>
      lines.map((line) => {
        const amount = safeLineAmount(line);
        return { amount, vatAmount: safeVat(line, amount), vatCode: line.vatCode || null };
      }),
    [lines]
  );
  const subtotal = priced.reduce((sum, l) => sum + l.amount, 0);
  const vatRows = vatTotalsByCode(priced);
  const total = subtotal + priced.reduce((sum, l) => sum + l.vatAmount, 0);
  const expenses = accounts.filter((a) => a.type === "EXPENSE");
  const assets = accounts.filter((a) => a.type === "ASSET");

  function update(index: number, patch: Partial<BillLineValue>) {
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...patch } : line)));
  }

  function chooseSupplier(id: string) {
    setContactId(id);
    const picked = suppliers.find((s) => s.id === id);
    if (picked && !dueTouched) setDueDate(dueFrom(issueDate, picked.paymentTermsDays));
  }

  function chooseIssueDate(value: string) {
    setIssueDate(value);
    if (!dueTouched) setDueDate(dueFrom(value, supplier?.paymentTermsDays ?? 0));
  }

  function submit(approve: boolean) {
    const body = {
      contactId,
      supplierReference: reference.trim() || null,
      issueDate,
      dueDate: dueDate || null,
      notes: notes.trim() || null,
      lines: lines.map((line) => ({
        description: line.description.trim(),
        accountId: line.accountId || null,
        quantity: line.quantity.trim() || "0",
        unitPrice: line.unitPrice.trim() || "0",
        // Sent even when the picker is hidden, so editing never drops a code.
        vatCode: line.vatCode || null,
        vatAmount: line.vatAmount.trim() || null,
      })),
      approve,
    };


    return save({ createUrl: "/api/books/bills", existingUrl: bill ? `/api/books/bills/${bill.id}` : null, body, approve });
  }

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <div className="md:col-span-2">
          <FormLabel htmlFor="bill-supplier">Supplier</FormLabel>
          <Select id="bill-supplier" value={contactId} onChange={(e) => chooseSupplier(e.target.value)}>
            <option value="">Choose a supplier…</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
          {supplier && (
            <p className="mt-1 text-xs text-muted-foreground">
              Usual terms: {describePaymentTerms(supplier.paymentTermsDays).toLowerCase()}
            </p>
          )}
        </div>
        <div className="md:col-span-2">
          <FormLabel htmlFor="bill-reference">Their invoice number</FormLabel>
          <Input
            id="bill-reference"
            placeholder="As printed on the supplier's invoice"
            maxLength={100}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
        </div>
        <div>
          <FormLabel htmlFor="bill-date">Bill date</FormLabel>
          <Input id="bill-date" type="date" value={issueDate} onChange={(e) => chooseIssueDate(e.target.value)} />
        </div>
        <div>
          <FormLabel htmlFor="bill-due">Due date</FormLabel>
          <Input
            id="bill-due"
            type="date"
            value={dueDate}
            onChange={(e) => {
              setDueTouched(true);
              setDueDate(e.target.value);
            }}
          />
        </div>
      </div>

      <div className="space-y-2">
        <div className="hidden md:grid grid-cols-12 gap-2 text-xs uppercase tracking-wider text-muted-foreground px-1">
          <span className="col-span-4">Description</span>
          <span className="col-span-3">Account</span>
          <span className="col-span-1">Qty</span>
          <span className="col-span-2">Unit price</span>
          <span className="col-span-2 text-right">Amount</span>
        </div>

        {lines.map((line, index) => (
          <div key={index} className="rounded-lg border border-border p-3 space-y-2">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-start">
              <div className="md:col-span-4">
                <Input
                  aria-label={`Description for line ${index + 1}`}
                  placeholder="What was bought"
                  maxLength={500}
                  value={line.description}
                  onChange={(e) => update(index, { description: e.target.value })}
                />
              </div>
              <div className="md:col-span-3">
                <Select
                  aria-label={`Account for line ${index + 1}`}
                  value={line.accountId}
                  onChange={(e) => update(index, { accountId: e.target.value })}
                >
                  <option value="">Choose an account…</option>
                  <optgroup label="Expenses">
                    {expenses.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.code} {a.name}
                      </option>
                    ))}
                  </optgroup>
                  {assets.length > 0 && (
                    <optgroup label="Assets">
                      {assets.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.code} {a.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </Select>
              </div>
              <div className="md:col-span-1">
                <Input
                  aria-label={`Quantity for line ${index + 1}`}
                  inputMode="decimal"
                  value={line.quantity}
                  onChange={(e) => update(index, { quantity: e.target.value })}
                />
              </div>
              <div className="md:col-span-2">
                <Input
                  aria-label={`Unit price for line ${index + 1}`}
                  inputMode="decimal"
                  placeholder="0.00"
                  value={line.unitPrice}
                  onChange={(e) => update(index, { unitPrice: e.target.value })}
                />
              </div>
              <LineAmountCell
                amount={safeLineAmount(line)}
                index={index}
                onlyLine={lines.length === 1}
                onRemove={() => setLines((c) => c.filter((_, i) => i !== index))}
              />
            </div>

            {showVatCodes && (
              <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                <Select
                  className="md:col-span-9"
                  aria-label={`VAT code for line ${index + 1}`}
                  value={line.vatCode}
                  // A new code means a new figure: drop a typed one rather than keep a wrong one.
                  onChange={(e) => update(index, { vatCode: e.target.value, vatAmount: "" })}
                >
                  <option value="">No VAT code</option>
                  {PURCHASE_VAT_CODES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} — {c.label}
                    </option>
                  ))}
                </Select>
                {chargedRateBp(line.vatCode || null) > 0 && (
                  <Input
                    className="md:col-span-3"
                    aria-label={`VAT for line ${index + 1}`}
                    title="The supplier's VAT, if their rounding differs by a penny"
                    inputMode="decimal"
                    placeholder={`VAT ${fromPence(lineVatPence(safeLineAmount(line), line.vatCode))}`}
                    value={line.vatAmount}
                    onChange={(e) => update(index, { vatAmount: e.target.value })}
                  />
                )}
              </div>
            )}

            <ProblemList problems={problemsFor(index)} />
          </div>
        ))}

        <Button variant="outline" size="sm" onClick={() => setLines((c) => [...c, emptyLine()])}>
          <Plus className="w-3.5 h-3.5" /> Add line
        </Button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <FormLabel htmlFor="bill-notes">Notes</FormLabel>
          <Textarea id="bill-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <div className="rounded-lg border border-border p-4 space-y-1 text-sm self-start">
          {showVatCodes && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">Subtotal</span>
              <span className="tabular-nums">{formatPence(subtotal)}</span>
            </div>
          )}
          <VatBreakdown rows={vatRows} />
          <div className="flex justify-between font-semibold text-base">
            <span>Total</span>
            <span className="tabular-nums">{formatPence(total)}</span>
          </div>
          <p className="text-xs text-muted-foreground pt-1">
            {showVatCodes
              ? "Enter prices without VAT; VAT is worked out on each line. If the supplier's VAT differs by a penny, type theirs."
              : "Enter the bill total as charged: the company is not VAT registered, so VAT is part of the cost."}
          </p>
        </div>
      </div>

      <FormFooter
        generalProblems={generalProblems}
        error={error}
        busy={busy}
        ready={Boolean(contactId)}
        total={total}
        canApprove={canApprove}
        onCancel={onCancel}
        onSubmit={submit}
      />
    </div>
  );
}
