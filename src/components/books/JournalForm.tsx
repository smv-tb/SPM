"use client";

import { Fragment, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence, fromPence, toPence } from "@/lib/money";
import { FOREIGN_CURRENCIES, toRate, toSterling } from "@/lib/currency";
import { ACCOUNT_TYPES, ACCOUNT_TYPE_LABEL, type AccountType } from "@/lib/accounting/chart";
import { calendarDateKey, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { adjustmentReversalDate, isYearEnd, suggestedYearEnd, type YearStart } from "@/lib/accounting/adjustments";
import { formatDate } from "@/lib/utils";
import { Plus, Trash2 } from "lucide-react";

export interface BooksAccount {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  /** Set on the accounts kept company by company: each line says which. */
  connectedRole?: string | null;
}

export interface JournalLineValue {
  accountId: string;
  description: string;
  debit: string;
  credit: string;
  /** What the line was in another currency; null on an ordinary sterling line. */
  foreign: ForeignValue | null;
  connectedCompanyId: string;
}

export interface ForeignValue {
  currency: string;
  amount: string;
  rate: string;
  side: "debit" | "credit";
}

export interface ExistingJournal {
  id: string;
  date: string;
  memo: string;
  reference: string | null;
  sourceType?: string;
  lines: {
    accountId: string;
    description: string | null;
    debit: number;
    credit: number;
    currency: string | null;
    /** Integer minor units, signed like debit − credit. */
    currencyAmount: number | null;
    exchangeRate: string | null;
    connectedCompanyId?: string | null;
  }[];
}

export interface BooksYear {
  start: YearStart;
  lockDate: string | null;
}

interface Props {
  accounts: BooksAccount[];
  companies?: { id: string; name: string }[];
  entry?: ExistingJournal | null;
  /** When the financial year starts, and how far the books are locked: needed to offer an auto-reversing journal. */
  year?: BooksYear;
  /** Start as an accrual or prepayment at this year end. */
  adjustYearEnd?: string | null;
  onSaved: () => void;
  onCancel: () => void;
}

interface Problem {
  code: string;
  message: string;
  line?: number;
}

const emptyLine = (): JournalLineValue => ({ accountId: "", description: "", debit: "", credit: "", foreign: null, connectedCompanyId: "" });

/** The line with its sterling side worked out from the foreign amount, once both figures can be read. */
function withForeign(line: JournalLineValue, foreign: ForeignValue): JournalLineValue {
  let sterling = "";
  try {
    const pence = toSterling(toPence(foreign.amount), toRate(foreign.rate));
    if (pence > 0) sterling = fromPence(pence);
  } catch {
    // Still being typed: no sterling figure yet.
  }
  return {
    ...line,
    foreign,
    debit: foreign.side === "debit" ? sterling : "",
    credit: foreign.side === "credit" ? sterling : "",
  };
}

/** The day after, when the date typed is a year end; null when it is not (or is not a date yet). */
function reversalDay(date: string, start: YearStart): string | null {
  try {
    const day = toLedgerDate(date);
    return isYearEnd(day, start) ? ledgerDateKey(adjustmentReversalDate(day)) : null;
  } catch {
    return null;
  }
}

/** Pence for the running totals; unparseable text shows as zero until submit reports it. */
function safePence(value: string): number {
  if (!value.trim()) return 0;
  try {
    return toPence(value);
  } catch {
    return 0;
  }
}

export function JournalForm({ accounts, companies = [], entry, year, adjustYearEnd, onSaved, onCancel }: Props) {
  const [date, setDate] = useState(entry?.date ?? adjustYearEnd ?? calendarDateKey());
  const [autoReverse, setAutoReverse] = useState(entry ? entry.sourceType === "ADJUSTMENT" : Boolean(adjustYearEnd));
  const [memo, setMemo] = useState(entry?.memo ?? "");
  const [reference, setReference] = useState(entry?.reference ?? "");
  const [lines, setLines] = useState<JournalLineValue[]>(
    entry
      ? entry.lines.map((l) => ({
          accountId: l.accountId,
          description: l.description ?? "",
          debit: l.debit ? (l.debit / 100).toFixed(2) : "",
          credit: l.credit ? (l.credit / 100).toFixed(2) : "",
          foreign:
            l.currency && l.currencyAmount !== null && l.exchangeRate
              ? {
                  currency: l.currency,
                  amount: fromPence(Math.abs(l.currencyAmount)),
                  rate: l.exchangeRate,
                  side: l.credit ? "credit" : "debit",
                }
              : null,
          connectedCompanyId: l.connectedCompanyId ?? "",
        }))
      : [emptyLine(), emptyLine()]
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [problems, setProblems] = useState<Problem[]>([]);

  const totals = useMemo(() => {
    const debit = lines.reduce((s, l) => s + safePence(l.debit), 0);
    const credit = lines.reduce((s, l) => s + safePence(l.credit), 0);
    return { debit, credit, difference: debit - credit };
  }, [lines]);

  const byType = useMemo(() => {
    const groups = new Map<AccountType, BooksAccount[]>();
    for (const type of ACCOUNT_TYPES) groups.set(type, []);
    for (const account of accounts) groups.get(account.type)?.push(account);
    return groups;
  }, [accounts]);

  const perCompany = (line: JournalLineValue) =>
    accounts.some((a) => a.id === line.accountId && a.connectedRole);

  function setLine(index: number, patch: Partial<JournalLineValue>) {
    setLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }

  function setForeign(index: number, patch: Partial<ForeignValue>) {
    setLines((prev) =>
      prev.map((l, i) => (i === index && l.foreign ? withForeign(l, { ...l.foreign, ...patch }) : l))
    );
  }

  /** Typing on one side clears the other, and a foreign amount follows to that side. */
  function setSide(index: number, side: "debit" | "credit", value: string) {
    setLines((prev) =>
      prev.map((l, i) =>
        i === index
          ? {
              ...l,
              debit: side === "debit" ? value : "",
              credit: side === "credit" ? value : "",
              foreign: l.foreign ? { ...l.foreign, side } : null,
            }
          : l
      )
    );
  }

  const reversedOn = year && autoReverse ? reversalDay(date, year.start) : null;

  function toggleAutoReverse(on: boolean) {
    setAutoReverse(on);
    if (on && year && !reversalDay(date, year.start)) {
      setDate(suggestedYearEnd(calendarDateKey(), year.start, year.lockDate));
    }
  }

  async function submit(post: boolean) {
    setSaving(true);
    setError("");
    setProblems([]);

    const payload = {
      date,
      memo,
      reference: reference.trim() || null,
      post,
      ...(year ? { autoReverse } : {}),
      lines: lines
        // A foreign amount without a rate has no sterling yet: send it, so it is refused rather than dropped.
        .filter((l) => l.accountId && (l.debit.trim() || l.credit.trim() || l.foreign?.amount.trim()))
        .map((l) => ({
          accountId: l.accountId,
          description: l.description.trim() || null,
          debit: l.debit.trim() || null,
          credit: l.credit.trim() || null,
          ...(l.foreign
            ? { currency: l.foreign.currency, currencyAmount: l.foreign.amount.trim(), exchangeRate: l.foreign.rate.trim() }
            : {}),
          ...(l.connectedCompanyId ? { connectedCompanyId: l.connectedCompanyId } : {}),
        })),
    };

    const res = await clientFetch(entry ? `/api/books/journals/${entry.id}` : "/api/books/journals", {
      method: entry ? "PUT" : "POST",
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setError(body.error ?? `Could not save (${res.status})`);
      setProblems(body.problems ?? []);
      setSaving(false);
      return;
    }

    // Posting is a second step when editing an existing draft.
    if (post && entry) {
      const postRes = await clientFetch(`/api/books/journals/${entry.id}/post`, { method: "POST" });
      if (!postRes.ok) {
        const body = await postRes.json().catch(() => ({}));
        setError(body.error ?? `Could not post (${postRes.status})`);
        setProblems(body.problems ?? []);
        setSaving(false);
        return;
      }
    }

    setSaving(false);
    onSaved();
  }

  const lineProblems = (index: number) => problems.filter((p) => p.line === index + 1);
  const generalProblems = problems.filter((p) => p.line === undefined);

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit(false);
      }}
    >
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <FormLabel htmlFor="journal-date">Date</FormLabel>
          <Input
            id="journal-date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
        </div>
        <div className="sm:col-span-2">
          <FormLabel htmlFor="journal-memo">Description</FormLabel>
          <Input
            id="journal-memo"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            placeholder="What this journal records"
            required
            maxLength={300}
          />
        </div>
      </div>

      <div>
        <FormLabel htmlFor="journal-reference">Reference (optional)</FormLabel>
        <Input
          id="journal-reference"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          placeholder="Invoice number, statement line…"
          maxLength={100}
        />
      </div>

      {year && (
        <div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={autoReverse} onChange={(e) => toggleAutoReverse(e.target.checked)} />
            Accrual or prepayment: reverse it on the first day of the next year
          </label>
          {autoReverse && (
            <p className={`mt-1 text-xs ${reversedOn ? "text-muted-foreground" : "text-amber-700"}`}>
              {reversedOn
                ? `Posting this also posts its reversal, dated ${formatDate(reversedOn)}. For a cost not billed yet, debit the cost and credit Accruals; for one paid in advance, debit Prepayments and credit the cost.`
                : "The date has to be the last day of a financial year."}
            </p>
          )}
        </div>
      )}

      <div className="border border-border rounded-xl overflow-x-auto">
        <table className="w-full min-w-[40rem] text-sm">
          <thead className="bg-muted/40 border-b border-border">
            <tr>
              <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground">Account</th>
              <th className="text-left px-3 py-2 text-xs font-medium text-muted-foreground">Description</th>
              <th className="text-right px-3 py-2 text-xs font-medium text-muted-foreground w-32">Debit</th>
              <th className="text-right px-3 py-2 text-xs font-medium text-muted-foreground w-32">Credit</th>
              <th className="w-10" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {lines.map((line, i) => (
              <Fragment key={i}>
              <tr className="align-top">
                <td className="px-3 py-2">
                  <Select
                    aria-label={`Account for line ${i + 1}`}
                    value={line.accountId}
                    onChange={(e) => setLine(i, { accountId: e.target.value })}
                  >
                    <option value="">Choose an account…</option>
                    {ACCOUNT_TYPES.map((type) => (
                      <optgroup key={type} label={ACCOUNT_TYPE_LABEL[type]}>
                        {(byType.get(type) ?? []).map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.code} — {a.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </Select>
                  {(perCompany(line) || line.connectedCompanyId) && (
                    <Select
                      aria-label={`Connected company for line ${i + 1}`}
                      className="mt-1"
                      value={line.connectedCompanyId}
                      onChange={(e) => setLine(i, { connectedCompanyId: e.target.value })}
                    >
                      <option value="">{perCompany(line) ? "With which company?" : "No connected company"}</option>
                      {companies.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </Select>
                  )}
                  {lineProblems(i).map((p, n) => (
                    <p key={n} className="text-xs text-red-600 mt-1">
                      {p.message}
                    </p>
                  ))}
                </td>
                <td className="px-3 py-2">
                  <Input
                    aria-label={`Description for line ${i + 1}`}
                    value={line.description}
                    onChange={(e) => setLine(i, { description: e.target.value })}
                    maxLength={300}
                  />
                  {!line.foreign && (
                    <button
                      type="button"
                      aria-label={`Foreign currency for line ${i + 1}`}
                      className="mt-1 text-xs text-muted-foreground hover:text-primary"
                      onClick={() =>
                        setLine(i, {
                          foreign: {
                            currency: FOREIGN_CURRENCIES[0],
                            amount: "",
                            rate: "",
                            side: line.credit ? "credit" : "debit",
                          },
                        })
                      }
                    >
                      Foreign currency…
                    </button>
                  )}
                </td>
                <td className="px-3 py-2">
                  <Input
                    aria-label={`Debit for line ${i + 1}`}
                    inputMode="decimal"
                    className="text-right"
                    value={line.debit}
                    onChange={(e) => setSide(i, "debit", e.target.value)}
                  />
                </td>
                <td className="px-3 py-2">
                  <Input
                    aria-label={`Credit for line ${i + 1}`}
                    inputMode="decimal"
                    className="text-right"
                    value={line.credit}
                    onChange={(e) => setSide(i, "credit", e.target.value)}
                  />
                </td>
                <td className="px-2 py-2">
                  {lines.length > 2 && (
                    <button
                      type="button"
                      aria-label={`Remove line ${i + 1}`}
                      className="text-muted-foreground hover:text-red-600 p-1"
                      onClick={() => setLines((prev) => prev.filter((_, n) => n !== i))}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </td>
              </tr>
              {line.foreign && (
                <tr className="border-t-0">
                  <td className="px-3 pb-3" colSpan={5}>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Select
                        aria-label={`Currency for line ${i + 1}`}
                        className="w-24"
                        value={line.foreign.currency}
                        // A rate typed for one currency means nothing in another.
                        onChange={(e) => setForeign(i, { currency: e.target.value, rate: "" })}
                      >
                        {FOREIGN_CURRENCIES.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </Select>
                      <Input
                        aria-label={`Foreign amount for line ${i + 1}`}
                        inputMode="decimal"
                        className="w-36 text-right"
                        placeholder="Amount"
                        value={line.foreign.amount}
                        onChange={(e) => setForeign(i, { amount: e.target.value })}
                      />
                      <span>at</span>
                      <Input
                        aria-label={`Exchange rate for line ${i + 1}`}
                        inputMode="decimal"
                        className="w-28 text-right"
                        placeholder="Rate"
                        value={line.foreign.rate}
                        onChange={(e) => setForeign(i, { rate: e.target.value })}
                      />
                      <span>{line.foreign.currency} per £1, as a</span>
                      <Select
                        aria-label={`Side for line ${i + 1}`}
                        className="w-24"
                        value={line.foreign.side}
                        onChange={(e) => setForeign(i, { side: e.target.value as ForeignValue["side"] })}
                      >
                        <option value="debit">debit</option>
                        <option value="credit">credit</option>
                      </Select>
                      <button
                        type="button"
                        aria-label={`Sterling only for line ${i + 1}`}
                        className="hover:text-primary"
                        onClick={() => setLine(i, { foreign: null })}
                      >
                        Sterling only
                      </button>
                    </div>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
          <tfoot className="bg-muted/30 border-t border-border">
            <tr>
              <td className="px-3 py-2" colSpan={2}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setLines((prev) => [...prev, emptyLine()])}
                >
                  <Plus className="w-3.5 h-3.5" /> Add line
                </Button>
              </td>
              <td className="px-3 py-2 text-right font-semibold tabular-nums">{formatPence(totals.debit)}</td>
              <td className="px-3 py-2 text-right font-semibold tabular-nums">{formatPence(totals.credit)}</td>
              <td />
            </tr>
            {totals.difference !== 0 && (
              <tr>
                <td className="px-3 pb-2 text-xs text-amber-700" colSpan={5}>
                  Out by {formatPence(Math.abs(totals.difference))} — a journal can be saved as a draft
                  while it is out, but not posted.
                </td>
              </tr>
            )}
          </tfoot>
        </table>
      </div>

      {error && (
        <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2">
          <p className="text-sm text-red-700">{error}</p>
          {generalProblems.map((p, i) => (
            <p key={i} className="text-xs text-red-600 mt-1">
              {p.message}
            </p>
          ))}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" variant="outline" disabled={saving}>
          Save draft
        </Button>
        <Button type="button" onClick={() => submit(true)} disabled={saving}>
          {saving ? "Working…" : "Post"}
        </Button>
      </div>
    </form>
  );
}
