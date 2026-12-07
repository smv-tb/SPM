import { formatPence } from "@/lib/money";
import { vatCode, vatTotalsByCode } from "@/lib/accounting/vat-codes";

interface Line {
  amount: number;
  vatAmount: number;
  vatCode: string | null;
}

/**
 * Subtotal and one VAT row per rate, for the totals of an invoice, credit
 * note or bill. Renders nothing for a document with no VAT codes, which keeps
 * the documents of a company that is not VAT registered as they were.
 */
export function VatTotalRows({
  lines,
  subtotal,
  labelSpan,
  alwaysSubtotal = false,
}: {
  lines: Line[];
  subtotal: number;
  /** Columns the label spans: the table's columns less the amount. */
  labelSpan: number;
  /** Show the subtotal even with no VAT (the invoice always has). */
  alwaysSubtotal?: boolean;
}) {
  const rows = vatTotalsByCode(lines);
  if (rows.length === 0 && !alwaysSubtotal) return null;
  return (
    <>
      <tr>
        <td className="px-5 py-2 text-muted-foreground" colSpan={labelSpan}>
          Subtotal
        </td>
        <td className="px-5 py-2 text-right tabular-nums">{formatPence(subtotal)}</td>
      </tr>
      {rows
        .filter((row) => row.vat !== 0)
        .map((row) => (
          <tr key={row.code}>
            <td className="px-5 py-2 text-muted-foreground" colSpan={labelSpan}>
              VAT {row.rateBp / 100}% on {formatPence(row.net)}
            </td>
            <td className="px-5 py-2 text-right tabular-nums">{formatPence(row.vat)}</td>
          </tr>
        ))}
    </>
  );
}

/** "VAT S20 · £20.00" under a line's name; nothing when the line has no code. */
export function LineVatNote({ line }: { line: Line }) {
  if (!line.vatCode) return null;
  const known = vatCode(line.vatCode);
  return (
    <span className="block text-xs text-muted-foreground" title={known?.label}>
      VAT {line.vatCode}
      {line.vatAmount !== 0 ? ` · ${formatPence(line.vatAmount)}` : known?.reverseCharge ? " · reverse charge" : ""}
    </span>
  );
}
