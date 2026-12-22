"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { RECEIPT_ACCEPT, uploadReceipt } from "@/components/books/ReceiptsPanel";
import type { BooksAccount } from "@/components/books/JournalForm";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence, toPence } from "@/lib/money";
import {
  BASE_CURRENCY,
  CURRENCY_LABEL,
  FOREIGN_CURRENCIES,
  formatRate,
  toRate,
  toSterling,
} from "@/lib/currency";
import { isBillAccount } from "@/lib/accounting/bill";
import { calendarDateKey } from "@/lib/accounting/dates";
import { formatDate } from "@/lib/utils";

interface RateOffer {
  currency: string;
  date: string;
  rate: string;
  source: string;
}

interface Props {
  accounts: BooksAccount[];
  /** `warning` is set when the cost was posted but its receipt was not attached. */
  onPosted: (journalId: string, warning: string | null) => void;
  onCancel: () => void;
}

/** The sterling value, or null until both figures can be read. */
export function sterlingValue(currency: string, amount: string, rate: string): number | null {
  try {
    const minor = toPence(amount);
    if (minor <= 0) return null;
    return currency === BASE_CURRENCY ? minor : toSterling(minor, toRate(rate));
  } catch {
    return null;
  }
}

/** A company cost a director paid with their own money, in any currency the books can record. */
export function PersonalCostForm({ accounts, onPosted, onCancel }: Props) {
  const [date, setDate] = useState(calendarDateKey());
  const [accountId, setAccountId] = useState("");
  const [currency, setCurrency] = useState<string>(BASE_CURRENCY);
  const [amount, setAmount] = useState("");
  const [rate, setRate] = useState("");
  const [rateSource, setRateSource] = useState("");
  const [description, setDescription] = useState("");
  const [reference, setReference] = useState("");
  const [receipt, setReceipt] = useState<File | null>(null);
  const [offer, setOffer] = useState<RateOffer | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const foreign = currency !== BASE_CURRENCY;
  const costs = useMemo(() => accounts.filter(isBillAccount), [accounts]);
  const sterling = sterlingValue(currency, amount, rate);

  // The last rate used is offered, never filled in: the person decides whether it still holds.
  useEffect(() => {
    if (!foreign || !date) return;
    let current = true;
    clientFetch(`/api/books/exchange-rates?currency=${currency}&date=${date}`)
      .then((res) => (res.ok ? res.json() : { rate: null }))
      .then((body) => current && setOffer(body.rate ?? null))
      .catch(() => current && setOffer(null));
    return () => {
      current = false;
    };
  }, [foreign, currency, date]);

  async function submit() {
    setSaving(true);
    setError("");
    const res = await clientFetch("/api/books/personal-costs", {
      method: "POST",
      body: JSON.stringify({
        date,
        accountId,
        currency,
        amount: amount.trim(),
        ...(foreign ? { exchangeRate: rate.trim(), rateSource: rateSource.trim() } : {}),
        description: description.trim(),
        reference: reference.trim() || null,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const fields = Object.values((body.details?.fieldErrors ?? {}) as Record<string, string[]>).flat();
      const problems = ((body.problems ?? []) as { message: string }[]).map((p) => p.message);
      setError([body.error ?? `Could not post (${res.status})`, ...fields, ...problems].join(" — "));
      setSaving(false);
      return;
    }
    // Posted already, so a refused receipt must not look like a failure to post.
    const refused = receipt ? await uploadReceipt(body.id, receipt) : null;
    setSaving(false);
    onPosted(body.id, refused);
  }

  const offerShown = foreign && offer && offer.currency === currency ? offer : null;
  const ready =
    date && accountId && description.trim() && sterling !== null && sterling > 0 && (!foreign || rateSource.trim());

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <p className="text-sm text-muted-foreground">
        For a company cost a director paid with their own money. It posts the cost, and the company owes the
        director the same amount in sterling (2400 Director&apos;s loan account).
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <FormLabel htmlFor="cost-date">Date paid</FormLabel>
          <Input id="cost-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </div>
        <div>
          <FormLabel htmlFor="cost-account">Spent on</FormLabel>
          <Select id="cost-account" value={accountId} onChange={(e) => setAccountId(e.target.value)} required>
            <option value="">Choose an account…</option>
            {costs.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div>
        <FormLabel htmlFor="cost-description">Description</FormLabel>
        <Input
          id="cost-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Who was paid, and what for"
          maxLength={300}
          required
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <FormLabel htmlFor="cost-currency">Currency</FormLabel>
          <Select
            id="cost-currency"
            value={currency}
            onChange={(e) => {
              // A rate typed for one currency means nothing in another.
              setCurrency(e.target.value);
              setRate("");
              setRateSource("");
            }}
          >
            <option value={BASE_CURRENCY}>GBP — Pound sterling</option>
            {FOREIGN_CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c} — {CURRENCY_LABEL[c]}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <FormLabel htmlFor="cost-amount">Amount in {currency}</FormLabel>
          <Input
            id="cost-amount"
            inputMode="decimal"
            className="text-right"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.00"
            required
          />
        </div>
      </div>

      {foreign && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <FormLabel htmlFor="cost-rate">{currency} per £1</FormLabel>
            <Input
              id="cost-rate"
              inputMode="decimal"
              className="text-right"
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              required
            />
          </div>
          <div>
            <FormLabel htmlFor="cost-rate-source">Where the rate came from</FormLabel>
            <Input
              id="cost-rate-source"
              value={rateSource}
              onChange={(e) => setRateSource(e.target.value)}
              placeholder="Bank receipt, published rate…"
              maxLength={100}
              required
            />
          </div>
          {offerShown && (
            <p className="sm:col-span-2 text-xs text-muted-foreground">
              Last used: {formatRate(toRate(offerShown.rate), currency)} for {formatDate(offerShown.date)} (
              {offerShown.source}).{" "}
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => {
                  setRate(offerShown.rate);
                  setRateSource(offerShown.source);
                }}
              >
                Use this rate
              </button>
            </p>
          )}
        </div>
      )}

      <div className="rounded-lg bg-muted/40 px-3 py-2 text-sm" aria-live="polite">
        {sterling === null ? (
          <span className="text-muted-foreground">
            {foreign ? "Enter the amount and the rate to see the sterling value." : "Enter the amount."}
          </span>
        ) : (
          <>
            The company will owe the director <strong className="tabular-nums">{formatPence(sterling)}</strong>.
          </>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <FormLabel htmlFor="cost-reference">Reference (optional)</FormLabel>
          <Input id="cost-reference" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} />
        </div>
        <div>
          <FormLabel htmlFor="cost-receipt">Receipt (PDF, PNG or JPEG)</FormLabel>
          <Input
            id="cost-receipt"
            type="file"
            className="py-2 text-xs"
            accept={RECEIPT_ACCEPT}
            onChange={(e) => setReceipt(e.target.files?.[0] ?? null)}
          />
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving || !ready}>
          {saving ? "Working…" : "Post"}
        </Button>
      </div>
    </form>
  );
}
