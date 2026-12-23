import { describe, it, expect } from "vitest";
import { attachmentColumns } from "../attachment-file";
import { MAX_ATTACHMENT_BYTES } from "../bill-attachment";

const pdf = (length = 20) => {
  const bytes = new Uint8Array(length);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
  return bytes;
};
const attach = (bytes: Uint8Array, existing: { sha256: string; fileName: string }[] = []) =>
  attachmentColumns({ fileName: "../loan.exe", bytes }, "the document", existing);

describe("attachmentColumns", () => {
  it("takes the type from the bytes and cleans the name", () => {
    expect(attach(pdf())).toMatchObject({ fileName: "loan.exe.pdf", contentType: "application/pdf", size: 20 });
  });

  it.each([
    ["an empty file", new Uint8Array(), /empty/],
    ["one over 5 MB", pdf(MAX_ATTACHMENT_BYTES + 1), /5 MB/],
    ["one that is not a PDF or picture", new TextEncoder().encode("<html>"), /Attach the document as a PDF/],
  ])("refuses %s", (_, bytes, message) => {
    expect(() => attach(bytes)).toThrow(message);
  });

  it("refuses the same file twice", () => {
    const { sha256 } = attach(pdf());
    expect(() => attach(pdf(), [{ sha256, fileName: "loan.pdf" }])).toThrow(/already attached as loan.pdf/);
  });
});
