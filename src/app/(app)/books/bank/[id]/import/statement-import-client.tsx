"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { clientFetch } from "@/lib/client-fetch";
import { BASE_CURRENCY, formatMoney } from "@/lib/currency";
import { formatDate } from "@/lib/utils";
import type { SerializedBankAccount } from "@/lib/accounting/serialize";
import {
  DATE_FORMATS,
  DELIMITERS,
  FIELD_LABEL,
  NUMBER_FORMATS,
  STATEMENT_FIELDS,
  requiredFields,
  type AmountSign,
  type DateFormat,
  type Delimiter,
  type ImportProfile,
  type StatementField,
} from "@/lib/accounting/statement-import";
import type { StatementPreview } from "@/lib/accounting/statements";

/** How many preview rows to draw; the counts above always cover the whole file. */
const SHOWN = 300;

const DATE_EXAMPLE: Record<DateFormat, string> = {
  "DD/MM/YYYY": "31/12/2026",
  "DD-MM-YYYY": "31-12-2026",
  "DD.MM.YYYY": "31.12.2026",
  "DD/MM/YY": "31/12/26",
  "DD MMM YYYY": "31 Dec 2026 or 31-Dec-26",
  "YYYY-MM-DD": "2026-12-31",
  "YYYY/MM/DD": "2026/12/31",
  YYYYMMDD: "20261231",
  "MM/DD/YYYY": "12/31/2026 (month first)",
  "MM/DD/YY": "12/31/26 (month first)",
  "MMM DD YYYY": "Dec 31, 2026",
};
const DELIMITER_LABEL: Record<Delimiter, string> = { ",": "Comma", ";": "Semicolon", "\t": "Tab", "|": "Bar ( | )" };

export function StatementImportClient({ account }: { account: SerializedBankAccount }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<StatementPreview | null>(null);
  const [profile, setProfile] = useState<ImportProfile | null>(null);
  const [allowBreaks, setAllowBreaks] = useState(false);
  const [allowLookalikes, setAllowLookalikes] = useState(false);
  /** The settings on screen could not be read, so the preview below them is an older one. */
  const [stale, setStale] = useState(false);
  const latest = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function form(f: File, p: ImportProfile | null, extra: Record<string, string> = {}) {
    const body = new FormData();
    body.set("file", f);
    if (p) body.set("profile", JSON.stringify(p));
    for (const [k, v] of Object.entries(extra)) body.set(k, v);
    return body;
  }

  /** Reads the file again with these settings; only the latest answer counts. */
  async function check(f: File, p: ImportProfile | null) {
    const mine = ++latest.current;
    setBusy(true);
    setError("");
    const res = await clientFetch(`/api/books/bank-accounts/${account.id}/statements/preview`, {
      method: "POST",
      body: form(f, p),
    });
    const payload = await res.json().catch(() => ({}));
    if (mine !== latest.current) return;
    setBusy(false);
    setStale(!res.ok);
    if (!res.ok) {
      // With settings on screen, keep them there so they can be put right.
      if (!p) setPreview(null);
      setError(payload.error ?? `Could not read the file (${res.status})`);
      return;
    }
    setPreview(payload);
    setProfile(payload.profile);
    setAllowBreaks(false);
    setAllowLookalikes(false);
  }

  function change(next: Partial<ImportProfile>) {
    if (!file || !profile) return;
    const p = { ...profile, ...next };
    setProfile(p);
    void check(file, p);
  }

  async function commit() {
    if (!file || !profile) return;
    setBusy(true);
    setError("");
    const res = await clientFetch(`/api/books/bank-accounts/${account.id}/statements`, {
      method: "POST",
      body: form(file, profile, {
        ...(allowBreaks ? { allowBalanceBreaks: "true" } : {}),
        ...(allowLookalikes ? { allowLookalikes: "true" } : {}),
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      setError(payload.error ?? `Could not import (${res.status})`);
      return;
    }
    router.push(`/books/bank/${account.id}`);
    router.refresh();
  }

  const setColumn = (field: StatementField, value: string) =>
    profile && change({ columns: { ...profile.columns, [field]: value || null } });

  const isCard = account.kind === "CREDIT_CARD";
  const foreign = account.currency !== BASE_CURRENCY;
  const money = (amount: number) => formatMoney(amount, account.currency);
  // A card's file has no sort code or account number to check lines against; a foreign bank's has no sort code.
  const fields = STATEMENT_FIELDS.filter((f) =>
    f === "sortCode"
      ? !isCard && !foreign
      : f === "accountNumber"
        ? !isCard
        : f !== "direction" || profile?.amountSign === "BY_COLUMN"
  );
  const required = profile ? requiredFields(profile) : [];
  // Balances are held negative while money is owed on a card; shown as what is owed.
  const shownBalance = (pence: number) => money(isCard && pence !== 0 ? -pence : pence);
  const breaks = preview?.balances.breaks ?? [];
  const canImport =
    preview !== null &&
    !stale &&
    preview.columnProblems.length === 0 &&
    preview.counts.invalid === 0 &&
    preview.counts.toImport > 0 &&
    (breaks.length === 0 || allowBreaks) &&
    (preview.lookalikes === 0 || allowLookalikes);

  return (
    <>
      <Topbar
        title="Import a statement"
        subtitle={`${account.name} · ${account.details}`}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Bank", href: "/books/bank" },
          { label: account.name, href: `/books/bank/${account.id}` },
          { label: "Import", href: `/books/bank/${account.id}/import` },
        ]}
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <Card>
          <CardContent className="p-5 space-y-2">
            <FormLabel htmlFor="statement-file">Statement file (CSV)</FormLabel>
            <Input
              id="statement-file"
              type="file"
              accept=".csv,.txt,text/csv"
              onChange={(e) => {
                const chosen = e.target.files?.[0] ?? null;
                setFile(chosen);
                setPreview(null);
                if (chosen) void check(chosen, null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              {isCard
                ? "Export the card's transactions from the card provider as CSV."
                : foreign
                  ? `Export the statement from the bank as CSV, with amounts in ${account.currency}. The first time, check below how it is read; it is remembered.`
                  : "Export the statement from your bank as CSV."}{" "}
              Nothing is saved until you press Import; lines already imported are recognised and skipped.
            </p>
          </CardContent>
        </Card>

        {error && <p className="text-sm text-red-600">{error}</p>}
        {busy && <p className="text-sm text-muted-foreground">Reading the file…</p>}

        {preview && profile && file && (
          <>
            <Card>
              <CardHeader>
                <CardTitle>How to read this file</CardTitle>
              </CardHeader>
              <CardContent className="p-5 pt-0 space-y-4">
                {preview.suggested && (
                  <p className="text-sm text-amber-700">
                    This is a new layout for this account. The settings below are suggested from its headings: check them
                    against the lines before importing.
                  </p>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="sm:col-span-2">
                    <FormLabel htmlFor="heading-row">Column headings are on</FormLabel>
                    <Select
                      id="heading-row"
                      value={String(preview.headingRow)}
                      onChange={(e) => change({ headingRow: Number(e.target.value) })}
                    >
                      <option value="0">No row: this file has no headings</option>
                      {preview.topRows.map((row, i) => (
                        <option key={i} value={i + 1}>
                          Row {i + 1}: {row.slice(0, 80)}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <FormLabel htmlFor="delimiter">Columns are separated by</FormLabel>
                    <Select
                      id="delimiter"
                      value={preview.delimiter}
                      onChange={(e) => change({ delimiter: e.target.value as Delimiter })}
                    >
                      {DELIMITERS.map((d) => (
                        <option key={d} value={d}>
                          {DELIMITER_LABEL[d]}
                        </option>
                      ))}
                    </Select>
                  </div>
                  {fields.map((field) => (
                    <div key={field}>
                      <FormLabel htmlFor={`col-${field}`}>
                        {FIELD_LABEL[field]}
                        {required.includes(field)
                          ? ""
                          : field === "debit" || field === "credit" || field === "amount"
                            ? ""
                            : " (optional)"}
                      </FormLabel>
                      <Select
                        id={`col-${field}`}
                        value={
                          preview.header.find((h) => h.toLowerCase() === profile.columns[field]?.trim().toLowerCase()) ?? ""
                        }
                        onChange={(e) => setColumn(field, e.target.value)}
                      >
                        <option value="">— not in this file —</option>
                        {preview.header.map((h) => (
                          <option key={h} value={h}>
                            {h}
                          </option>
                        ))}
                      </Select>
                    </div>
                  ))}
                  <div>
                    <FormLabel htmlFor="date-format">Date format</FormLabel>
                    <Select
                      id="date-format"
                      value={profile.dateFormat}
                      onChange={(e) => change({ dateFormat: e.target.value as DateFormat })}
                    >
                      {DATE_FORMATS.map((f) => (
                        <option key={f} value={f}>
                          {DATE_EXAMPLE[f]}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <FormLabel htmlFor="number-format">Numbers</FormLabel>
                    <Select
                      id="number-format"
                      value={profile.numberFormat}
                      onChange={(e) =>
                        change({ numberFormat: e.target.value as ImportProfile["numberFormat"] })
                      }
                    >
                      {NUMBER_FORMATS.map((f) => (
                        <option key={f} value={f}>
                          {f === "UK" ? "UK — 1,234.56" : "EU — 1.234,56"}
                        </option>
                      ))}
                    </Select>
                  </div>
                  {profile.columns.amount && (
                    <div>
                      <FormLabel htmlFor="amount-sign">A positive amount is</FormLabel>
                      <Select
                        id="amount-sign"
                        value={profile.amountSign ?? ""}
                        onChange={(e) =>
                          change({ amountSign: (e.target.value || null) as AmountSign | null })
                        }
                      >
                        <option value="">— choose —</option>
                        <option value="OUT_POSITIVE">{isCard ? "Money spent (a purchase)" : "Money out"}</option>
                        <option value="IN_POSITIVE">{isCard ? "Money received (a repayment or refund)" : "Money in"}</option>
                        <option value="BY_COLUMN">Either: another column says (Debit/Credit)</option>
                      </Select>
                    </div>
                  )}
                  {profile.columns.debit && !profile.columns.amount && (
                    <div>
                      <FormLabel htmlFor="out-negative">Money out is written</FormLabel>
                      <Select
                        id="out-negative"
                        value={profile.outNegative ? "minus" : "plain"}
                        onChange={(e) => change({ outNegative: e.target.value === "minus" })}
                      >
                        <option value="plain">Without a sign: 100.00</option>
                        <option value="minus">With a minus: -100.00</option>
                      </Select>
                    </div>
                  )}
                  {profile.columns.balance && (
                    <div>
                      <FormLabel htmlFor="balance-owed">The balance is</FormLabel>
                      <Select
                        id="balance-owed"
                        value={profile.balanceOwed ? "owed" : "held"}
                        onChange={(e) => change({ balanceOwed: e.target.value === "owed" })}
                      >
                        <option value="held">Money in the account</option>
                        <option value="owed">The amount owed</option>
                      </Select>
                    </div>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  Amounts come either as one column (with its sign) or as separate money out and money in columns: map one
                  or the other, and set the rest to &ldquo;not in this file&rdquo;.
                </p>
                {preview.dateFormats.length > 1 && preview.dateFormats.some((f) => f.startsWith("MM")) && (
                  <p className="text-sm text-amber-700">
                    These dates could be day first or month first. Check a date below against the bank&rsquo;s own statement.
                  </p>
                )}
                {preview.columnProblems.map((p) => (
                  <p key={p.message} className="text-sm text-red-600">
                    {p.message}
                  </p>
                ))}
                <p className="text-xs text-muted-foreground">
                  The lines below are read again whenever you change a setting. The settings are remembered for this account
                  after a successful import.
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5 space-y-2 text-sm">
                <p>
                  <strong>{preview.counts.total}</strong> lines
                  {preview.firstDate && preview.lastDate
                    ? `, ${formatDate(preview.firstDate)} to ${formatDate(preview.lastDate)}`
                    : ""}
                  : <strong>{preview.counts.toImport}</strong> to import
                  {preview.counts.duplicates > 0 && <>, {preview.counts.duplicates} already imported</>}
                  {preview.counts.invalid > 0 && (
                    <span className="text-red-600">, {preview.counts.invalid} with errors</span>
                  )}
                  .
                </p>
                {preview.leftOut.above.length + preview.leftOut.below.length > 0 && (
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer">
                      Not read as lines: {preview.leftOut.above.length} above the headings,{" "}
                      {preview.leftOut.below.length} after the last line
                    </summary>
                    <ul className="mt-1 space-y-0.5">
                      {[...preview.leftOut.above, ...preview.leftOut.below].map((row, i) => (
                        <li key={i}>{row}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {preview.balances.opening !== null && breaks.length === 0 && (
                  <p className="text-emerald-700">
                    The running balance follows on every line: {shownBalance(preview.balances.opening)}
                    {isCard ? " owed" : ""} to {shownBalance(preview.balances.closing ?? 0)}
                    {isCard ? " owed" : ""}.
                  </p>
                )}
                {breaks.length > 0 && (
                  <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 text-amber-800 space-y-2">
                    <p>
                      The running balance does not follow on {breaks.length} line{breaks.length === 1 ? "" : "s"} (first at row{" "}
                      {breaks[0].row}: expected {shownBalance(breaks[0].expected)}, the file says{" "}
                      {shownBalance(breaks[0].stated)}). A line may be missing from the export.
                    </p>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={allowBreaks} onChange={(e) => setAllowBreaks(e.target.checked)} />
                      Import anyway (recorded in the audit log)
                    </label>
                  </div>
                )}
                {preview.lookalikes > 0 && (
                  <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 text-amber-800 space-y-2">
                    <p>
                      {preview.lookalikes} line{preview.lookalikes === 1 ? " looks" : "s look"} already imported under another
                      description: the date and amount are the same. Usually this means the description columns were changed
                      since the last import; put them back to avoid importing the lines twice.
                    </p>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={allowLookalikes}
                        onChange={(e) => setAllowLookalikes(e.target.checked)}
                      />
                      They are different transactions: import anyway (recorded in the audit log)
                    </label>
                  </div>
                )}
                {preview.continuity && !preview.continuity.follows && (
                  <p className="text-amber-700">
                    This file does not pick up from the statement already held ({shownBalance(preview.continuity.previousBalance)}{" "}
                    on {formatDate(preview.continuity.previousDate)}): there may be a gap between the two exports.
                  </p>
                )}
                {preview.continuity?.follows && (
                  <p className="text-muted-foreground">Carries on from the statement already held.</p>
                )}
              </CardContent>
            </Card>

            {preview.lines.length > 0 && (
              <Card>
                <CardContent className="px-0 py-0 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                      <tr className="border-b border-border">
                        <th className="px-5 py-2 text-left font-semibold">Row</th>
                        <th className="px-3 py-2 text-left font-semibold">Date</th>
                        <th className="px-3 py-2 text-left font-semibold">Type</th>
                        <th className="px-3 py-2 text-left font-semibold">Description</th>
                        <th className="px-3 py-2 text-right font-semibold">Amount</th>
                        <th className="px-3 py-2 text-right font-semibold">{isCard ? "Owed" : "Balance"}</th>
                        <th className="px-5 py-2 text-left font-semibold" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {preview.lines.slice(0, SHOWN).map((l) => (
                        <tr key={l.row} className={l.duplicate ? "text-muted-foreground" : ""}>
                          <td className="px-5 py-2 tabular-nums">{l.row}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{l.date ? formatDate(l.date) : "—"}</td>
                          <td className="px-3 py-2">{l.type ?? ""}</td>
                          <td className="px-3 py-2">
                            {l.description}
                            {l.errors.map((e) => (
                              <span key={e} className="block text-xs text-red-600">
                                {e}
                              </span>
                            ))}
                          </td>
                          <td className={`px-3 py-2 text-right tabular-nums ${(l.amount ?? 0) > 0 ? "text-emerald-700" : ""}`}>
                            {l.amount === null ? "" : money(l.amount)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{l.balance === null ? "" : shownBalance(l.balance)}</td>
                          <td className="px-5 py-2">
                            {l.errors.length > 0 ? (
                              <Badge variant="danger" size="sm">Error</Badge>
                            ) : l.duplicate ? (
                              <Badge variant="neutral" size="sm">Already imported</Badge>
                            ) : (
                              <Badge variant="success" size="sm">New</Badge>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {preview.lines.length > SHOWN && (
                    <p className="px-5 py-3 text-xs text-muted-foreground">
                      Showing the first {SHOWN} of {preview.lines.length} lines; the counts above cover all of them.
                    </p>
                  )}
                </CardContent>
              </Card>
            )}

            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => router.push(`/books/bank/${account.id}`)} disabled={busy}>
                Cancel
              </Button>
              <Button disabled={busy || !canImport} onClick={commit}>
                Import {preview.counts.toImport} line{preview.counts.toImport === 1 ? "" : "s"}
              </Button>
            </div>
          </>
        )}
      </main>
    </>
  );
}
