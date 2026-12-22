"use client";

/**
 * What the invoice / credit note form and the bill form share: the saving
 * flow (save, then approve an existing draft), per-line problems from the
 * server, the line amount and remove button, the VAT breakdown and the
 * buttons. Each form keeps its own fields and wording.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence, toPence } from "@/lib/money";
import { lineAmountPence, toMilli } from "@/lib/accounting/sales";
import type { vatTotalsByCode } from "@/lib/accounting/vat-codes";
import { Trash2 } from "lucide-react";

interface Problem {
  code: string;
  message: string;
  line?: number;
}

/** Pence for the running total; unparseable text reads as zero until submit says so. */
export function safeLineAmount(line: { quantity: string; unitPrice: string }): number {
  try {
    return lineAmountPence(toMilli(line.quantity || "0"), toPence(line.unitPrice || "0"));
  } catch {
    return 0;
  }
}

/**
 * Saves a document: POST to create (which can approve as it creates), PUT to
 * change an existing draft, which then takes the approve step separately.
 * Keeps the server's refusal and its per-line problems for the form to show.
 */
export function useDocumentSave(onSaved: (id: string) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [problems, setProblems] = useState<Problem[]>([]);

  async function refused(res: Response, fallback: string) {
    const payload = await res.json().catch(() => ({}));
    setError(payload.error ?? `${fallback} (${res.status})`);
    setProblems(Array.isArray(payload.problems) ? payload.problems : []);
  }

  /** `existingUrl` is the draft's own URL when editing, null when creating at `createUrl`. */
  async function save({
    createUrl,
    existingUrl,
    body,
    approve,
  }: {
    createUrl: string;
    existingUrl: string | null;
    body: unknown;
    approve: boolean;
  }) {
    setBusy(true);
    setError("");
    setProblems([]);

    const res = await clientFetch(existingUrl ?? createUrl, {
      method: existingUrl ? "PUT" : "POST",
      body: JSON.stringify(body),
    });
    setBusy(false);

    if (!res.ok) {
      await refused(res, "Request failed");
      return;
    }
    const saved = await res.json();

    if (approve && existingUrl) {
      setBusy(true);
      const approved = await clientFetch(`${existingUrl}/approve`, { method: "POST" });
      setBusy(false);
      if (!approved.ok) {
        await refused(approved, "Could not approve");
        return;
      }
    }

    onSaved(saved.id);
  }

  const generalProblems = problems.filter((p) => p.line === undefined);
  const problemsFor = (index: number) => problems.filter((p) => p.line === index + 1);

  return { busy, error, generalProblems, problemsFor, save };
}

export function ProblemList({ problems }: { problems: Problem[] }) {
  return (
    <>
      {problems.map((p) => (
        <p key={p.code} className="text-sm text-red-600">
          {p.message}
        </p>
      ))}
    </>
  );
}

/** The line's amount and its remove button, at the end of the line's row. */
export function LineAmountCell({
  amount,
  index,
  onlyLine,
  onRemove,
}: {
  amount: number;
  index: number;
  onlyLine: boolean;
  onRemove: () => void;
}) {
  return (
    <div className="md:col-span-2 flex items-center justify-between md:justify-end gap-2 pt-2">
      <span className="tabular-nums">{formatPence(amount)}</span>
      <Button variant="ghost" size="sm" aria-label={`Remove line ${index + 1}`} disabled={onlyLine} onClick={onRemove}>
        <Trash2 className="w-3.5 h-3.5" />
      </Button>
    </div>
  );
}

/** One row per VAT rate charged, in the form's totals box. */
export function VatBreakdown({ rows }: { rows: ReturnType<typeof vatTotalsByCode> }) {
  return (
    <>
      {rows
        .filter((row) => row.vat !== 0)
        .map((row) => (
          <div key={row.code} className="flex justify-between">
            <span className="text-muted-foreground">VAT {row.rateBp / 100}% on {formatPence(row.net)}</span>
            <span className="tabular-nums">{formatPence(row.vat)}</span>
          </div>
        ))}
    </>
  );
}

/** Problems that belong to no line, the refusal, then Cancel / Save draft / Approve. */
export function FormFooter({
  generalProblems,
  error,
  busy,
  ready,
  total,
  canApprove,
  onCancel,
  onSubmit,
}: {
  generalProblems: Problem[];
  error: string;
  busy: boolean;
  /** A contact is chosen. */
  ready: boolean;
  total: number;
  canApprove: boolean;
  onCancel: () => void;
  onSubmit: (approve: boolean) => void;
}) {
  return (
    <>
      <ProblemList problems={generalProblems} />
      {error && <p className="text-sm text-red-600">{error}</p>}

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button variant="outline" disabled={busy || !ready} onClick={() => onSubmit(false)}>
          Save draft
        </Button>
        {canApprove && (
          <Button disabled={busy || !ready || total <= 0} onClick={() => onSubmit(true)}>
            Approve
          </Button>
        )}
      </div>
    </>
  );
}
