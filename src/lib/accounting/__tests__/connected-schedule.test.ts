import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
import {
  SCHEDULE_NOTE,
  companyFacts,
  connectedScheduleCsv,
  connectedScheduleRows,
  type ConnectedSchedule,
  type ScheduleCompany,
} from "../connected-schedule";
import { STATEMENT_COLUMNS } from "../connected-statement";
import { renderReportPdf } from "../report-pdf";

const company = (over: Partial<ScheduleCompany> = {}): ScheduleCompany => ({
  name: "Acme Overseas",
  country: "Ghana",
  registrationNumber: "X1",
  relationship: "SUBSIDIARY",
  percentHeld: "51.5",
  connectedFrom: "2026-01-02",
  connectedTo: null,
  loanTerms: "3% a year",
  agreementOnFile: false,
  statement: {
    companyId: "c1",
    companyName: "Acme Overseas",
    from: "2025-11-01",
    to: "2026-10-31",
    loanTerms: null,
    sections: [
      {
        key: "OWED_BY",
        title: "Owed by Acme Overseas to Example Ltd",
        currency: "GBP",
        closingSterling: null,
        opening: 0,
        closing: 50_00,
        movements: [{ entryId: "e1", date: "2026-02-03", number: 7, description: "Loan", added: 50_00, takenOff: 0, balance: 50_00 }],
      },
    ],
  },
  trade: { invoiced: 120_00, credited: 20_00, billed: 0, unpaidByThem: 100_00, unpaidByUs: 0 },
  ...over,
});
const quiet = company({ name: "Bolt", loanTerms: null, trade: null, statement: { ...company().statement, sections: [] } });
const schedule = (companies: ScheduleCompany[]): ConnectedSchedule => ({
  year: { start: "2025-11-01", end: "2026-10-31" },
  companies,
  totals: [{ code: "1310", name: "Owed by connected companies", amount: companies.length ? 50_00 : 0 }],
});

describe("companyFacts", () => {
  it("says who it is and what paperwork there is", () => {
    expect(companyFacts(company())).toEqual([
      "Ghana · number X1 · We own it · 51.5% · from 02/01/26",
      "Loan agreement on file: no",
      "Loan terms: 3% a year",
    ]);
  });

  it("does not ask after an agreement where there is no loan, and owns up to unseen invoices", () => {
    const facts = companyFacts(quiet).join("\n");
    expect(facts).not.toContain("agreement");
    expect(facts).toContain("No contact is linked");
  });
});

it("puts the company on every CSV row, with exact decimals", () => {
  const rows = connectedScheduleCsv(schedule([company(), quiet])).trimEnd().split("\n");
  expect(rows).toContain("Acme Overseas,Owed by Acme Overseas to Example Ltd,2026-02-03,7,Loan,50.00,,50.00");
  expect(rows).toContain('Acme Overseas,Invoices and bills,2026-10-31,,"Invoiced to them, less credit notes, including VAT",120.00,20.00,');
  expect(rows).toContain("Acme Overseas,Invoices and bills,2026-10-31,,Unpaid by them at the year end,,,100.00");
  expect(rows.at(-1)).toBe("All companies,1310 Owed by connected companies,2026-10-31,,Closing balance,,,50.00");
});

it("ties a loan in another currency to the ledger's pounds", () => {
  const base = company();
  const abroad = company({ statement: { ...base.statement, sections: base.statement.sections.map((s) => ({ ...s, currency: "NGN", closingSterling: 2_50 })) } });
  const rows = connectedScheduleRows(schedule([abroad]));
  expect(rows.find((r) => r.label.startsWith("Closing"))).toMatchObject({ currency: "NGN", amounts: [null, null, 50_00] });
  const pounds = rows.find((r) => r.label === "In the books, in pounds");
  expect(pounds).toMatchObject({ amounts: [null, null, 2_50] });
  expect(pounds).not.toHaveProperty("currency");
  expect(connectedScheduleCsv(schedule([abroad]))).toContain('Acme Overseas,"In the books, in pounds",2026-10-31,,Owed by Acme Overseas to Example Ltd,,,2.50');
});

it("says so when a company had nothing in the year", () => {
  const labels = connectedScheduleRows(schedule([quiet])).map((r) => r.label);
  expect(labels).toContain("Nothing owed or recorded in the year");
});

it("prints, with companies and with none", async () => {
  for (const s of [schedule([company(), quiet]), schedule([])]) {
    const bytes = await renderReportPdf({
      title: "Connected companies",
      company: { legalName: "Example Ltd", companyNumber: null, placeOfRegistration: null },
      subtitle: "x",
      columns: STATEMENT_COLUMNS,
      rows: connectedScheduleRows(s),
      note: SCHEDULE_NOTE,
    });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  }
});
