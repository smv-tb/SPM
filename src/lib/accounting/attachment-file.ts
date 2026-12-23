import { createHash } from "node:crypto";
import { MAX_ATTACHMENT_BYTES, cleanAttachmentName, sniffAttachmentType } from "./bill-attachment";
import { AccountingError } from "./errors";

/**
 * An uploaded file checked and shaped for storing: the type comes from its own
 * bytes, and anything that is not a PDF, PNG or JPEG is refused. `what` names
 * it in the refusal ("the receipt"). `existing` is what is already attached to
 * the same record: the same file twice is refused.
 */
export function attachmentColumns(
  file: { fileName: string; bytes: Uint8Array },
  what: string,
  existing: readonly { sha256: string; fileName: string }[]
) {
  if (file.bytes.length === 0) throw new AccountingError("BAD_FILE", "The file is empty", 422);
  if (file.bytes.length > MAX_ATTACHMENT_BYTES) throw new AccountingError("BAD_FILE", "The file is larger than 5 MB", 422);
  const contentType = sniffAttachmentType(file.bytes);
  if (!contentType) throw new AccountingError("BAD_FILE", `Attach ${what} as a PDF, or a PNG or JPEG photo`, 422);

  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const same = existing.find((a) => a.sha256 === sha256);
  if (same) throw new AccountingError("ALREADY_ATTACHED", `That file is already attached as ${same.fileName}`, 409);

  return {
    fileName: cleanAttachmentName(file.fileName, contentType),
    contentType,
    size: file.bytes.length,
    sha256,
    data: Buffer.from(file.bytes),
  };
}
