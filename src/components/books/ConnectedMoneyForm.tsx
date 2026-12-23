"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { BASE_CURRENCY, formatMoney, formatRate, toRate, toSterling } from "@/lib/currency";
import { formatPence } from "@/lib/money";
import { KIND_RULES, kindsFor, type MoneyKind, type Relationship } from "@/lib/accounting/connected-company";

interface Props {
  line: { id: string; amount: number; description: string; connectedCompany: { id: string } | null };
  /** What the line is in. */
  currency: string;
  companies: { id: string; name: string; relationship: Relationship }[];
  /** The last rate used on or before the line's day, to check. */
  rate: { rate: string; source: string } | null;
  busy: boolean;
  onSubmit: (body: {
    companyId: string;
    kind: MoneyKind;
    memo: string | null;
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
  const [rateSource, setRateSource] = useState(offer?.source ?? "");

  const foreign = currency !== BASE_CURRENCY;
  const company = companies.find((c) => c.id === companyId);
  const kinds = company ? kindsFor(line.amount, company.relationship) : [];
  const chosen = kind && kinds.includes(kind) ? kind : null;

  let sterling: string | null = null;
  if (foreign) {
    try {
      const micros = toRate(rate);
      sterling = `${formatMoney(Math.abs(line.amount), currency)} at ${formatRate(micros, currency)} is ${formatPence(Math.abs(toSterling(line.amount, micros)))}.`;
    } catch {
      sterling = null;
    }
  }
  const ready = company && chosen && (!foreign || (sterling && rateSource.trim()));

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

      {sterling && (
        <p className="text-xs text-muted-foreground" role="status">
          {sterling}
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
