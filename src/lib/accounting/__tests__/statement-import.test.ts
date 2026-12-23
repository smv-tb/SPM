import { describe, it, expect } from "vitest";
import {
  CARD_PROFILE,
  DATE_FORMATS,
  LLOYDS_PROFILE,
  StatementFileError,
  buildLines,
  checkBalances,
  chronological,
  decodeStatement,
  detectDelimiter,
  columnNames,
  dateFormatsThatFit,
  headingRow,
  suggestColumns,
  lineRowCount,
  fingerprintKeys,
  parseCsv,
  parseStatementAmount,
  UNKNOWN_PROFILE,
  parseStatementDate,
  profileFrom,
  requiredFields,
  resolveColumns,
  type ImportProfile,
} from "@/lib/accounting/statement-import";

const ACCOUNT = { sortCode: "309950", accountNumber: "12345678" };

/** A Lloyds export as it arrives: newest first, Excel's apostrophe on the sort code. */
const LLOYDS = [
  "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
  "03/10/2026,DEB,'30-99-50,12345678,AMAZON MKTPLACE,12.99,,2487.01",
  "02/10/2026,FPI,'30-99-50,12345678,\"ACME FRANK, INV001\",,1250.00,2500.00",
  "01/10/2026,DD,'30-99-50,12345678,HMRC NDDS,250.00,,1250.00",
].join("\r\n");

function parseLloyds(text = LLOYDS) {
  const [header, ...rows] = parseCsv(text, detectDelimiter(text));
  const { index, problems } = resolveColumns(header, LLOYDS_PROFILE);
  return { problems, lines: buildLines(rows, index, LLOYDS_PROFILE, ACCOUNT) };
}

describe("decodeStatement", () => {
  it("reads UTF-8 and drops the byte-order mark", () => {
    const bytes = new TextEncoder().encode("﻿Date,Amount\n");
    expect(decodeStatement(bytes)).toEqual({ text: "Date,Amount\n", encoding: "utf-8" });
  });

  it("falls back to Windows-1252, where £ is one byte", () => {
    const bytes = new Uint8Array([0xa3, 0x35]); // "£5" as Excel writes it
    expect(decodeStatement(bytes)).toEqual({ text: "£5", encoding: "windows-1252" });
  });

  it("refuses empty, oversized and binary files", () => {
    expect(() => decodeStatement(new Uint8Array())).toThrow(StatementFileError);
    expect(() => decodeStatement(new Uint8Array(5 * 1024 * 1024 + 1))).toThrow(/5 MB/);
    expect(() => decodeStatement(new Uint8Array([0x50, 0x4b, 0x00, 0x03]))).toThrow(/not a text/);
  });
});

describe("parseCsv", () => {
  it("keeps commas, newlines and doubled quotes inside quoted fields", () => {
    expect(parseCsv('a,"b, c","say ""hi""\nthere"\r\nd,e,f', ",")).toEqual([
      ["a", "b, c", 'say "hi"\nthere'],
      ["d", "e", "f"],
    ]);
  });

  it("drops blank lines, including a trailing newline", () => {
    expect(parseCsv("a,b\n\n,\nc,d\n", ",")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("refuses a file that ends inside a quote", () => {
    expect(() => parseCsv('a,"unterminated', ",")).toThrow(/quoted/);
  });

  it("detects tab and semicolon files from the header", () => {
    expect(detectDelimiter("Transaction Date\tTransaction Type\tBalance\n")).toBe("\t");
    expect(detectDelimiter("Datum;Betrag;Saldo")).toBe(";");
    expect(detectDelimiter(LLOYDS)).toBe(",");
  });
});

describe("parseStatementDate", () => {
  it("reads DD/MM/YYYY as the UK writes it", () => {
    expect(parseStatementDate("03/10/2026", "DD/MM/YYYY")).toBe("2026-10-03");
    expect(parseStatementDate("'3/1/2026", "DD/MM/YYYY")).toBe("2026-01-03");
  });

  it("reads the other formats only when chosen", () => {
    expect(parseStatementDate("03/10/2026", "MM/DD/YYYY")).toBe("2026-03-10");
    expect(parseStatementDate("2026-10-03", "YYYY-MM-DD")).toBe("2026-10-03");
    expect(parseStatementDate("2026-10-03", "DD/MM/YYYY")).toBeNull();
  });

  it("refuses days that do not exist", () => {
    expect(parseStatementDate("31/02/2026", "DD/MM/YYYY")).toBeNull();
    expect(parseStatementDate("13/13/2026", "DD/MM/YYYY")).toBeNull();
  });
});

describe("parseStatementAmount", () => {
  it("reads UK amounts with or without £ and thousands commas", () => {
    expect(parseStatementAmount("1250.00", "UK")).toBe(125000);
    expect(parseStatementAmount("£1,250.5", "UK")).toBe(125050);
    expect(parseStatementAmount("-£12.99", "UK")).toBe(-1299);
    expect(parseStatementAmount("12", "UK")).toBe(1200);
  });

  it("reads amounts under £1 written without the leading zero, as Lloyds exports them", () => {
    expect(parseStatementAmount(".47", "UK")).toBe(47);
    expect(parseStatementAmount("-.73", "UK")).toBe(-73);
    expect(parseStatementAmount("£.5", "UK")).toBe(50);
    expect(parseStatementAmount(",47", "EU")).toBe(47);
    expect(parseStatementAmount(".", "UK")).toBeUndefined();
    expect(parseStatementAmount(".473", "UK")).toBeUndefined();
  });

  it("reads EU amounts only in EU format", () => {
    expect(parseStatementAmount("1.250,50", "EU")).toBe(125050);
    expect(parseStatementAmount("12,99", "EU")).toBe(1299);
    // The same text means something else in UK format, so it is refused there.
    expect(parseStatementAmount("1.250,50", "UK")).toBeUndefined();
  });

  it("treats blank as no amount and nonsense as invalid", () => {
    expect(parseStatementAmount("  ", "UK")).toBeNull();
    expect(parseStatementAmount("12.999", "UK")).toBeUndefined();
    expect(parseStatementAmount("1,25", "UK")).toBeUndefined();
    expect(parseStatementAmount("abc", "UK")).toBeUndefined();
  });
});

describe("a Lloyds statement", () => {
  it("reads a line with pence-only amounts", () => {
    const pence = LLOYDS.replace("12.99,,2487.01", ".47,,2499.53").replace("1250.00,2500.00", "1250.00,2500.00");
    const [first] = parseLloyds(pence).lines;
    expect(first.errors).toEqual([]);
    expect([first.amount, first.balance]).toEqual([-47, 249953]);
  });

  it("maps every column", () => {
    expect(parseLloyds().problems).toEqual([]);
  });

  it("signs money in positive and money out negative, keeping descriptions intact", () => {
    const { lines } = parseLloyds();
    expect(lines.map((l) => [l.date, l.amount, l.balance, l.errors.length])).toEqual([
      ["2026-10-03", -1299, 248701, 0],
      ["2026-10-02", 125000, 250000, 0],
      ["2026-10-01", -25000, 125000, 0],
    ]);
    expect(lines[1].description).toBe("ACME FRANK, INV001");
    expect(lines[0].type).toBe("DEB");
  });

  it("is put oldest first, and its balances follow", () => {
    const ordered = chronological(parseLloyds().lines);
    expect(ordered.map((l) => l.date)).toEqual(["2026-10-01", "2026-10-02", "2026-10-03"]);
    expect(checkBalances(ordered)).toEqual({ breaks: [], opening: 150000, closing: 248701 });
  });

  it("spots a missing line from the running balance", () => {
    const missing = LLOYDS.split("\r\n").filter((l) => !l.includes("ACME")).join("\n");
    const { breaks } = checkBalances(chronological(parseLloyds(missing).lines));
    expect(breaks).toEqual([{ row: 2, expected: 123701, stated: 248701 }]);
  });

  it("flags a line from another account rather than skipping it", () => {
    const other = LLOYDS.replace("'30-99-50,12345678,AMAZON", "'11-22-33,87654321,AMAZON");
    const [first] = parseLloyds(other).lines;
    expect(first.errors).toEqual(["Sort code 112233 is not this account's", "The account number is not this account's"]);
  });

  it("reports bad values on the line they are on", () => {
    const bad = LLOYDS.replace("01/10/2026", "2026-10-01").replace("12.99,,", "12.99,5.00,");
    const lines = parseLloyds(bad).lines;
    expect(lines[0].errors).toEqual(["Has both money in and money out"]);
    expect(lines[2].errors).toEqual(['"2026-10-01" is not a DD/MM/YYYY date']);
  });

  it("names the columns it cannot find", () => {
    const [header] = parseCsv("Date,Details,Amount", ",");
    expect(resolveColumns(header, LLOYDS_PROFILE).problems.map((p) => p.field)).toEqual([
      "date",
      "description",
      "debit",
      "credit",
    ]);
  });
});

describe("chronological", () => {
  const line = (date: string, amount: number, balance: number | null) => ({ date, amount, balance });

  it("keeps an oldest-first file as it is", () => {
    const lines = [line("2026-10-01", 100, 100), line("2026-10-02", 100, 200)];
    expect(chronological(lines)).toEqual(lines);
  });

  it("uses the running balance when every line is on one day", () => {
    const newestFirst = [line("2026-10-01", 50, 250), line("2026-10-01", 100, 200)];
    expect(chronological(newestFirst).map((l) => l.balance)).toEqual([200, 250]);
  });
});

describe("fingerprintKeys", () => {
  it("tells identical same-day lines apart by occurrence when there is no balance", () => {
    const coffee = { date: "2026-10-01", amount: -350, description: "Costa  coffee", balance: null };
    const [a, b] = fingerprintKeys("acct", [coffee, { ...coffee, description: "COSTA COFFEE" }]);
    expect(a).not.toBe(b);
    expect(a.endsWith("occ:1")).toBe(true);
  });

  it("gives the same line the same key in an overlapping export", () => {
    const line = { date: "2026-10-01", amount: -350, description: "COSTA", balance: 1000 };
    expect(fingerprintKeys("acct", [line])).toEqual(fingerprintKeys("acct", [{ ...line, description: " costa " }]));
  });
});

describe("a credit card statement", () => {
  // One signed amount column, purchases positive, the balance what is owed.
  const CARD = [
    "Date,Description,Amount,Balance",
    "03/10/2026,GITHUB INC,40.00,40.00",
    "05/10/2026,\"PAPER MILL, INV-77\",120.00,160.00",
    "12/10/2026,TRAINLINE REFUND,-15.50,144.50",
    "20/10/2026,PAYMENT RECEIVED - THANK YOU,-144.50,0.00",
  ].join("\n");
  const NO_DETAILS = { sortCode: null, accountNumber: null };
  const spendPositive: ImportProfile = {
    ...CARD_PROFILE,
    columns: { ...CARD_PROFILE.columns, balance: "Balance" },
    amountSign: "OUT_POSITIVE",
    balanceOwed: true,
  };

  function parseCard(profile: ImportProfile, text = CARD) {
    const [header, ...rows] = parseCsv(text, detectDelimiter(text));
    const { index, problems } = resolveColumns(header, profile);
    return { problems, lines: buildLines(rows, index, profile, NO_DETAILS) };
  }

  /** The company card's own export: no balance, newest first, two identical purchases on one day. */
  const ACTIVITY = [
    "Date,Description,Amount",
    "24/10/2026,CARDMEMBERSHIP FEE,195.00",
    "19/10/2026,PAYPAL *STATIONER       01610000000,25.73",
    "14/10/2026,PAYMENT RECEIVED - THANK YOU,-269.40",
    "06/10/2026,PAYPAL *CODEHOST INC    4150000000,44.91",
    "06/10/2026,PAYPAL *CODEHOST INC    4150000000,44.91",
    "25/09/2026,PAYPAL *COURIER UK      03450000000,86.52",
  ].join("\r\n");

  it("reads the company card's export with no set-up", () => {
    const { problems, lines } = parseCard(CARD_PROFILE, ACTIVITY);
    expect(problems).toEqual([]);
    expect(lines.every((l) => l.errors.length === 0 && l.balance === null)).toBe(true);
    const ordered = chronological(lines);
    expect(ordered.map((l) => l.date)).toEqual([
      "2026-09-25", "2026-10-06", "2026-10-06", "2026-10-14", "2026-10-19", "2026-10-24",
    ]);
    // Purchases and the fee are money out; the repayment is money in.
    expect(ordered.map((l) => l.amount)).toEqual([-8652, -4491, -4491, 26940, -2573, -19500]);
    // With no balance to tell them apart, the two identical purchases are the first and second of their kind.
    const keys = fingerprintKeys("card", ordered);
    expect(new Set(keys).size).toBe(6);
    expect(keys[1].endsWith("|occ:1") && keys[2].endsWith("|occ:2")).toBe(true);
  });

  it("will not guess which way round the sign is when nobody has said", () => {
    const { problems } = parseCard({ ...CARD_PROFILE, amountSign: null });
    expect(problems).toHaveLength(1);
    expect(problems[0].field).toBe("amount");
    expect(problems[0].message).toMatch(/positive amount/);
  });

  it("reads purchases as money out and repayments as money in", () => {
    const { problems, lines } = parseCard(spendPositive);
    expect(problems).toEqual([]);
    expect(lines.map((l) => l.amount)).toEqual([-4000, -12000, 1550, 14450]);
    expect(lines.every((l) => l.errors.length === 0)).toBe(true);
  });

  it("holds what is owed as a negative balance, so each one follows from the last", () => {
    const { lines } = parseCard(spendPositive);
    expect(lines.map((l) => l.balance)).toEqual([-4000, -16000, -14450, 0]);
    expect(checkBalances(lines)).toEqual({ breaks: [], opening: 0, closing: 0 });
  });

  it("reads the same file the other way round when money in is positive", () => {
    const { lines } = parseCard({ ...spendPositive, amountSign: "IN_POSITIVE", balanceOwed: false });
    expect(lines.map((l) => l.amount)).toEqual([4000, 12000, -1550, -14450]);
    expect(lines[0].balance).toBe(4000);
  });

  it("refuses a blank, zero or malformed amount", () => {
    const text = ["Date,Description,Amount", "03/10/2026,A,", "03/10/2026,B,0.00", "03/10/2026,C,12.999"].join("\n");
    const { lines } = parseCard({ ...CARD_PROFILE, amountSign: "OUT_POSITIVE" }, text);
    expect(lines.map((l) => l.errors)).toEqual([["Has no amount"], ["Has no amount"], ['"12.999" is not an amount']]);
    expect(lines.every((l) => l.amount === null)).toBe(true);
  });

  it("refuses one amount column and in/out columns together", () => {
    const header = ["Date", "Description", "Amount", "Debit Amount", "Credit Amount"];
    const both: ImportProfile = {
      ...CARD_PROFILE,
      columns: { ...CARD_PROFILE.columns, debit: "Debit Amount", credit: "Credit Amount" },
      amountSign: "OUT_POSITIVE",
    };
    expect(resolveColumns(header, both).problems.map((p) => p.message)).toEqual([
      "Choose either one amount column or separate money out and money in columns, not both",
    ]);
  });

  it("needs the amount column instead of money in and money out", () => {
    expect(requiredFields(CARD_PROFILE)).toEqual(["date", "description", "amount"]);
    expect(requiredFields(LLOYDS_PROFILE)).toEqual(["date", "description", "debit", "credit"]);
    expect(resolveColumns(["Date", "Description", "Value"], spendPositive).problems.map((p) => p.message)).toEqual([
      'No "Amount" column for amount (one column)',
    ]);
  });

  it("has no account details to check a line against", () => {
    // A bank profile on a card: the sort code column is simply not compared.
    const [header, ...rows] = parseCsv(LLOYDS, ",");
    const { index } = resolveColumns(header, LLOYDS_PROFILE);
    expect(buildLines(rows, index, LLOYDS_PROFILE, NO_DETAILS).every((l) => l.errors.length === 0)).toBe(true);
  });

  it("starts a card from the card layout, and keeps what was saved for it", () => {
    expect(profileFrom(null, CARD_PROFILE)).toEqual(CARD_PROFILE);
    const saved = profileFrom({ columns: { amount: "Value" }, amountSign: "OUT_POSITIVE", balanceOwed: true }, CARD_PROFILE);
    expect(saved.columns.amount).toBe("Value");
    expect(saved.columns.debit).toBeNull();
    expect(saved.amountSign).toBe("OUT_POSITIVE");
    expect(saved.balanceOwed).toBe(true);
    expect(profileFrom({ amountSign: "sideways" }, CARD_PROFILE).amountSign).toBe("OUT_POSITIVE");
    expect(profileFrom({ amountSign: null }, CARD_PROFILE).amountSign).toBeNull();
    // A bank account mapped to one amount column has no default to fall back on.
    expect(profileFrom({ columns: { amount: "Value" } }).amountSign).toBeNull();
  });
});

describe("profileFrom", () => {
  it("falls back to Lloyds for anything missing or not understood", () => {
    expect(profileFrom(null)).toEqual(LLOYDS_PROFILE);
    const custom = profileFrom({ dateFormat: "nonsense", numberFormat: "EU", columns: { balance: null } });
    expect(custom.dateFormat).toBe("DD/MM/YYYY");
    expect(custom.numberFormat).toBe("EU");
    expect(custom.columns.balance).toBeNull();
    expect(custom.columns.date).toBe("Transaction Date");
  });
});

describe("a statement in another currency", () => {
  it("accepts its own mark and refuses any other", () => {
    expect(parseStatementAmount("₦1,250.50", "UK", "NGN")).toBe(125050);
    expect(parseStatementAmount("-NGN 1,250.50", "UK", "NGN")).toBe(-125050);
    expect(parseStatementAmount("£1,250.50", "UK", "NGN")).toBeUndefined();
    expect(parseStatementAmount("₦1,250.50", "UK")).toBeUndefined();
  });

  it("starts from no layout, so every column is asked for", () => {
    const profile = profileFrom(null, UNKNOWN_PROFILE);
    const { problems } = resolveColumns(["Transaction Date", "Balance"], profile);
    expect(problems.map((p) => p.field)).toEqual(["date", "description", "debit", "credit"]);
  });
});

describe("a file with a title block and totals", () => {
  const FILE = [
    "STATEMENT OF ACCOUNT,,,,,",
    "",
    "CUST. NAME,EXAMPLE LTD,,START DATE,01-01-2026,",
    "ACC. NO.,0123456789,,OPENING BAL.,0,",
    "ACC. TYPE,CURRENT,,CLOSING BAL.,900,",
    "CURRENCY,NGN,,,,",
    "",
    "TXN DATE,VAL DATE,REMARKS,DEBIT,CREDIT,BALANCE",
    "16-02-2026,16-02-2026,TRANSFER IN,,1000,1000",
    "18-02-2026,18-02-2026,FEE,100,,900",
    "",
    "TOTAL DEBIT,100,,,,",
    '"Small print, with a comma",,,,,',
    "PRINTED BY:,SOMEONE,,,,23-12-2026 14:06",
  ].join("\n");
  const rows = parseCsv(FILE, detectDelimiter(FILE));
  const at = headingRow(rows);
  const index = { date: 0, description: 2, debit: 3, credit: 4, balance: 5 };

  it("finds the headings below the title block", () => {
    expect(rows[at][0]).toBe("TXN DATE");
  });

  it("keeps the first row whenever it can be headings", () => {
    const lloyds = parseCsv(LLOYDS, ",");
    expect(headingRow(lloyds)).toBe(0);
    expect(headingRow([["Date", "Details", "Amount"], ["bad", "x", "1"], ["a", "b", "c"], ["01/02/2026", "x", "1"]])).toBe(0);
    expect(headingRow([["title"], ["01/02/2026", "x", "1"]])).toBe(0);
  });

  it("leaves out the totals and small print", () => {
    expect(lineRowCount(rows.slice(at + 1), index, "DD-MM-YYYY")).toBe(2);
  });

  it("keeps a trailing row that has an amount, and every row when no date reads", () => {
    const data = rows.slice(at + 1);
    const odd = [...data.slice(0, 2), ["??", "", "LOST LINE", "5", "", "895"], ...data.slice(2)];
    expect(lineRowCount(odd, index, "DD-MM-YYYY")).toBe(3);
    expect(lineRowCount(data, index, "DD/MM/YYYY")).toBe(data.length);
  });

  it("reads dates with dashes only when that format is chosen", () => {
    expect(parseStatementDate("16-02-2026", "DD-MM-YYYY")).toBe("2026-02-16");
    expect(parseStatementDate("16-02-2026", "DD/MM/YYYY")).toBeNull();
    expect(parseStatementDate("16/02/2026", "DD-MM-YYYY")).toBeNull();
    expect(parseStatementDate("31-02-2026", "DD-MM-YYYY")).toBeNull();
  });

  it("finds the separator when the title row has none", () => {
    expect(detectDelimiter("STATEMENT\nDate;Text;Amount")).toBe(";");
  });
});

describe("adapting to other files", () => {
  /** Reads a file the way the service does, with these settings. */
  function read(text: string, over: Partial<ImportProfile>, currency?: string) {
    const profile = profileFrom({ ...UNKNOWN_PROFILE, ...over }, UNKNOWN_PROFILE);
    const rows = parseCsv(text, profile.delimiter ?? detectDelimiter(text));
    const at = headingRow(rows, profile);
    const header = columnNames(at < 0 ? rows[0].map(() => "") : rows[at]);
    const { index, problems } = resolveColumns(header, profile);
    const lines = buildLines(rows.slice(at + 1), index, profile, { sortCode: null, accountNumber: null, currency }, at + 2);
    return { problems, lines, amounts: lines.map((l) => l.amount), errors: lines.flatMap((l) => l.errors) };
  }

  it("reads the date styles banks use, and only the chosen one", () => {
    const day = (v: string, f: (typeof DATE_FORMATS)[number]) => parseStatementDate(v, f);
    expect(day("31.12.2026", "DD.MM.YYYY")).toBe("2026-12-31");
    expect(day("31/12/26", "DD/MM/YY")).toBe("2026-12-31");
    expect(day("1-Dec-2026", "DD MMM YYYY")).toBe("2026-12-01");
    expect(day("01 December 26", "DD MMM YYYY")).toBe("2026-12-01");
    expect(day("20261231", "YYYYMMDD")).toBe("2026-12-31");
    expect(day("2026/12/31", "YYYY/MM/DD")).toBe("2026-12-31");
    expect(day("12/31/26", "MM/DD/YY")).toBe("2026-12-31");
    expect(day("Dec 31, 2026", "MMM DD YYYY")).toBe("2026-12-31");
    expect(day("1 Foo 2026", "DD MMM YYYY")).toBeNull();
    expect(day("31/12/26", "DD/MM/YYYY")).toBeNull();
  });

  it("takes the day from a date with a time", () => {
    expect(parseStatementDate("2026-12-31T23:59:59Z", "YYYY-MM-DD")).toBe("2026-12-31");
    expect(parseStatementDate("31/12/2026 2:06 PM", "DD/MM/YYYY")).toBe("2026-12-31");
    expect(parseStatementDate("31/12/2026 nonsense", "DD/MM/YYYY")).toBeNull();
  });

  it("says which date formats fit, so day-first and month-first can be told apart or asked about", () => {
    expect(dateFormatsThatFit(["01/02/2026", "13/02/2026"])).toEqual(["DD/MM/YYYY"]);
    expect(dateFormatsThatFit(["01/02/2026"])).toEqual(["DD/MM/YYYY", "MM/DD/YYYY"]);
    expect(dateFormatsThatFit([""])).toEqual([]);
  });

  it("reads negatives in brackets or with the minus last", () => {
    expect(parseStatementAmount("(1,250.50)", "UK")).toBe(-125050);
    expect(parseStatementAmount("1,250.50-", "UK")).toBe(-125050);
    expect(parseStatementAmount("(£12.00)", "UK")).toBe(-1200);
    expect(parseStatementAmount("\u221212.00", "UK")).toBe(-1200);
    expect(parseStatementAmount("1250.5000", "UK")).toBe(125050);
    expect(parseStatementAmount("(-5.00)", "UK")).toBeUndefined();
  });

  const one = { date: "Date", description: "Text", amount: "Amount" };

  it("follows DR and CR beside an amount, whatever a plain number means", () => {
    const file = "Date,Text,Amount,Balance\n01/12/2026,a,5.00 DR,10.00 DR\n02/12/2026,b,7.00CR,3.00 DR\n03/12/2026,c,1.00,4.00 DR";
    const got = read(file, { columns: { ...one, balance: "Balance" }, amountSign: "OUT_POSITIVE" });
    expect(got.amounts).toEqual([-500, 700, -100]);
    expect(got.lines.map((l) => l.balance)).toEqual([-1000, -300, -400]);
    expect(read("Date,Text,Amount\n01/12/2026,a,-5.00 DR", { columns: one, amountSign: "IN_POSITIVE" }).errors).toHaveLength(1);
  });

  it("takes the direction from another column, and refuses a word it does not know", () => {
    const file = "Date,Text,Amount,Kind\n01/12/2026,a,5.00,Debit\n02/12/2026,b,7.00,CR\n03/12/2026,c,-1.00,DR\n04/12/2026,d,1.00,Other\n05/12/2026,e,-1.00,Credit";
    const got = read(file, { columns: { ...one, direction: "Kind" }, amountSign: "BY_COLUMN" });
    expect(got.amounts).toEqual([-500, 700, -100, null, null]);
    expect(got.errors).toHaveLength(2);
    expect(read(file, { columns: one, amountSign: "BY_COLUMN" }).problems.map((p) => p.field)).toEqual(["direction"]);
  });

  it("reads a money-out column written with minus signs only when told to", () => {
    const file = "Date,Text,Out,In\n01/12/2026,a,-5.00,\n02/12/2026,b,,7.00";
    const columns = { date: "Date", description: "Text", debit: "Out", credit: "In" };
    expect(read(file, { columns, outNegative: true }).amounts).toEqual([-500, 700]);
    expect(read(file, { columns }).errors).toHaveLength(1);
    expect(read(file.replace("-5", "5"), { columns, outNegative: true }).errors).toHaveLength(1);
  });

  it("joins a second description column, and insists on it once mapped", () => {
    const columns = { ...one, details: "Note" };
    expect(read("Date,Text,Note,Amount\n01/12/2026,Shop,Lunch,5", { columns, amountSign: "IN_POSITIVE" }).lines[0].description).toBe("Shop Lunch");
    expect(read("Date,Text,Amount\n01/12/2026,Shop,5", { columns, amountSign: "IN_POSITIVE" }).problems).toHaveLength(1);
  });

  it("refuses a line in another currency", () => {
    const file = "Date,Text,Amount,Ccy\n01/12/2026,a,5,NGN\n02/12/2026,b,5,USD";
    const got = read(file, { columns: { ...one, currency: "Ccy" }, amountSign: "IN_POSITIVE" }, "NGN");
    expect(got.errors).toEqual(["Is in USD, and this account is in NGN"]);
  });

  it("reads a file with no headings, by column number", () => {
    const columns = { date: "Column 1", description: "Column 2", amount: "Column 3" };
    const got = read("01/12/2026|a|5\n02/12/2026|b|-6", { columns, amountSign: "IN_POSITIVE", headingRow: 0 });
    expect(got.amounts).toEqual([500, -600]);
    expect(got.lines[0].row).toBe(1);
  });

  it("finds remembered headings when the title above grows", () => {
    const profile = profileFrom({ columns: one, amountSign: "IN_POSITIVE" }, UNKNOWN_PROFILE);
    const rows = [["Name", "Branch", "Period"], ["More", "words", "here"], ["Date", "Text", "Amount"], ["01/12/2026", "a", "5"]];
    expect(headingRow(rows, profile)).toBe(2);
    expect(headingRow(rows, { ...profile, headingRow: 2 })).toBe(1);
  });

  it("names blank and repeated headings so each can be chosen", () => {
    expect(columnNames(["Date", "", "Amount", "amount"])).toEqual(["Date", "Column 2", "Amount", "amount (2)"]);
  });

  it("suggests columns from common headings, never what a positive amount means", () => {
    expect(suggestColumns(["TXN DATE", "VAL DATE", "REMARKS", "DEBIT", "CREDIT", "BALANCE"])).toMatchObject({
      date: "TXN DATE", description: "REMARKS", debit: "DEBIT", credit: "CREDIT", amount: null, balance: "BALANCE",
    });
    expect(suggestColumns(["Date", "Description", "Amount", "Credit"])).toMatchObject({ amount: "Amount", credit: null });
  });

  it("ignores settings it does not know", () => {
    const p = profileFrom({ delimiter: "x", headingRow: 999, outNegative: "yes" });
    expect([p.delimiter, p.headingRow, p.outNegative]).toEqual([null, null, false]);
  });
});
