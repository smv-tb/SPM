"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, CircleCheck, Download, XCircle } from "lucide-react";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence } from "@/lib/money";
import { cn, formatDate } from "@/lib/utils";
import type { ChecklistEntry } from "@/lib/accounting/year-end";
import type { YearEndView, YearSummary } from "@/lib/accounting/year-end-query";

interface Props {
  years: YearSummary[];
  selected: string;
  result: { view: YearEndView } | { error: string };
  canAcknowledge: boolean;
  canPost: boolean;
}

const yearLabel = (y: { start: string; end: string }) => `${formatDate(y.start)} – ${formatDate(y.end)}`;

function StatusIcon({ entry }: { entry: ChecklistEntry }) {
  if (entry.status === "PASS") return <CheckCircle2 className="w-4 h-4 text-emerald-600" aria-label="Passed" />;
  if (entry.status === "FAIL") return <XCircle className="w-4 h-4 text-destructive" aria-label="Failed" />;
  if (entry.acknowledged) return <CircleCheck className="w-4 h-4 text-amber-600" aria-label="Warning, acknowledged" />;
  return <AlertTriangle className="w-4 h-4 text-amber-600" aria-label="Warning" />;
}

function Acknowledge({ yearEnd, entry }: { yearEnd: string; entry: ChecklistEntry }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(entry.acknowledgement?.note ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const res = await clientFetch(`/api/books/year-end/${yearEnd}/acknowledgements`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkKey: entry.key, note }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setError(body?.error ?? "The warning could not be acknowledged.");
        return;
      }
      setOpen(false);
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        {entry.acknowledgement ? "Acknowledge again" : "Acknowledge"}
      </Button>
    );
  }
  return (
    <div className="space-y-2">
      <label className="text-xs font-medium text-muted-foreground block" htmlFor={`note-${entry.key}`}>
        Why is this acceptable? (kept with the year and in the audit log)
      </label>
      <Textarea id={`note-${entry.key}`} value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000} />
      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button size="sm" onClick={save} disabled={saving || !note.trim()}>
          {saving ? "Saving…" : "Acknowledge"}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={saving}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function YearEndClient({ years, selected, result, canAcknowledge, canPost }: Props) {
  const router = useRouter();
  const view = "view" in result ? result.view : null;
  const list = view?.checklist;

  return (
    <>
      <Topbar
        title="Year end"
        subtitle={view ? `${yearLabel(view)}${view.status === "CLOSED" ? " · closed" : ""}` : undefined}
        breadcrumbs={[
          { label: "Accounting", href: "/books" },
          { label: "Year end", href: "/books/year-end" },
        ]}
        actions={
          canPost && view?.status === "OPEN" ? (
            <Button size="sm" variant="outline" asChild>
              <Link href={`/books/journals?adjust=${view.end}`}>Add accrual or prepayment</Link>
            </Button>
          ) : null
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <Card>
          <CardContent className="p-4 flex flex-wrap items-end gap-3">
            <div>
              <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="year">
                Financial year
              </label>
              <select
                id="year"
                className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                value={selected}
                onChange={(e) => router.push(`/books/year-end?year=${e.target.value}`)}
              >
                {years.map((y) => (
                  <option key={y.end} value={y.end}>
                    {yearLabel(y)}
                    {y.status === "CLOSED" ? " (closed)" : y.ended ? "" : " (current)"}
                  </option>
                ))}
                {!years.some((y) => y.end === selected) && <option value={selected}>{selected}</option>}
              </select>
            </div>
            {list && (
              <p className="text-sm text-muted-foreground pb-2">
                {list.canClose
                  ? "Ready to close: no failures, and every warning acknowledged."
                  : [
                      list.failures ? `${list.failures} to put right` : null,
                      list.openWarnings ? `${list.openWarnings} warning${list.openWarnings === 1 ? "" : "s"} to acknowledge` : null,
                    ]
                      .filter(Boolean)
                      .join(", ") + " before the year can be closed."}
              </p>
            )}
          </CardContent>
        </Card>

        {"error" in result && (
          <Card>
            <CardContent className="p-4 text-sm text-destructive">{result.error}</CardContent>
          </Card>
        )}

        {view && list && (
          <Card>
            <CardContent className="px-0 pb-0">
              <ul className="divide-y divide-border">
                {list.entries.map((entry) => (
                  <li key={entry.key} className={cn("px-5 py-4 flex gap-3", entry.status === "FAIL" && "bg-destructive/5")}>
                    <div className="pt-0.5">
                      <StatusIcon entry={entry} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium">
                        {entry.link ? (
                          <Link href={entry.link} className="hover:underline">
                            {entry.label}
                          </Link>
                        ) : (
                          entry.label
                        )}
                      </p>
                      <p className="text-sm text-muted-foreground mt-0.5">{entry.detail}</p>
                      {entry.items && entry.items.length > 0 && (
                        <ul className="mt-2 space-y-1 text-sm">
                          {entry.items.map((item, i) => (
                            <li key={i} className="flex justify-between gap-4 max-w-xl">
                              {item.link ? (
                                <Link href={item.link} className="text-primary hover:underline">
                                  {item.label}
                                </Link>
                              ) : (
                                <span>{item.label}</span>
                              )}
                              {item.amount !== undefined && <span className="tabular-nums">{formatPence(item.amount)}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                      {entry.downloads && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {entry.downloads.map((d) => (
                            <Button key={d.href} variant="outline" size="sm" asChild>
                              <a href={d.href} target="_blank" rel="noreferrer">
                                <Download className="w-3.5 h-3.5" aria-hidden /> {d.label}
                              </a>
                            </Button>
                          ))}
                        </div>
                      )}
                      {entry.acknowledgement && entry.status === "WARN" && (
                        <p className={cn("mt-2 text-xs", entry.acknowledged ? "text-muted-foreground" : "text-amber-700")}>
                          {entry.acknowledged ? "Acknowledged" : "Acknowledged when it said something else; look again"} by{" "}
                          {entry.acknowledgement.byName ?? "someone"} on {formatDate(entry.acknowledgement.at)}: “
                          {entry.acknowledgement.note}”
                        </p>
                      )}
                      {entry.status === "WARN" && canAcknowledge && view.status === "OPEN" && !entry.acknowledged && (
                        <div className="mt-3 max-w-xl">
                          <Acknowledge yearEnd={view.end} entry={entry} />
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
        <p className="text-xs text-muted-foreground">
          Depreciation, grant release, closing the year and the accountant pack follow. Until then this checklist shows what would stop a close.
        </p>
      </main>
    </>
  );
}
