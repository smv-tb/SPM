"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FileText, Paperclip, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { Select } from "@/components/ui/select-native";
import { ATTACHMENT_TYPES, formatFileSize } from "@/lib/accounting/bill-attachment";
import {
  DOCUMENT_KINDS,
  DOCUMENT_KIND_LABEL,
  MAX_DOCUMENTS_PER_COMPANY,
  type DocumentKind,
} from "@/lib/accounting/connected-company";
import { isOwnRecentUpload } from "@/lib/accounting/receipts";
import { clientFetch } from "@/lib/client-fetch";
import { formatDate } from "@/lib/utils";

interface DocumentRow {
  id: string;
  kind: DocumentKind;
  fileName: string;
  size: number;
  createdAt: string;
  uploadedById: string | null;
  uploadedByName: string | null;
}

interface Props {
  companyId: string;
  documents: DocumentRow[];
  canEdit: boolean;
  currentUserId: string | null;
}

/** The signed paperwork behind money with a company: list, attach, remove. */
export function DocumentsPanel({ companyId, documents, canEdit, currentUserId }: Props) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<DocumentKind>("LOAN_AGREEMENT");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/api/company/connected-companies/${companyId}/documents`;

  async function send(path: string, init: RequestInit) {
    setBusy(true);
    setError("");
    const res = await clientFetch(path, init);
    setBusy(false);
    if (res.ok) router.refresh();
    else setError((await res.json().catch(() => ({}))).error ?? `Request failed (${res.status})`);
  }

  async function upload(file: File) {
    const form = new FormData();
    form.append("file", file);
    form.append("kind", kind);
    await send(base, { method: "POST", body: form });
    if (fileInput.current) fileInput.current.value = "";
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Paperwork</CardTitle>
      </CardHeader>
      <CardContent className="p-5 pt-0 space-y-3 text-sm">
        {error && (
          <p role="alert" className="text-red-600">
            {error}
          </p>
        )}
        {!documents.some((d) => d.kind === "LOAN_AGREEMENT") && (
          <p className="text-muted-foreground">No loan agreement on file.</p>
        )}
        {documents.length > 0 && (
          <ul className="space-y-2">
            {documents.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <FileText className="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="shrink-0">{DOCUMENT_KIND_LABEL[d.kind]}:</span>
                <a href={`${base}/${d.id}`} download={d.fileName} className="min-w-0 truncate text-primary hover:underline">
                  {d.fileName}
                </a>
                <span className="text-xs text-muted-foreground">
                  {formatFileSize(d.size)} · {formatDate(d.createdAt)}
                  {d.uploadedByName ? ` · ${d.uploadedByName}` : ""}
                </span>
                {canEdit && isOwnRecentUpload({ ...d, createdAt: new Date(d.createdAt) }, currentUserId) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    aria-label={`Remove ${d.fileName}`}
                    disabled={busy}
                    onClick={async () => {
                      if (await confirmDialog({ message: `Remove ${d.fileName}?`, confirmLabel: "Remove" })) {
                        await send(`${base}/${d.id}`, { method: "DELETE" });
                      }
                    }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {canEdit && documents.length < MAX_DOCUMENTS_PER_COMPANY && (
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="Kind of document"
              className="w-48"
              value={kind}
              onChange={(e) => setKind(e.target.value as DocumentKind)}
            >
              {DOCUMENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {DOCUMENT_KIND_LABEL[k]}
                </option>
              ))}
            </Select>
            <input
              ref={fileInput}
              type="file"
              accept={ATTACHMENT_TYPES.join(",")}
              className="sr-only"
              tabIndex={-1}
              aria-hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void upload(file);
              }}
            />
            <Button variant="outline" size="sm" disabled={busy} onClick={() => fileInput.current?.click()}>
              <Paperclip className="w-3.5 h-3.5" aria-hidden /> Attach file
            </Button>
          </div>
        )}
        {canEdit && (
          <p className="text-xs text-muted-foreground">
            PDF, PNG or JPEG, up to 5 MB. Whoever uploaded a file can remove it within 24 hours; after that it is kept as
            evidence.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
