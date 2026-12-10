import { escapeCsvCell } from "@/lib/export-csv";
import { fromPence } from "@/lib/money";
import { VAT_BOXES, VAT_BOX_LABEL, type SourceBox, type VatBoxes } from "./vat-return";
import type { VatReturnView } from "./vat-returns";

const row = (cells: unknown[]) => cells.map(escapeCsvCell).join(",") + "\n";

/** Boxes 1-5 print to the penny, 6-9 as whole pounds, the way HMRC asks for them. */
export function vatBoxDisplay(box: number, boxes: VatBoxes): string {
  const value = boxes[`box${box}` as keyof VatBoxes];
  return box <= 5 ? fromPence(value) : String(value);
}

/**
 * The export the accountant files from: the nine boxes, then every journal
 * behind boxes 1, 4, 6 and 7. One file, two sections, plain numbers (no
 * currency symbols) so a spreadsheet or bridging software reads them as numbers.
 */
export function vatReturnCsv(view: VatReturnView): string {
  const parts = [
    row(["VAT return", `${view.periodStart} to ${view.periodEnd}`]),
    row(["Status", view.filedAt ? `Filed ${view.filedAt.slice(0, 10)}` : "Not filed (preview)"]),
    ...(view.reference ? [row(["Reference", view.reference])] : []),
    "\n",
    row(["Box", "Description", "Value"]),
    ...VAT_BOXES.map((b) => row([b, VAT_BOX_LABEL[b], vatBoxDisplay(b, view.boxes)])),
    "\n",
    row(["Box", "Date", "Journal", "Description", "Reference", "Source", "VAT codes", "Amount", "Worked out"]),
  ];
  for (const box of [1, 4, 6, 7] as SourceBox[]) {
    for (const e of view.entries[box]) {
      parts.push(
        row([
          box,
          e.date,
          e.journalNumber ?? "",
          e.memo,
          e.reference ?? "",
          e.sourceType,
          e.vatCodes.join(" "),
          fromPence(e.amount),
          e.notional ? "reverse charge" : "",
        ])
      );
    }
  }
  return parts.join("");
}

export function vatReturnFilename(view: VatReturnView): string {
  return `VAT-return-${view.periodStart}-to-${view.periodEnd}.csv`;
}
