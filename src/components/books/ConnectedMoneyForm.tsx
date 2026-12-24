"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { BASE_CURRENCY, formatMoney, formatRate, rateBetween, toRate, toSterling } from "@/lib/currency";
import { formatPence, toPence } from "@/lib/money";
import { KIND_RULES, isLoanKind, kindsFor, type MoneyKind, type Relationship } from "@/lib/accounting/connected-company";

interface Props {
  line: { id: string; amount: number; description: string; connectedCompany: { id: string } | null };
  /** What the line is in. */
  currency: string;
  companies: { id: string; name: string; relationship: Relationship; loanCurrency: string }[];
  /** The last rate used on or before the line's day, to check. */
  rate: { rate: string; source: string } | null;
  busy: boolean;
  onSubmit: (body: {
    companyId: string;
    kind: MoneyKind;
    memo: string | null;
    loanAmount?: string;
    exchangeRate?: string;
    rateSource?: string;
  }) => void;
  onCancel: () => void;
}

/**
 * What money with a connected company was. Nothing is chosen beforehand: a loan
 * and shares look the same on a statement and are very different in the books.
 */
export function ConnectedMoneyForm({ line, currency, companies, rate: offer, busy, onSubmit, onCancel }: Props) {
  const [companyId, setCompanyId] = useState(line.connectedCompany?.id ?? (companies.length === 1 ? companies[0]!.id : ""));
  const [kind, setKind] = useState<MoneyKind | "">("");
  const [memo, setMemo] = useState("");
  const [rate, setRate] = useState(offer?.rate ?? "");
  const [loanAmount, setLoanAmount] = useState("");
  const [rateSource, setRateSource] = useState(offer?.source ?? "");

  const foreign = currency !== BASE_CURRENCY;
  const company = companies.find((c) => c.id === companyId);
  const kinds = company ? kindsFor(line.amount, company.relationship) : [];
  const chosen = kind && kinds.includes(kind) ? kind : null;

  let pounds = foreign ? 0 : Math.abs(line.amount);
  let sterling: string | null = null;
  if (foreign) {
    try {
      const micros = toRate(rate);
      pounds = Math.abs(toSterling(line.amount, micros));
      sterling = `${formatMoney(Math.abs(line.amount), currency)} at ${formatRate(micros, currency)} is ${formatPence(pounds)}.`;
    } catch {
      sterling = null;
    }
  }
  // Only when neither the line nor its rate says how much of the loan it was.
  const loanCurrency =
    company && chosen && isLoanKind(chosen) && company.loanCurrency !== BASE_CURRENCY && company.loanCurrency !== currency
      ? company.loanCurrency
      : null;
  const repays = Boolean(chosen && KIND_RULES[chosen].repays);
  let loan: string | null = null;
  if (loanCurrency && pounds > 0) {
    try {
      const units = toPence(loanAmount.trim());
      loan = `${formatMoney(units, loanCurrency)} for ${formatPence(pounds)}, which is ${formatRate(rateBetween(units, pounds), loanCurrency)}.`;
    } catch {
      loan = null;
    }
  }
  const ready = company && chosen && (!foreign || (sterling && rateSource.trim())) && (!loanCurrency || loan);

  return (
    <div className="rounded-lg border border-border p-3 space-y-3 text-sm">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <FormLabel htmlFor={`connected-company-${line.id}`}>{line.amount < 0 ? "Paid to" : "Received from"}</FormLabel>
          <Select
            id={`connected-company-${line.id}`}
            className="w-64 max-w-full"
            value={companyId}
            onChange={(e) => {
              setCompanyId(e.target.value);
              setKind("");
              setLoanAmount("");
            }}
          >
            <option value="">Choose the company…</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <FormLabel htmlFor={`connected-memo-${line.id}`}>Note (optional)</FormLabel>
          <Input
            id={`connected-memo-${line.id}`}
            className="w-64 max-w-full"
            placeholder={line.description}
            maxLength={300}
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </div>
        {foreign && (
          <>
            <div>
              <FormLabel htmlFor={`connected-rate-${line.id}`}>{currency} per £1</FormLabel>
              <Input
                id={`connected-rate-${line.id}`}
                className="w-32"
                inputMode="decimal"
                value={rate}
                onChange={(e) => setRate(e.target.value)}
              />
            </div>
            <div>
              <FormLabel htmlFor={`connected-rate-source-${line.id}`}>Where the rate came from</FormLabel>
              <Input
                id={`connected-rate-source-${line.id}`}
                className="w-56 max-w-full"
                maxLength={100}
                value={rateSource}
                onChange={(e) => setRateSource(e.target.value)}
              />
            </div>
          </>
        )}
      </div>

      {company && (
        <fieldset className="space-y-2">
          <legend className="mb-1 font-medium">What was it?</legend>
          {kinds.map((k) => (
            <label key={k} className="flex items-start gap-2">
              <input
                type="radio"
                className="mt-1"
                name={`connected-kind-${line.id}`}
                checked={kind === k}
                onChange={() => setKind(k)}
              />
              <span>
                {KIND_RULES[k].label}
                <span className="block text-xs text-muted-foreground">{KIND_RULES[k].effect}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}

      {loanCurrency && (
        <div>
          <FormLabel htmlFor={`connected-loan-${line.id}`}>
            {repays ? "How much of the loan this pays back" : "Amount of the loan"} ({loanCurrency})
          </FormLabel>
          <Input
            id={`connected-loan-${line.id}`}
            className="w-44"
            inputMode="decimal"
            placeholder="0.00"
            value={loanAmount}
            onChange={(e) => setLoanAmount(e.target.value)}
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Loans with {company!.name} are agreed in {loanCurrency}.
            {repays && " Any difference from the pounds the books hold it at is posted as an exchange gain or loss."}
          </p>
        </div>
      )}
      {(sterling || loan) && (
        <p className="text-xs text-muted-foreground" role="status">
          {[sterling, loan].filter(Boolean).join(" ")}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {line.amount < 0
          ? "If it pays for goods or services from them, cancel and enter their bill, then match this to it."
          : "If it pays one of your invoices, cancel and match this to the invoice."}
      </p>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={busy || !ready}
          onClick={() =>
            company &&
            chosen &&
            onSubmit({
              companyId: company.id,
              kind: chosen,
              memo: memo.trim() || null,
              ...(loanCurrency ? { loanAmount: loanAmount.trim() } : {}),
              ...(foreign ? { exchangeRate: rate.trim(), rateSource: rateSource.trim() } : {}),
            })
          }
        >
          Record and match
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
