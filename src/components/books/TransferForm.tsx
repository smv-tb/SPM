"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { BASE_CURRENCY, formatMoney, formatRate, rateBetween } from "@/lib/currency";
import { toPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { daysApart } from "@/lib/accounting/reconcile-match";
import type { TransferAccount } from "@/lib/accounting/reconciliation";

interface Props {
  line: { id: string; date: string; amount: number };
  /** What the line is in. */
  currency: string;
  accounts: TransferAccount[];
  busy: boolean;
  onSubmit: (body: { otherBankAccountId: string; otherStatementLineId: string | null; otherAmount: string | null }) => void;
  onCancel: () => void;
}

const TYPED = "typed";

/**
 * The other half of money moved between our own accounts in two currencies:
 * its line on the other statement, or its amount when that is not imported
 * yet. The rate the two amounts make is shown before anything is posted, since
 * a wrong line shows up there first.
 */
export function TransferForm({ line, currency, accounts, busy, onSubmit, onCancel }: Props) {
  const [accountId, setAccountId] = useState(accounts[0]?.bankAccountId ?? "");
  const [choice, setChoice] = useState("");
  const [amount, setAmount] = useState("");
  const other = accounts.find((a) => a.bankAccountId === accountId);
  if (!other) return null;

  const lines = other.lines
    .filter((l) => Math.sign(l.amount) === -Math.sign(line.amount))
    .sort((a, b) => daysApart(a.date, line.date) - daysApart(b.date, line.date));
  // With nothing on the other statement to choose from, the amount is all there is to ask for.
  const typing = choice === TYPED || lines.length === 0;
  const picked = typing ? null : lines.find((l) => l.id === choice);

  let theirs = picked ? Math.abs(picked.amount) : 0;
  if (typing) {
    try {
      theirs = Math.max(0, toPence(amount));
    } catch {
      theirs = 0;
    }
  }
  const ours = Math.abs(line.amount);
  let rate: string | null = null;
  if (theirs > 0) {
    try {
      const abroad = currency === BASE_CURRENCY ? other.currency : currency;
      rate = formatRate(currency === BASE_CURRENCY ? rateBetween(theirs, ours) : rateBetween(ours, theirs), abroad);
    } catch {
      rate = null;
    }
  }

  return (
    <div className="rounded-lg border border-border p-3 space-y-3 text-sm">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <FormLabel htmlFor={`transfer-account-${line.id}`}>{line.amount < 0 ? "Sent to" : "Came from"}</FormLabel>
          <Select
            id={`transfer-account-${line.id}`}
            className="w-56"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              setChoice("");
              setAmount("");
            }}
          >
            {accounts.map((a) => (
              <option key={a.bankAccountId} value={a.bankAccountId}>
                {a.name} ({a.currency})
              </option>
            ))}
          </Select>
        </div>
        {lines.length > 0 && (
          <div>
            <FormLabel htmlFor={`transfer-line-${line.id}`}>On that statement</FormLabel>
            <Select
              id={`transfer-line-${line.id}`}
              className="w-80 max-w-full"
              value={choice}
              onChange={(e) => setChoice(e.target.value)}
            >
              <option value="">Choose the line…</option>
              {lines.map((l) => (
                <option key={l.id} value={l.id}>
                  {formatDate(l.date)} · {formatMoney(Math.abs(l.amount), other.currency)} · {l.description}
                </option>
              ))}
              <option value={TYPED}>Not on it yet: type the amount</option>
            </Select>
          </div>
        )}
        {typing && (
          <div>
            <FormLabel htmlFor={`transfer-amount-${line.id}`}>
              {line.amount < 0 ? "Amount that arrived" : "Amount that was sent"} ({other.currency})
            </FormLabel>
            <Input
              id={`transfer-amount-${line.id}`}
              className="w-44"
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground" role="status">
        {rate
          ? `${formatMoney(ours, currency)} for ${formatMoney(theirs, other.currency)}, which is ${rate}.`
          : "The exchange rate is worked out from the two amounts."}
        {typing && " The line on the other statement is offered as a match once it is imported."}
      </p>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={busy || rate === null}
          onClick={() =>
            onSubmit({
              otherBankAccountId: other.bankAccountId,
              otherStatementLineId: picked?.id ?? null,
              otherAmount: typing ? amount.trim() : null,
            })
          }
        >
          Record transfer and match
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
