import { describe, expect, it } from "vitest";
import {
  buildVatReturn,
  defaultVatPeriod,
  netVatDirection,
  vatBoxEntries,
  wholePounds,
  type VatLedgerLine,
} from "../vat-return";

const VAT = "2200";
let seq = 0;

function line(entryId: string, accountCode: string, accountType: string, vatCode: string | null, debit: number, credit: number): VatLedgerLine {
  seq += 1;
  return {
    lineId: `l${seq}`,
    entryId,
    journalNumber: Number(entryId.replace(/\D/g, "")) || null,
    date: "2027-01-15",
    memo: `Journal ${entryId}`,
    reference: null,
    sourceType: "MANUAL",
    sourceId: null,
    accountCode,
    accountName: accountCode,
    accountType,
    vatCode,
    debit,
    credit,
  };
}

/** Invoice: Dr 1100 gross / Cr income net / Cr 2200 VAT, as `invoicePostingLines` posts it. */
function invoice(entry: string, net: number, vat: number, code = "S20"): VatLedgerLine[] {
  return [
    line(entry, "1100", "ASSET", null, net + vat, 0),
    line(entry, "4000", "INCOME", code, 0, net),
    ...(vat ? [line(entry, VAT, "LIABILITY", code, 0, vat)] : []),
  ];
}

/** Bill: Dr expense net / Dr 2200 VAT / Cr 2100 gross. */
function bill(entry: string, net: number, vat: number, code = "S20", account = "5000"): VatLedgerLine[] {
  return [
    line(entry, account, account.startsWith("1") ? "ASSET" : "EXPENSE", code, net, 0),
    ...(vat ? [line(entry, VAT, "LIABILITY", code, vat, 0)] : []),
    line(entry, "2100", "LIABILITY", null, 0, net + vat),
  ];
}

function flip(lines: VatLedgerLine[], entry: string): VatLedgerLine[] {
  return lines.map((l) => ({ ...l, lineId: `${l.lineId}r`, entryId: entry, debit: l.credit, credit: l.debit }));
}

describe("buildVatReturn", () => {
  it("is all zeros with nothing posted", () => {
    const r = buildVatReturn([], VAT);
    expect(r.boxes).toEqual({ box1: 0, box2: 0, box3: 0, box4: 0, box5: 0, box6: 0, box7: 0, box8: 0, box9: 0 });
    expect(r.lineIds).toEqual([]);
  });

  it("puts a standard-rated invoice in boxes 1 and 6 and a bill in 4 and 7", () => {
    const r = buildVatReturn([...invoice("e1", 100_000, 20_000), ...bill("e2", 30_000, 6_000)], VAT);
    expect(r.boxes).toMatchObject({ box1: 20_000, box3: 20_000, box4: 6_000, box5: 14_000, box6: 1_000, box7: 300 });
    expect(netVatDirection(r.boxes.box5)).toBe("pay");
  });

  it("drops the pence from boxes 6 and 7 but keeps them in the drill-down total", () => {
    const r = buildVatReturn([...invoice("e1", 12_399, 2_480), ...bill("e2", 9_999, 2_000)], VAT);
    expect(r.boxes.box6).toBe(123);
    expect(r.boxes.box7).toBe(99);
    expect(r.netPence).toEqual({ box6: 12_399, box7: 9_999 });
    expect(r.boxes.box1).toBe(2_480);
  });

  it("subtracts a credit note on the sales side", () => {
    // Credit note: Dr income / Dr 2200 / Cr 1100.
    const credit = flip(invoice("e2", 10_000, 2_000), "e2");
    const r = buildVatReturn([...invoice("e1", 50_000, 10_000), ...credit], VAT);
    expect(r.boxes).toMatchObject({ box1: 8_000, box4: 0, box6: 400 });
  });

  it("nets a voided invoice out by its reversal", () => {
    const original = invoice("e1", 50_000, 10_000);
    const r = buildVatReturn([...original, ...flip(original, "e2")], VAT);
    expect(r.boxes).toMatchObject({ box1: 0, box4: 0, box6: 0 });
    // Both journals were read, so filing claims both.
    expect(r.lineIds).toHaveLength(4);
  });

  it("reverses a voided bill on the purchases side, not as output VAT", () => {
    const original = bill("e1", 20_000, 4_000);
    const r = buildVatReturn([...original, ...flip(original, "e2")], VAT);
    expect(r.boxes).toMatchObject({ box1: 0, box4: 0, box7: 0 });
  });

  it("counts zero-rated and exempt in boxes 6 and 7 with no VAT, and leaves outside-scope off", () => {
    const r = buildVatReturn(
      [...invoice("e1", 10_000, 0, "Z0"), ...invoice("e2", 5_000, 0, "EX"), ...invoice("e3", 7_000, 0, "OS"), ...bill("e4", 2_000, 0, "EX"), ...bill("e5", 3_000, 0, "OS")],
      VAT
    );
    expect(r.boxes).toMatchObject({ box1: 0, box4: 0, box6: 150, box7: 20 });
  });

  it("works out reverse-charge VAT from the net and puts it in boxes 1 and 4", () => {
    const r = buildVatReturn([...bill("e1", 10_000, 0, "DRC20")], VAT);
    expect(r.boxes).toMatchObject({ box1: 2_000, box4: 2_000, box5: 0, box6: 0, box7: 100 });
    expect(r.contributions.filter((c) => c.notional)).toHaveLength(2);
  });

  it("counts services bought from abroad in box 6 as well as box 7", () => {
    const r = buildVatReturn([...bill("e1", 10_000, 0, "RC20")], VAT);
    expect(r.boxes).toMatchObject({ box1: 2_000, box4: 2_000, box6: 100, box7: 100 });
  });

  it("counts a domestic reverse-charge sale in box 6 only", () => {
    const r = buildVatReturn([...invoice("e1", 10_000, 0, "DRC20S")], VAT);
    expect(r.boxes).toMatchObject({ box1: 0, box4: 0, box6: 100 });
  });

  it("takes postponed import VAT at the code's own rate", () => {
    const r = buildVatReturn([...bill("e1", 10_000, 0, "PVA5")], VAT);
    expect(r.boxes).toMatchObject({ box1: 500, box4: 500, box7: 100 });
  });

  it("puts an asset bought on a bill on the purchases side", () => {
    const r = buildVatReturn([...bill("e1", 100_000, 20_000, "S20", "1500")], VAT);
    expect(r.boxes).toMatchObject({ box4: 20_000, box7: 1_000 });
  });

  it("shows a refund due as a negative box 5", () => {
    const r = buildVatReturn([...invoice("e1", 1_000, 200), ...bill("e2", 10_000, 2_000)], VAT);
    expect(r.boxes.box5).toBe(-1_800);
    expect(netVatDirection(r.boxes.box5)).toBe("reclaim");
  });

  it("ignores lines with no code or an unknown code", () => {
    const r = buildVatReturn(
      [line("e1", "6000", "EXPENSE", null, 50_000, 0), line("e1", "1200", "ASSET", null, 0, 50_000), line("e2", "5000", "EXPENSE", "XX", 100, 0)],
      VAT
    );
    expect(r.boxes.box7).toBe(0);
    expect(r.lineIds).toEqual([]);
  });

  it("reads a lone VAT line on a manual journal by its direction", () => {
    const r = buildVatReturn(
      [line("e1", VAT, "LIABILITY", "S20", 0, 300), line("e2", VAT, "LIABILITY", "S20", 120, 0)],
      VAT
    );
    expect(r.boxes).toMatchObject({ box1: 300, box4: 120 });
  });

  it("follows the net lines when an invoice and a bill share a code", () => {
    // A bill's VAT is a debit on 2200; it must be input VAT even though a
    // same-code invoice exists in another journal.
    const r = buildVatReturn([...invoice("e1", 10_000, 2_000), ...bill("e2", 10_000, 2_000)], VAT);
    expect(r.boxes).toMatchObject({ box1: 2_000, box4: 2_000 });
  });
});

describe("wholePounds", () => {
  it("drops pence toward zero either way", () => {
    expect(wholePounds(12_399)).toBe(123);
    expect(wholePounds(-12_399)).toBe(-123);
    expect(wholePounds(99)).toBe(0);
  });
});

describe("vatBoxEntries", () => {
  it("adds a journal's lines in one box together, oldest first", () => {
    const lines = [
      ...bill("e2", 1_000, 200),
      line("e1", "4000", "INCOME", "S20", 0, 500),
      line("e1", "4010", "INCOME", "Z0", 0, 300),
    ];
    lines[lines.length - 1].date = lines[lines.length - 2].date = "2027-01-02";
    const r = buildVatReturn(lines, VAT);
    const box6 = vatBoxEntries(r.contributions, 6);
    expect(box6).toHaveLength(1);
    expect(box6[0]).toMatchObject({ entryId: "e1", amount: 800, vatCodes: ["S20", "Z0"] });
    expect(vatBoxEntries(r.contributions, 7)[0]).toMatchObject({ entryId: "e2", amount: 1_000 });
  });

  it("marks reverse-charge VAT as worked out", () => {
    const r = buildVatReturn(bill("e1", 10_000, 0, "DRC20"), VAT);
    expect(vatBoxEntries(r.contributions, 1)[0]).toMatchObject({ amount: 2_000, notional: true });
  });
});

describe("defaultVatPeriod", () => {
  it("opens on the last whole calendar quarter before anything is filed", () => {
    expect(defaultVatPeriod("2027-02-10", null)).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(defaultVatPeriod("2027-04-01", null)).toEqual({ from: "2027-01-01", to: "2027-03-31" });
  });

  it("follows on from the last filed return for three months", () => {
    expect(defaultVatPeriod("2027-06-01", "2027-01-31")).toEqual({ from: "2027-02-01", to: "2027-04-30" });
    expect(defaultVatPeriod("2027-06-01", "2026-11-30")).toEqual({ from: "2026-12-01", to: "2027-02-28" });
  });
});
