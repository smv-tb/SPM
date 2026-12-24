"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Landmark } from "lucide-react";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { FormLabel } from "@/components/ui/form-label";
import { Input } from "@/components/ui/input";
import { clientFetch } from "@/lib/client-fetch";
import { formatMoney, formatRate, toRate, type RateMicros } from "@/lib/currency";
import { formatPence, sumPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import type { RateOffer } from "@/lib/accounting/exchange-rates";
import { revalue, type ForeignBalance } from "@/lib/accounting/revaluation";
import type { RevaluationRun } from "@/lib/accounting/revaluation-query";

interface Props {
  date: string;
  today: string;
  balances: ForeignBalance[];
  /** The last rate used for each currency, offered and never filled in. */
  offers: RateOffer[];
  runs: RevaluationRun[];
  exchangeAccount: string;
  canPost: boolean;
}

function readRate(text: string): RateMicros | null {
  try {
    return toRate(text);
  } catch {
    return null;
  }
}

const gainOrLoss = (pence: number) => (pence === 0 ? "No change" : `${formatPence(Math.abs(pence))} ${pence > 0 ? "gain" : "loss"}`);

export function RevaluationClient({ date, today, balances, offers, runs, exchangeAccount, canPost }: Props) {
  const router = useRouter();
  const [typed, setTyped] = useState<Record<string, { rate: string; source: string }>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const currencies = [...new Set(balances.map((b) => b.currency))];
  const entry = (currency: string) => typed[currency] ?? { rate: "", source: "" };
  const change = (currency: string, over: Partial<{ rate: string; source: string }>) => {
    setDone("");
    setTyped((t) => ({ ...t, [currency]: { ...(t[currency] ?? { rate: "", source: "" }), ...over } }));
  };

  const rates = new Map<string, RateMicros>();
  for (const c of currencies) {
    const rate = readRate(entry(c).rate);
    if (rate !== null) rates.set(c, rate);
  }
  const preview = new Map(revalue(balances, rates).map((b) => [b.accountId, b]));
  const complete = currencies.length > 0 && rates.size === currencies.length;
  const total = sumPence([...preview.values()].map((b) => b.difference));
  const future = date > today;
  const ready = complete && !future && currencies.every((c) => entry(c).source.trim());

  async function submit() {
    setSaving(true);
    setError("");
    setDone("");
    try {
      const res = await clientFetch("/api/books/revaluations", {
        method: "POST",
        body: JSON.stringify({
          date,
          rates: currencies.map((c) => ({ currency: c, exchangeRate: entry(c).rate.trim(), rateSource: entry(c).source.trim() })),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const problems = ((body.problems ?? []) as { message: string }[]).map((p) => p.message);
        setError([body.error ?? `Could not post (${res.status})`, ...problems].join(" — "));
        return;
      }
      setDone(
        body.journal
          ? `Posted as journal #${body.journal.number}, and reversed the next day by #${body.reversal.number}.`
          : "The books were already at these rates, so nothing was posted. The rates are recorded."
      );
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Topbar
        title="Restate foreign balances"
        subtitle="What money held in other currencies is worth in pounds at a period end"
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Bank", href: "/books/bank" },
          { label: "Restate foreign balances", href: "/books/bank/revaluation" },
        ]}
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <Card>
          <CardContent className="p-4 flex flex-wrap items-end gap-4">
            <div>
              <FormLabel htmlFor="revaluation-date">Period end</FormLabel>
              <Input
                id="revaluation-date"
                type="date"
                max={today}
                defaultValue={date}
                onChange={(e) => e.target.value && router.push(`/books/bank/revaluation?date=${e.target.value}`)}
              />
            </div>
            <p className="text-sm text-muted-foreground max-w-xl">
              The difference is posted to {exchangeAccount} on this day and reversed the day after. The bank balance in its
              own currency does not change.
            </p>
          </CardContent>
        </Card>

        {balances.length === 0 ? (
          <Card>
            <CardContent className="p-0">
              <EmptyState
                icon={Landmark}
                title="Nothing to restate"
                description={`No balance was held in another currency at ${formatDate(date)}.`}
              />
            </CardContent>
          </Card>
        ) : (
          <form
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            {canPost && (
              <Card>
                <CardContent className="p-5 space-y-4">
                  {currencies.map((c) => {
                    const offer = offers.find((o) => o.currency === c);
                    return (
                      <div key={c} className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-2xl">
                        <div>
                          <FormLabel htmlFor={`rate-${c}`}>
                            Closing rate: {c} per £1 at {formatDate(date)}
                          </FormLabel>
                          <Input
                            id={`rate-${c}`}
                            inputMode="decimal"
                            className="text-right"
                            value={entry(c).rate}
                            onChange={(e) => change(c, { rate: e.target.value })}
                            required
                          />
                        </div>
                        <div>
                          <FormLabel htmlFor={`source-${c}`}>Where the rate came from</FormLabel>
                          <Input
                            id={`source-${c}`}
                            value={entry(c).source}
                            onChange={(e) => change(c, { source: e.target.value })}
                            placeholder="Published rate, bank…"
                            maxLength={100}
                            required
                          />
                        </div>
                        {offer && (
                          <p className="sm:col-span-2 text-xs text-muted-foreground">
                            Last used: {formatRate(toRate(offer.rate), c)} for {formatDate(offer.date)} ({offer.source}).{" "}
                            <button
                              type="button"
                              className="text-primary hover:underline"
                              onClick={() => change(c, { rate: offer.rate, source: offer.source })}
                            >
                              Use this rate
                            </button>
                          </p>
                        )}
                      </div>
                    );
                  })}
                </CardContent>
              </Card>
            )}

            <Card>
              <CardContent className="p-0 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-xs uppercase tracking-wider text-muted-foreground">
                      <th className="px-5 py-3 text-left font-medium">Account</th>
                      <th className="px-5 py-3 text-right font-medium">Balance</th>
                      <th className="px-5 py-3 text-right font-medium">In the books</th>
                      <th className="px-5 py-3 text-right font-medium">At the closing rate</th>
                      <th className="px-5 py-3 text-right font-medium">To post</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {balances.map((b) => {
                      const p = preview.get(b.accountId);
                      return (
                        <tr key={b.accountId}>
                          <td className="px-5 py-3">
                            {b.code} {b.name}
                          </td>
                          <td className="px-5 py-3 text-right tabular-nums whitespace-nowrap">{formatMoney(b.foreign, b.currency)}</td>
                          <td className="px-5 py-3 text-right tabular-nums">{formatPence(b.sterling)}</td>
                          <td className="px-5 py-3 text-right tabular-nums">{p ? formatPence(p.closing) : "—"}</td>
                          <td className="px-5 py-3 text-right tabular-nums whitespace-nowrap">{p ? gainOrLoss(p.difference) : "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </CardContent>
            </Card>

            {error && (
              <p role="alert" className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
                {error}
              </p>
            )}

            {canPost && (
              <div className="flex flex-wrap items-center gap-4">
                <Button type="submit" disabled={saving || !ready}>
                  {saving ? "Working…" : complete && [...preview.values()].every((b) => b.difference === 0) ? "Record the rate" : "Post"}
                </Button>
                <p className="text-sm text-muted-foreground" role="status">
                  {done ||
                    (future
                      ? "That day has not come yet."
                      : complete
                        ? `In all: ${gainOrLoss(total).toLowerCase()}.`
                        : "Enter the closing rate to see the difference.")}
                </p>
              </div>
            )}
          </form>
        )}

        {runs.length > 0 && (
          <Card>
            <CardContent className="p-5 space-y-3">
              <h2 className="text-sm font-semibold">Rates recorded</h2>
              <ul className="divide-y divide-border text-sm">
                {runs.map((r) => (
                  <li key={r.id} className="py-2 flex flex-wrap justify-between gap-x-4 gap-y-1">
                    <span>
                      {formatDate(r.date)}: {formatRate(r.rate, r.currency)}{" "}
                      <span className="text-muted-foreground">
                        ({r.source}
                        {r.by ? `, ${r.by}` : ""})
                      </span>
                    </span>
                    {r.entry ? (
                      <Link href={`/books/journals/${r.entry.id}`} className="text-primary hover:underline">
                        Journal #{r.entry.number}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">Nothing to post</span>
                    )}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
      </main>
    </>
  );
}
