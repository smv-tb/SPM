"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { FormLabel } from "@/components/ui/form-label";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { VAT_BOXES, VAT_BOX_LABEL, netVatDirection, type SourceBox, type VatBoxes } from "@/lib/accounting/vat-return";
import type { VatReturnContext, VatReturnSummary, VatReturnView } from "@/lib/accounting/vat-returns";
import { AlertTriangle, ChevronDown, ChevronRight, Download, Info } from "lucide-react";

interface Props {
  from: string;
  to: string;
  today: string;
  result: { error: string } | { view: VatReturnView };
  returns: VatReturnSummary[];
  context: VatReturnContext;
  canFile: boolean;
}

const DRILLABLE: SourceBox[] = [1, 4, 6, 7];

const pounds = (n: number) => `${n < 0 ? "-" : ""}£${Math.abs(n).toLocaleString("en-GB")}`;

function boxValue(box: number, boxes: VatBoxes): string {
  const v = boxes[`box${box}` as keyof VatBoxes];
  return box <= 5 ? formatPence(v) : pounds(v);
}

const period = (from: string, to: string) => `${formatDate(from)} – ${formatDate(to)}`;

export function VatReturnClient({ from: initialFrom, to: initialTo, today, result, returns, context, canFile }: Props) {
  const router = useRouter();
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [open, setOpen] = useState<SourceBox | null>(null);
  const [reference, setReference] = useState("");
  const [filing, setFiling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const view = "view" in result ? result.view : null;
  const filed = view?.filedAt != null;
  const overlapsFiled = !filed && view != null && context.filedTo != null && view.periodStart <= context.filedTo;
  const periodEnded = view != null && view.periodEnd < today;
  const csvHref = view
    ? filed
      ? `/api/books/vat-returns/${view.id}?format=csv`
      : `/api/books/vat-returns/preview?from=${view.periodStart}&to=${view.periodEnd}&format=csv`
    : null;

  async function markFiled() {
    if (!view) return;
    const direction = netVatDirection(view.boxes.box5);
    const ok = await confirmDialog({
      title: "Mark this return as filed?",
      message:
        `${period(view.periodStart, view.periodEnd)}: ` +
        (direction === "pay"
          ? `${formatPence(view.boxes.box5)} to pay HMRC. `
          : direction === "reclaim"
            ? `${formatPence(-view.boxes.box5)} to reclaim from HMRC. `
            : "Nothing to pay or reclaim. ") +
        "The figures are kept as they are now and cannot be changed. Anything posted into this period later goes on the next return.",
      confirmLabel: "Mark as filed",
      destructive: false,
    });
    if (!ok) return;
    setFiling(true);
    setError(null);
    try {
      const res = await clientFetch("/api/books/vat-returns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: view.periodStart, to: view.periodEnd, reference: reference || null, expected: view.boxes }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setError(body?.error ?? "The return could not be marked as filed.");
        return;
      }
      router.push(`/books/vat-return?id=${body.id}`);
      router.refresh();
    } finally {
      setFiling(false);
    }
  }

  return (
    <>
      <Topbar
        title="VAT return"
        subtitle={view ? `${period(view.periodStart, view.periodEnd)}${filed ? " · filed" : ""}` : undefined}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "VAT return", href: "/books/vat-return" },
        ]}
        actions={
          csvHref ? (
            <Button variant="outline" size="sm" asChild>
              <a href={csvHref}>
                <Download className="w-3.5 h-3.5" /> CSV
              </a>
            </Button>
          ) : null
        }
      />
      <main className="flex-1 overflow-auto p-6 space-y-5 max-w-4xl">
        {!context.vatRegistered && (
          <p className="flex items-start gap-2 text-sm text-muted-foreground">
            <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden />
            The company is not VAT registered, so documents carry no VAT codes and the return is empty. Registration is set in Books settings.
          </p>
        )}

        {filed ? (
          <p className="text-sm">
            Filed on {formatDate(view!.filedAt!)}
            {view!.filedByName ? ` by ${view!.filedByName}` : ""}
            {view!.reference ? ` · reference ${view!.reference}` : ""}.{" "}
            <Link href="/books/vat-return" className="text-primary hover:underline">
              Work out the next return
            </Link>
          </p>
        ) : (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              router.push(`/books/vat-return?from=${from}&to=${to}`);
            }}
          >
            <div>
              <FormLabel htmlFor="vat-from">Period from</FormLabel>
              <Input id="vat-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div>
              <FormLabel htmlFor="vat-to">To</FormLabel>
              <Input id="vat-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </div>
            <Button type="submit" variant="outline">
              Show
            </Button>
          </form>
        )}

        {"error" in result && (
          <p role="alert" className="text-sm text-destructive">
            {result.error}
          </p>
        )}

        {view && (
          <>
            {overlapsFiled && (
              <p role="alert" className="flex items-start gap-2 text-sm text-destructive">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden />
                A return has already been filed up to {formatDate(context.filedTo!)}. Lines it counted are left out here; the next return starts the day after.
              </p>
            )}
            {view.lateLineCount > 0 && (
              <p className="flex items-start gap-2 text-sm text-muted-foreground">
                <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden />
                Includes {view.lateLineCount === 1 ? "1 line" : `${view.lateLineCount} lines`} dated before this period, posted after its return was filed.
              </p>
            )}

            <Card>
              <CardContent className="p-0">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="px-4 py-2 font-medium w-14">Box</th>
                      <th className="px-4 py-2 font-medium">Description</th>
                      <th className="px-4 py-2 font-medium text-right">Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {VAT_BOXES.map((box) => {
                      const drill = DRILLABLE.includes(box as SourceBox) ? (box as SourceBox) : null;
                      const entries = drill ? view.entries[drill] : [];
                      const expanded = drill !== null && open === drill;
                      return (
                        <Fragment key={box}>
                          <tr className={`border-b border-border ${box === 5 ? "font-semibold" : ""}`}>
                            <td className="px-4 py-2 tabular-nums">{box}</td>
                            <td className="px-4 py-2">
                              {drill && entries.length > 0 ? (
                                <button
                                  type="button"
                                  className="flex items-center gap-1 text-left hover:underline"
                                  aria-expanded={expanded}
                                  onClick={() => setOpen(expanded ? null : drill)}
                                >
                                  {expanded ? <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" aria-hidden />}
                                  {VAT_BOX_LABEL[box]}
                                </button>
                              ) : (
                                VAT_BOX_LABEL[box]
                              )}
                            </td>
                            <td className="px-4 py-2 text-right tabular-nums">{boxValue(box, view.boxes)}</td>
                          </tr>
                          {expanded && (
                            <tr className="border-b border-border bg-muted/40">
                              <td />
                              <td colSpan={2} className="px-4 py-2">
                                <table className="w-full text-xs">
                                  <thead>
                                    <tr className="text-left text-muted-foreground">
                                      <th className="py-1 font-medium">Date</th>
                                      <th className="py-1 font-medium">Journal</th>
                                      <th className="py-1 font-medium">Description</th>
                                      <th className="py-1 font-medium">Code</th>
                                      <th className="py-1 font-medium text-right">Amount</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {entries.map((e) => (
                                      <tr key={e.entryId}>
                                        <td className="py-1 whitespace-nowrap">{formatDate(e.date)}</td>
                                        <td className="py-1">
                                          <Link href={`/books/journals/${e.entryId}`} className="text-primary hover:underline">
                                            {e.journalNumber ? `#${e.journalNumber}` : "Open"}
                                          </Link>
                                        </td>
                                        <td className="py-1">
                                          {e.memo}
                                          {e.date < view.periodStart && <span className="text-muted-foreground"> (late)</span>}
                                          {e.notional && <span className="text-muted-foreground"> (reverse charge, worked out)</span>}
                                        </td>
                                        <td className="py-1">{e.vatCodes.join(", ")}</td>
                                        <td className="py-1 text-right tabular-nums">{formatPence(e.amount)}</td>
                                      </tr>
                                    ))}
                                    {(drill === 6 || drill === 7) && (
                                      <tr className="text-muted-foreground">
                                        <td colSpan={4} className="py-1">
                                          Total to the penny (the box drops the pence)
                                        </td>
                                        <td className="py-1 text-right tabular-nums">
                                          {formatPence(drill === 6 ? view.netPence.box6 : view.netPence.box7)}
                                        </td>
                                      </tr>
                                    )}
                                  </tbody>
                                </table>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </CardContent>
            </Card>

            <p className="text-sm text-muted-foreground">
              {netVatDirection(view.boxes.box5) === "pay"
                ? `${formatPence(view.boxes.box5)} to pay HMRC.`
                : netVatDirection(view.boxes.box5) === "reclaim"
                  ? `${formatPence(-view.boxes.box5)} to reclaim from HMRC.`
                  : "Nothing to pay or reclaim."}{" "}
              Worked out from posted journals dated in the period (accrual basis). Your accountant submits it to HMRC; mark it filed here once they have.
            </p>

            {!filed && canFile && context.vatRegistered && (
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <FormLabel htmlFor="vat-ref">Submission reference (optional)</FormLabel>
                  <Input id="vat-ref" value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} />
                </div>
                <Button onClick={markFiled} disabled={filing || overlapsFiled || !periodEnded}>
                  {filing ? "Saving…" : "Mark as filed"}
                </Button>
                {!periodEnded && <span className="text-xs text-muted-foreground">Can be filed once the period has ended.</span>}
              </div>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </>
        )}

        {returns.length > 0 && (
          <section className="space-y-2">
            <h2 className="text-sm font-semibold">Filed returns</h2>
            <Card>
              <CardContent className="p-0">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="px-4 py-2 font-medium">Period</th>
                      <th className="px-4 py-2 font-medium">Filed</th>
                      <th className="px-4 py-2 font-medium text-right">Box 5</th>
                    </tr>
                  </thead>
                  <tbody>
                    {returns.map((r) => (
                      <tr key={r.id} className="border-b border-border last:border-0">
                        <td className="px-4 py-2">
                          <Link href={`/books/vat-return?id=${r.id}`} className="text-primary hover:underline">
                            {period(r.periodStart, r.periodEnd)}
                          </Link>
                        </td>
                        <td className="px-4 py-2">
                          {formatDate(r.filedAt)}
                          {r.filedByName ? ` · ${r.filedByName}` : ""}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums">{formatPence(r.box5)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          </section>
        )}
      </main>
    </>
  );
}
