"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { EmptyState } from "@/components/ui/empty-state";
import { clientFetch } from "@/lib/client-fetch";
import { BASE_CURRENCY, formatMoney, formatRate, toRate, toSterling } from "@/lib/currency";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import type { SerializedBankAccount } from "@/lib/accounting/serialize";
import type { ReconcileView } from "@/lib/accounting/reconciliation";
import type { Candidate, Confidence } from "@/lib/accounting/reconcile-match";
import { ConnectedMoneyForm } from "@/components/books/ConnectedMoneyForm";
import { TransferForm } from "@/components/books/TransferForm";
import { RECEIPT_ACCEPT, uploadReceipt } from "@/components/books/ReceiptsPanel";
import { CheckCircle2, Paperclip, Wand2 } from "lucide-react";

interface Recent {
  id: string;
  method: string;
  createdAt: string;
  statement: { date: string; description: string; amount: number }[];
  books: { entryId: string; label: string; number: number | null; missingReceipt: boolean }[];
}

interface Props {
  account: SerializedBankAccount;
  view: ReconcileView;
  accounts: { id: string; code: string; name: string; type: string }[];
  recent: Recent[];
  canReconcile: boolean;
}

interface Creating {
  accountId: string;
  memo: string;
  receipt: File | null;
  /** On a foreign account: units per £1, and where that came from. */
  rate: string;
  rateSource: string;
}

/** What a foreign amount comes to at a typed rate, or null while it is not one. */
function sterlingAt(amount: number, rate: string): string | null {
  try {
    return formatPence(Math.abs(toSterling(amount, toRate(rate))));
  } catch {
    return null;
  }
}

const CONFIDENCE: Record<Confidence, { label: string; variant: "success" | "warning" | "neutral" }> = {
  HIGH: { label: "Sure", variant: "success" },
  MEDIUM: { label: "Likely", variant: "warning" },
  LOW: { label: "Possible", variant: "neutral" },
};

export function ReconcileClient({ account, view, accounts, recent, canReconcile }: Props) {
  const router = useRouter();
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [creating, setCreating] = useState<Record<string, Creating | undefined>>({});
  const [transferring, setTransferring] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [paying, setPaying] = useState<Record<string, { contactId: string; ids: string[] } | undefined>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const foreign = view.currency !== BASE_CURRENCY;
  const money = (amount: number) => formatMoney(amount, view.currency);

  /** Opens "post to an account" on a line, with the last rate used on or before its day filled in to check. */
  function startCreating(line: { id: string; date: string }, accountId = "") {
    const offer = view.rates.find((r) => r.date <= line.date);
    setTransferring(null);
    setConnecting(null);
    setCreating({
      ...creating,
      [line.id]: {
        accountId,
        memo: "",
        receipt: null,
        rate: offer?.rate ?? "",
        rateSource: offer ? offer.source : "",
      },
    });
  }

  const suggestionFor = new Map(view.suggestions.map((s) => [s.statementLineId, s]));
  const autoCount = view.suggestions.filter((s) => s.auto).length;
  const base = `/api/books/bank-accounts/${account.id}/reconcile`;

  // Money in pays customers' invoices; money out pays suppliers' bills.
  const invoices = view.openInvoices.map((i) => ({ ...i, label: i.number }));
  const bills = view.openBills.map((b) => ({ ...b, label: b.reference ?? "Bill" }));
  const contactsOf = (docs: { contactId: string; contactName: string }[]) => [
    ...new Map(docs.map((d) => [d.contactId, d.contactName])).entries(),
  ];
  const customers = contactsOf(invoices);
  const suppliers = contactsOf(bills);

  async function send(path: string, init: RequestInit, success?: string) {
    setBusy(true);
    setMessage(null);
    const res = await clientFetch(path, init);
    setBusy(false);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      // A refused journal says why line by line; without the reasons the message is only "Journal cannot be posted".
      const problems = (Array.isArray(payload.problems) ? payload.problems : []) as { message: string; line?: number }[];
      const reasons = problems.map((p) => (p.line ? `line ${p.line}: ${p.message}` : p.message));
      setMessage({ tone: "error", text: [payload.error ?? `Request failed (${res.status})`, ...reasons].join(" — ") });
      return null;
    }
    if (success) setMessage({ tone: "ok", text: success });
    router.refresh();
    return payload;
  }

  async function accept(line: { id: string; date: string; connectedCompany: object | null }, c: Candidate) {
    const lineId = line.id;
    if (c.kind === "CREATE" && (foreign || line.connectedCompany)) {
      // The account is known, the rate is not, or whether this is a loan: that is for a person to check.
      startCreating(line, c.accountId);
    } else if (c.kind === "CREATE") {
      await send(
        `${base}/create`,
        { method: "POST", body: JSON.stringify({ statementLineId: lineId, accountId: c.accountId, memo: null }) },
        "Posted and matched."
      );
    } else if (c.kind === "BOOK") {
      await send(`${base}/match`, {
        method: "POST",
        body: JSON.stringify({ statementLineIds: [lineId], journalLineIds: c.journalLineIds }),
      });
    } else if (c.kind === "BILL") {
      await send(`${base}/bills`, {
        method: "POST",
        body: JSON.stringify({ statementLineId: lineId, billIds: c.billIds }),
      });
    } else {
      await send(`${base}/invoices`, {
        method: "POST",
        body: JSON.stringify({ statementLineId: lineId, invoiceIds: c.invoiceIds }),
      });
    }
  }

  /** Posts the line to an account and matches it, then attaches the receipt chosen with it, if any. */
  async function postAndMatch(lineId: string, create: Creating, notConnected: boolean) {
    const result = await send(`${base}/create`, {
      method: "POST",
      body: JSON.stringify({
        statementLineId: lineId,
        accountId: create.accountId,
        memo: create.memo.trim() || null,
        // The note beside the button has said it looks like money with a connected company.
        ...(notConnected ? { notConnected } : {}),
        ...(foreign ? { exchangeRate: create.rate.trim(), rateSource: create.rateSource.trim() } : {}),
      }),
    });
    if (!result) return;
    setCreating((current) => ({ ...current, [lineId]: undefined }));
    if (!create.receipt) return;
    setBusy(true);
    const refused = await uploadReceipt(result.journalEntryId, create.receipt);
    setBusy(false);
    setMessage(
      refused
        ? { tone: "error", text: `Posted and matched, but the receipt was not attached: ${refused}. Attach it from the journal.` }
        : { tone: "ok", text: "Posted and matched, with the receipt attached." }
    );
    router.refresh();
  }

  /** Attaches a receipt to a journal that was posted from this screen earlier. */
  async function attachTo(entryId: string, file: File) {
    setBusy(true);
    setMessage(null);
    const refused = await uploadReceipt(entryId, file);
    setBusy(false);
    setMessage(refused ? { tone: "error", text: refused } : { tone: "ok", text: "Receipt attached." });
    router.refresh();
  }

  async function auto() {
    const result = await send(`${base}/auto`, { method: "POST" });
    if (result) {
      const did = [
        result.paymentsRecorded && `recording ${result.paymentsRecorded} payment${result.paymentsRecorded === 1 ? "" : "s"}`,
        result.journalsPosted &&
          `posting ${result.journalsPosted} line${result.journalsPosted === 1 ? "" : "s"} the way ${result.journalsPosted === 1 ? "it was" : "they were"} posted before`,
      ].filter(Boolean);
      setMessage({
        tone: "ok",
        text: `Matched ${result.matched} line${result.matched === 1 ? "" : "s"}${did.length ? `, ${did.join(" and ")}` : ""}. ${result.left} left to look at.`,
      });
    }
  }

  return (
    <>
      <Topbar
        title="Reconcile"
        subtitle={`${account.name} · ${account.details}`}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Bank", href: "/books/bank" },
          { label: account.name, href: `/books/bank/${account.id}` },
          { label: "Reconcile", href: `/books/bank/${account.id}/reconcile` },
        ]}
        actions={
          canReconcile && autoCount > 0 ? (
            <Button size="sm" disabled={busy} onClick={auto}>
              <Wand2 className="w-3.5 h-3.5" /> Auto-reconcile {autoCount}
            </Button>
          ) : null
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        {account.kind === "CREDIT_CARD" && (
          <p className="text-sm text-muted-foreground">
            On a card, money out is a purchase: post it to the cost it is, or mark it as the payment of a
            supplier&apos;s bill. Money in is a refund or the repayment from the bank — a repayment already posted
            from the bank statement is offered as a match, so it is counted once.
          </p>
        )}
        {foreign && (
          <p className="text-sm text-muted-foreground">
            This account is in {view.currency}, and so is every amount here. Posting a line asks for the exchange rate and
            shows what it comes to in pounds. Record money moved to or from your sterling account as a transfer.
          </p>
        )}
        <p className="text-sm text-muted-foreground">
          {view.lines.length === 0
            ? "Every statement line is reconciled."
            : `${view.lines.length} statement line${view.lines.length === 1 ? "" : "s"} to reconcile; ${autoCount} can be matched automatically. Only matches marked Sure are applied automatically — everything else waits for you. Lines you post or match by hand are remembered${foreign ? ", so the account is filled in next time." : ": once the same kind of line has gone the same way twice, the next one is Sure."}`}
        </p>

        {message && (
          <div
            className={
              message.tone === "ok"
                ? "rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm text-emerald-700"
                : "rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700"
            }
          >
            {message.text}
          </div>
        )}

        {view.lines.length === 0 ? (
          <Card>
            <CardContent className="p-0">
              <EmptyState icon={CheckCircle2} title="All reconciled" description="Import the next statement when it is ready." />
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-3">
            {view.lines.map((line) => {
              const suggestion = suggestionFor.get(line.id);
              const candidates = suggestion?.candidates ?? [];
              const pick = candidates[chosen[line.id] ?? 0];
              const create = creating[line.id];
              const pay = paying[line.id];
              const moneyIn = line.amount > 0;
              const docs = moneyIn ? invoices : bills;
              const contacts = moneyIn ? customers : suppliers;
              const words = moneyIn
                ? { party: "Customer paying…", docs: "invoices", extra: "the customer's credit", endpoint: "invoices", key: "invoiceIds", start: "Mark as customer payment…" }
                : { party: "Supplier paid…", docs: "bills", extra: "paid on account", endpoint: "bills", key: "billIds", start: "Mark as supplier payment…" };
              const size = Math.abs(line.amount);
              const payDocs = pay ? docs.filter((d) => d.contactId === pay.contactId) : [];
              const payTotal = payDocs.filter((d) => pay?.ids.includes(d.id)).reduce((n, d) => n + d.amountDue, 0);
              return (
                <Card key={line.id}>
                  <CardContent className="p-4 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="font-medium">{line.description}</p>
                        <p className="text-xs text-muted-foreground">
                          {formatDate(line.date)}
                          {line.type ? ` · ${line.type}` : ""}
                        </p>
                      </div>
                      <p className={`tabular-nums font-semibold ${line.amount > 0 ? "text-emerald-700" : ""}`}>
                        {money(line.amount)}
                      </p>
                    </div>

                    {line.connectedCompany && (
                      <p className="text-sm text-amber-700">
                        This looks like money with {line.connectedCompany.name}, a connected company. Say whether it was a
                        loan, shares or a payment for something: a loan or shares must not be counted as{" "}
                        {moneyIn ? "income" : "a cost"}.
                      </p>
                    )}

                    {pick ? (
                      <div className="rounded-lg border border-border p-3 flex flex-wrap items-center justify-between gap-3 text-sm">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <Badge variant={CONFIDENCE[pick.confidence].variant} size="sm">
                              {CONFIDENCE[pick.confidence].label}
                            </Badge>
                            <span>{pick.label}</span>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {pick.reasons.join(" · ")}
                            {pick.kind === "CREATE"
                              ? foreign
                                ? " · you check the exchange rate before it is posted"
                                : " · matching posts it to the books"
                              : pick.kind !== "BOOK" && " · matching records the payment"}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          {candidates.length > 1 && (
                            <Select
                              aria-label={`Other matches for ${line.description}`}
                              className="w-56"
                              value={String(chosen[line.id] ?? 0)}
                              onChange={(e) => setChosen({ ...chosen, [line.id]: Number(e.target.value) })}
                            >
                              {candidates.map((c, i) => (
                                <option key={i} value={i}>
                                  {CONFIDENCE[c.confidence].label}: {c.label}
                                </option>
                              ))}
                            </Select>
                          )}
                          {canReconcile && (
                            <Button size="sm" disabled={busy} onClick={() => accept(line, pick)}>
                              {pick.kind === "CREATE" && (foreign || line.connectedCompany) ? "Check and post…" : "Match"}
                            </Button>
                          )}
                        </div>
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">Nothing in the books matches this yet.</p>
                    )}

                    {canReconcile && line.amount !== 0 && contacts.length > 0 && !create && transferring !== line.id && connecting !== line.id &&
                      (pay ? (
                        <div className="rounded-lg border border-border p-3 space-y-2 text-sm">
                          <Select
                            aria-label={`${moneyIn ? "Customer" : "Supplier"} for ${line.description}`}
                            className="w-64"
                            value={pay.contactId}
                            onChange={(e) =>
                              setPaying({
                                ...paying,
                                [line.id]: {
                                  contactId: e.target.value,
                                  ids: docs.filter((d) => d.contactId === e.target.value).map((d) => d.id),
                                },
                              })
                            }
                          >
                            <option value="">{words.party}</option>
                            {contacts.map(([id, name]) => (
                              <option key={id} value={id}>
                                {name}
                              </option>
                            ))}
                          </Select>
                          {payDocs.map((d) => (
                            <label key={d.id} className="flex items-center gap-2">
                              <input
                                type="checkbox"
                                checked={pay.ids.includes(d.id)}
                                onChange={(e) =>
                                  setPaying({
                                    ...paying,
                                    [line.id]: {
                                      ...pay,
                                      ids: e.target.checked
                                        ? payDocs.filter((x) => x.id === d.id || pay.ids.includes(x.id)).map((x) => x.id)
                                        : pay.ids.filter((x) => x !== d.id),
                                    },
                                  })
                                }
                              />
                              <span>
                                {d.label} · {formatDate(d.issueDate)} · {money(d.amountDue)} owed
                              </span>
                            </label>
                          ))}
                          {pay.ids.length > 0 && (
                            <p className="text-xs text-muted-foreground">
                              {payTotal === size
                                ? `Exactly what these ${words.docs} owe.`
                                : payTotal > size
                                  ? `The money covers the oldest first; ${money(payTotal - size)} of these stays owed.`
                                  : `${money(size - payTotal)} more than these owe; the extra is kept as ${words.extra}.`}
                            </p>
                          )}
                          <div className="flex gap-2">
                            <Button
                              size="sm"
                              disabled={busy || pay.ids.length === 0}
                              onClick={() =>
                                send(
                                  `${base}/${words.endpoint}`,
                                  { method: "POST", body: JSON.stringify({ statementLineId: line.id, [words.key]: pay.ids }) },
                                  "Payment recorded and matched."
                                ).then((ok) => ok && setPaying({ ...paying, [line.id]: undefined }))
                              }
                            >
                              Record payment and match
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setPaying({ ...paying, [line.id]: undefined })}>
                              Cancel
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <Button
                          size="sm"
                          onClick={() => setPaying({ ...paying, [line.id]: { contactId: "", ids: [] } })}
                        >
                          {words.start}
                        </Button>
                      ))}

                    {canReconcile &&
                      (create ? (
                        <div className="flex flex-wrap items-end gap-2">
                          <Select
                            aria-label={`Account for ${line.description}`}
                            className="w-64"
                            value={create.accountId}
                            onChange={(e) => setCreating({ ...creating, [line.id]: { ...create, accountId: e.target.value } })}
                          >
                            <option value="">Post to account…</option>
                            {accounts.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.code} {a.name}
                              </option>
                            ))}
                          </Select>
                          <Input
                            aria-label={`Memo for ${line.description}`}
                            className="w-64"
                            placeholder={line.description}
                            value={create.memo}
                            onChange={(e) => setCreating({ ...creating, [line.id]: { ...create, memo: e.target.value } })}
                          />
                          {foreign && (
                            <>
                              <Input
                                aria-label={`Exchange rate for ${line.description}`}
                                className="w-36"
                                inputMode="decimal"
                                placeholder={`${view.currency} per £1`}
                                value={create.rate}
                                onChange={(e) => setCreating({ ...creating, [line.id]: { ...create, rate: e.target.value } })}
                              />
                              <Input
                                aria-label={`Where the rate for ${line.description} came from`}
                                className="w-56"
                                placeholder="Where the rate came from"
                                maxLength={100}
                                value={create.rateSource}
                                onChange={(e) =>
                                  setCreating({ ...creating, [line.id]: { ...create, rateSource: e.target.value } })
                                }
                              />
                            </>
                          )}
                          <label className="inline-flex items-center gap-1.5 h-9 px-3 rounded-md border border-input text-sm cursor-pointer hover:bg-muted/40 max-w-64">
                            <Paperclip className="w-3.5 h-3.5 shrink-0" aria-hidden />
                            <span className="truncate">{create.receipt ? create.receipt.name : "Receipt (optional)"}</span>
                            <input
                              type="file"
                              accept={RECEIPT_ACCEPT}
                              className="sr-only"
                              aria-label={`Receipt for ${line.description}`}
                              onChange={(e) =>
                                setCreating({ ...creating, [line.id]: { ...create, receipt: e.target.files?.[0] ?? null } })
                              }
                            />
                          </label>
                          <Button size="sm" disabled={busy || !create.accountId || (foreign && (!sterlingAt(line.amount, create.rate) || !create.rateSource.trim()))} onClick={() => postAndMatch(line.id, create, line.connectedCompany !== null)}>
                            Post and match
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setCreating({ ...creating, [line.id]: undefined })}>
                            Cancel
                          </Button>
                        </div>
                      ) : connecting === line.id ? (
                        <ConnectedMoneyForm
                          line={line}
                          currency={view.currency}
                          companies={view.connectedCompanies}
                          rate={view.rates.find((r) => r.date <= line.date) ?? null}
                          busy={busy}
                          onCancel={() => setConnecting(null)}
                          onSubmit={(body) =>
                            send(
                              `${base}/connected`,
                              { method: "POST", body: JSON.stringify({ statementLineId: line.id, ...body }) },
                              "Recorded and matched."
                            ).then((ok) => ok && setConnecting(null))
                          }
                        />
                      ) : transferring === line.id ? (
                        <TransferForm
                          line={line}
                          currency={view.currency}
                          accounts={view.transferAccounts}
                          busy={busy}
                          onCancel={() => setTransferring(null)}
                          onSubmit={(body) =>
                            send(
                              `${base}/transfer`,
                              { method: "POST", body: JSON.stringify({ statementLineId: line.id, ...body }) },
                              "Transfer recorded and matched."
                            ).then((ok) => ok && setTransferring(null))
                          }
                        />
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {view.connectedCompanies.length > 0 && account.kind === "BANK" && line.amount !== 0 && !pay && (
                            <Button
                              variant={line.connectedCompany ? "outline" : "ghost"}
                              size="sm"
                              onClick={() => {
                                setTransferring(null);
                                setConnecting(line.id);
                              }}
                            >
                              Money with a connected company…
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => startCreating(line)}
                          >
                            {line.amount < 0
                              ? suppliers.length > 0
                                ? "Other money out (not a bill)…"
                                : "Spend money…"
                              : customers.length > 0
                                ? "Other money in (not an invoice)…"
                                : "Receive money…"}
                          </Button>
                          {view.transferAccounts.length > 0 && !pay && (
                            <Button variant="ghost" size="sm" onClick={() => {
                              setConnecting(null);
                              setTransferring(line.id);
                            }}>
                              {foreign
                                ? "Transfer with a sterling account…"
                                : `Transfer ${moneyIn ? "from" : "to"} a foreign account…`}
                            </Button>
                          )}
                        </div>
                      ))}
                    {foreign && create && sterlingAt(line.amount, create.rate) && (
                      <p className="text-xs text-muted-foreground" role="status">
                        {money(Math.abs(line.amount))} at {formatRate(toRate(create.rate), view.currency)} is{" "}
                        {sterlingAt(line.amount, create.rate)}.
                        {(() => {
                          const offer = view.rates.find((r) => r.date <= line.date);
                          return offer && offer.rate === create.rate.trim()
                            ? ` Last used for ${formatDate(offer.date)}: check it is still right.`
                            : "";
                        })()}
                      </p>
                    )}
                    {canReconcile && create && line.connectedCompany && (
                      <p className="text-xs text-amber-700">
                        Post it here only if it is not a loan or shares. Otherwise cancel and choose &ldquo;Money with a
                        connected company&rdquo;.
                      </p>
                    )}
                    {canReconcile && contacts.length > 0 && create && (
                      <p className="text-xs text-amber-700">
                        {moneyIn
                          ? "Invoices already count as income. If this money pays one, cancel and mark it as a customer payment instead, or the income is counted twice."
                          : "Bills already count as costs. If this money pays one, cancel and mark it as a supplier payment instead, or the cost is counted twice."}
                      </p>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}

        {view.bookOnly.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle>In the books, not yet on the statement</CardTitle>
            </CardHeader>
            <CardContent className="px-0 pb-0">
              <table className="w-full text-sm">
                <tbody className="divide-y divide-border">
                  {view.bookOnly.map((b) => (
                    <tr key={b.journalLineId}>
                      <td className="px-5 py-2 whitespace-nowrap">{formatDate(b.date)}</td>
                      <td className="px-3 py-2">
                        <Link href={`/books/journals/${b.entryId}`} className="text-primary hover:underline">
                          {b.journalNumber ? `#${b.journalNumber} ` : ""}
                          {b.label}
                        </Link>
                      </td>
                      <td className="px-5 py-2 text-right tabular-nums">{money(b.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="px-5 py-3 text-xs text-muted-foreground">
                Usually money in transit, or an entry dated after the last statement imported. If one never
                appears on a statement, it may not have happened.
              </p>
            </CardContent>
          </Card>
        )}

        {recent.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle>Recently reconciled</CardTitle>
            </CardHeader>
            <CardContent className="px-0 pb-0">
              <table className="w-full text-sm">
                <tbody className="divide-y divide-border">
                  {recent.map((r) => (
                    <tr key={r.id}>
                      <td className="px-5 py-2">
                        {r.statement.map((s) => (
                          <span key={s.description + s.date} className="block">
                            {formatDate(s.date)} · {s.description} ·{" "}
                            <span className="tabular-nums">{money(s.amount)}</span>
                          </span>
                        ))}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">
                        {r.books.map((b) => (
                          <span key={b.entryId} className="flex flex-wrap items-center gap-x-2">
                            <Link href={`/books/journals/${b.entryId}`} className="hover:underline">
                              {b.label}
                            </Link>
                            {b.missingReceipt && canReconcile && (
                              <label className="inline-flex items-center gap-1 text-xs text-amber-700 cursor-pointer hover:underline">
                                <Paperclip className="w-3 h-3" aria-hidden /> Attach receipt
                                <input
                                  type="file"
                                  accept={RECEIPT_ACCEPT}
                                  className="sr-only"
                                  aria-label={`Receipt for ${b.label}`}
                                  disabled={busy}
                                  onChange={(e) => {
                                    const file = e.target.files?.[0];
                                    e.target.value = "";
                                    if (file) void attachTo(b.entryId, file);
                                  }}
                                />
                              </label>
                            )}
                          </span>
                        ))}
                      </td>
                      <td className="px-3 py-2">
                        <Badge variant={r.method === "AUTO" ? "success" : "neutral"} size="sm">
                          {r.method === "AUTO" ? "Auto" : "Manual"}
                        </Badge>
                      </td>
                      <td className="px-5 py-2 text-right">
                        {canReconcile && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              send(`/api/books/reconciliations/${r.id}`, { method: "DELETE" }, "Unmatched. Anything the match created is still in the books.")
                            }
                          >
                            Unmatch
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}
      </main>
    </>
  );
}
