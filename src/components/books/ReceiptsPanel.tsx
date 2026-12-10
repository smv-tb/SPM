"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { clientFetch } from "@/lib/client-fetch";
import { formatDate } from "@/lib/utils";
import { formatFileSize } from "@/lib/accounting/bill-attachment";
import {
  MAX_RECEIPTS_PER_JOURNAL,
  MAX_WAIVER_REASON,
  WAIVER_REASONS,
  canRemoveReceipt,
} from "@/lib/accounting/receipts";
import { FileText, ImageIcon, Paperclip, Trash2 } from "lucide-react";

export interface ReceiptRow {
  id: string;
  fileName: string;
  contentType: string;
  size: number;
  createdAt: string;
  uploadedById: string | null;
  uploadedByName: string | null;
}

export const RECEIPT_ACCEPT = "application/pdf,image/png,image/jpeg";

/**
 * Uploads one receipt to a journal. Returns null on success, or the reason it
 * was refused, so callers can show it next to what they were doing.
 */
export async function uploadReceipt(journalId: string, file: File): Promise<string | null> {
  const form = new FormData();
  form.append("file", file);
  const res = await clientFetch(`/api/books/journals/${journalId}/attachments`, { method: "POST", body: form });
  if (res.ok) return null;
  const payload = await res.json().catch(() => ({}));
  return payload.error ?? `Could not attach the receipt (${res.status})`;
}

interface Props {
  journalId: string;
  status: string;
  receipts: ReceiptRow[];
  waiver: { reason: string; createdAt: string; createdByName: string | null } | null;
  /** Why this journal takes no receipts (a reversal, or a document's journal), or null. */
  refusal: string | null;
  /** For a bill's journal: where its paperwork goes. */
  bill: { id: string; attachments: number } | null;
  /** Whether the journal spends money that needs proof. */
  spends: boolean;
  canEdit: boolean;
  currentUserId: string | null;
}

/** The receipts card on a journal's page: list, upload, remove, and "No receipt needed". */
export function ReceiptsPanel({ journalId, status, receipts, waiver, refusal, bill, spends, canEdit, currentUserId }: Props) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [waiving, setWaiving] = useState(false);
  const [reason, setReason] = useState("");

  const posted = status === "POSTED";
  const missing = posted && spends && !refusal && receipts.length === 0 && !waiver;

  async function upload(file: File) {
    setBusy(true);
    setError("");
    const refused = await uploadReceipt(journalId, file);
    setBusy(false);
    if (fileInput.current) fileInput.current.value = "";
    if (refused) setError(refused);
    else router.refresh();
  }

  async function remove(receipt: ReceiptRow) {
    if (!(await confirmDialog(`Remove ${receipt.fileName}?`))) return;
    setBusy(true);
    setError("");
    const res = await clientFetch(`/api/books/journals/${journalId}/attachments/${receipt.id}`, { method: "DELETE" });
    setBusy(false);
    if (res.ok) router.refresh();
    else setError((await res.json().catch(() => ({}))).error ?? "Could not remove the receipt");
  }

  async function waive(text: string) {
    setBusy(true);
    setError("");
    const res = await clientFetch(`/api/books/journals/${journalId}/receipt-waiver`, {
      method: "PUT",
      body: JSON.stringify({ reason: text }),
    });
    setBusy(false);
    if (!res.ok) {
      setError((await res.json().catch(() => ({}))).error ?? "Could not record that");
      return;
    }
    setWaiving(false);
    setReason("");
    router.refresh();
  }

  async function withdraw() {
    setBusy(true);
    setError("");
    const res = await clientFetch(`/api/books/journals/${journalId}/receipt-waiver`, { method: "DELETE" });
    setBusy(false);
    if (res.ok) router.refresh();
    else setError((await res.json().catch(() => ({}))).error ?? "Could not withdraw it");
  }

  return (
    <Card id="receipts">
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Receipts</CardTitle>
          {missing && (
            <Badge variant="warning" size="sm">
              Missing receipt
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="p-5 pt-0 space-y-3 text-sm">
        {error && <p className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-red-700">{error}</p>}

        {refusal ? (
          <p className="text-muted-foreground">
            {refusal}
            {bill && (
              <>
                {" "}
                <Link href={`/books/bills/${bill.id}`} className="text-primary hover:underline">
                  Open the bill
                </Link>{" "}
                ({bill.attachments === 0 ? "nothing attached yet" : `${bill.attachments} attached`}).
              </>
            )}
          </p>
        ) : (
          <>
            {receipts.length === 0 ? (
              <p className="text-muted-foreground">
                {spends
                  ? "No receipt attached yet."
                  : "Nothing attached. This journal spends nothing that needs a receipt, but you can attach supporting paperwork."}
              </p>
            ) : (
              <ul className="space-y-2">
                {receipts.map((r) => {
                  const Icon = r.contentType === "application/pdf" ? FileText : ImageIcon;
                  const removable =
                    canEdit && canRemoveReceipt({ uploadedById: r.uploadedById, createdAt: new Date(r.createdAt) }, status, currentUserId);
                  return (
                    <li key={r.id} className="flex items-center gap-2">
                      <Icon className="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden />
                      <a
                        href={`/api/books/journals/${journalId}/attachments/${r.id}`}
                        className="min-w-0 truncate text-primary hover:underline"
                        download={r.fileName}
                      >
                        {r.fileName}
                      </a>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatFileSize(r.size)} · {formatDate(r.createdAt)}
                        {r.uploadedByName ? ` · ${r.uploadedByName}` : ""}
                      </span>
                      {removable && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="ml-auto"
                          aria-label={`Remove ${r.fileName}`}
                          disabled={busy}
                          onClick={() => remove(r)}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {waiver && (
              <div className="rounded-lg border border-border p-3 space-y-1">
                <p>
                  <span className="font-medium">No receipt needed:</span> {waiver.reason}
                </p>
                <p className="text-xs text-muted-foreground">
                  Marked {formatDate(waiver.createdAt)}
                  {waiver.createdByName ? ` by ${waiver.createdByName}` : ""}.
                  {canEdit && (
                    <>
                      {" "}
                      <button type="button" className="text-primary hover:underline" disabled={busy} onClick={withdraw}>
                        Withdraw
                      </button>
                    </>
                  )}
                </p>
              </div>
            )}

            {canEdit && receipts.length < MAX_RECEIPTS_PER_JOURNAL && (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInput}
                  type="file"
                  accept={RECEIPT_ACCEPT}
                  className="sr-only"
                  tabIndex={-1}
                  aria-hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void upload(file);
                  }}
                />
                <Button variant="outline" size="sm" disabled={busy} onClick={() => fileInput.current?.click()}>
                  <Paperclip className="w-3.5 h-3.5" aria-hidden /> Attach receipt
                </Button>
                {missing && !waiving && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => setWaiving(true)}>
                    No receipt needed…
                  </Button>
                )}
              </div>
            )}

            {waiving && (
              <div className="rounded-lg border border-border p-3 space-y-2">
                <p className="text-xs text-muted-foreground">Why is there no receipt? Pick one or write your own.</p>
                <div className="flex flex-wrap gap-2">
                  {WAIVER_REASONS.map((text) => (
                    <Button key={text} variant="outline" size="sm" disabled={busy} onClick={() => waive(text)}>
                      {text.split(":")[0]}
                    </Button>
                  ))}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Input
                    aria-label="Reason no receipt is needed"
                    className="flex-1 min-w-[16rem]"
                    maxLength={MAX_WAIVER_REASON}
                    placeholder="Another reason"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                  <Button size="sm" disabled={busy || !reason.trim()} onClick={() => waive(reason)}>
                    Save
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setWaiving(false)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}

            {canEdit && (
              <p className="text-xs text-muted-foreground">
                PDF, PNG or JPEG, up to 5 MB. A receipt can be removed by whoever uploaded it within 24 hours; after
                that it is kept as evidence.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
