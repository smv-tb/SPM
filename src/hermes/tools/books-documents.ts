import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { serializeBill, serializeBillRow, serializeInvoice, serializeInvoiceRow } from "@/lib/accounting/serialize";
import { settlementInclude } from "@/lib/accounting/settlement";
import { billSettlementInclude } from "@/lib/accounting/supplier-payments";
import { billDetail } from "@/lib/accounting/bills";
import { INVOICE_STATUSES, type InvoiceStatus } from "@/lib/accounting/invoice";
import { BILL_STATUSES, type BillStatus } from "@/lib/accounting/bill";
import { tryCatchTool, defineTool } from "../errors";

/**
 * Sales and purchase documents for the Hermes agent, read only. Approving,
 * voiding, allocating and paying stay in the app, where separation of duties
 * applies. Rows come from the same serializers as the web API, so amounts are
 * integer pence and `amountDue` is the settled figure the screens show.
 */

const PAGE_SIZE = 50;

const invoiceDetail = {
  lines: { orderBy: { lineNumber: "asc" } },
  journalEntry: { select: { id: true, number: true } },
  contact: { select: { id: true, name: true } },
  creditAllocations: {
    where: { releasedOn: null },
    orderBy: { createdAt: "asc" },
    include: { creditNote: { select: { id: true, number: true } } },
  },
  paymentAllocations: {
    where: { releasedOn: null },
    orderBy: { createdAt: "asc" },
    include: { payment: { select: { id: true, date: true, reference: true } } },
  },
} satisfies Prisma.InvoiceInclude;

/** What an agent needs to recognise a contact. Notes are free text a person wrote and stay in the app. */
const contactSelect = {
  id: true, type: true, name: true, email: true, phone: true, taxId: true,
  billingAddress: true, shippingAddress: true, paymentTermsDays: true,
  isArchived: true, anonymisedAt: true, createdAt: true, updatedAt: true,
} satisfies Prisma.ContactSelect;

const pageArg = (value: unknown) => Math.max(1, Math.floor(Number(value)) || 1);

export function registerBooksDocumentTools(
  handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
) {
  handlers.set("contact_list", defineTool(
    "List customers and suppliers in the books (company-wide). type CUSTOMER or SUPPLIER also finds contacts that are both. search matches name or email. Archived contacts are left out unless includeArchived is true.",
    {
      type: "object",
      properties: {
        type: { type: "string", enum: ["CUSTOMER", "SUPPLIER"] },
        search: { type: "string" },
        includeArchived: { type: "boolean" },
      },
    },
    async (args) =>
      tryCatchTool(async () => {
        const type = args.type === "CUSTOMER" || args.type === "SUPPLIER" ? args.type : null;
        const q = typeof args.search === "string" ? args.search.trim() : "";
        return prisma.contact.findMany({
          where: {
            ...(args.includeArchived === true ? {} : { isArchived: false }),
            ...(type ? { type: { in: [type, "BOTH"] } } : {}),
            ...(q
              ? { OR: [{ name: { contains: q, mode: Prisma.QueryMode.insensitive } }, { email: { contains: q, mode: Prisma.QueryMode.insensitive } }] }
              : {}),
          },
          select: contactSelect,
          orderBy: { name: "asc" },
          take: 500,
        });
      })
  ));

  handlers.set("contact_get", defineTool(
    "Get one contact (customer or supplier) by id.",
    { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async (args) =>
      tryCatchTool(async () => {
        const contact = await prisma.contact.findUnique({ where: { id: String(args.id ?? "") }, select: contactSelect });
        return contact ?? { error: "Contact not found" };
      })
  ));

  handlers.set("invoice_list", defineTool(
    `Sales invoices, newest first, ${PAGE_SIZE} per page, with amountDue. Filter by status and contactId. Amounts are integer pence. Read only: drafting, approving, voiding and recording payments are done in the app.`,
    {
      type: "object",
      properties: {
        status: { type: "string", enum: [...INVOICE_STATUSES] },
        contactId: { type: "string" },
        page: { type: "number" },
      },
    },
    async (args) =>
      tryCatchTool(async () => {
        const status = INVOICE_STATUSES.includes(args.status as InvoiceStatus) ? (args.status as InvoiceStatus) : null;
        const page = pageArg(args.page);
        const where = { ...(status ? { status } : {}), ...(args.contactId ? { contactId: String(args.contactId) } : {}) };
        const [total, invoices] = await Promise.all([
          prisma.invoice.count({ where }),
          prisma.invoice.findMany({
            where,
            orderBy: [{ issueDate: "desc" }, { createdAt: "desc" }],
            skip: (page - 1) * PAGE_SIZE,
            take: PAGE_SIZE,
            include: settlementInclude,
          }),
        ]);
        return { invoices: invoices.map(serializeInvoiceRow), total, page, pageSize: PAGE_SIZE };
      })
  ));

  handlers.set("invoice_get", defineTool(
    "Get one sales invoice by id, with its lines, journal number, and the credit notes and payments allocated to it. Amounts are integer pence.",
    { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async (args) =>
      tryCatchTool(async () => {
        const invoice = await prisma.invoice.findUnique({ where: { id: String(args.id ?? "") }, include: invoiceDetail });
        return invoice ? serializeInvoice(invoice) : { error: "Invoice not found" };
      })
  ));

  handlers.set("bill_list", defineTool(
    `Supplier bills, newest first, ${PAGE_SIZE} per page, with amountDue and the number of attachments. Filter by status and contactId. Amounts are integer pence. Read only.`,
    {
      type: "object",
      properties: {
        status: { type: "string", enum: [...BILL_STATUSES] },
        contactId: { type: "string" },
        page: { type: "number" },
      },
    },
    async (args) =>
      tryCatchTool(async () => {
        const status = BILL_STATUSES.includes(args.status as BillStatus) ? (args.status as BillStatus) : null;
        const page = pageArg(args.page);
        const where = { ...(status ? { status } : {}), ...(args.contactId ? { contactId: String(args.contactId) } : {}) };
        const [total, bills] = await Promise.all([
          prisma.bill.count({ where }),
          prisma.bill.findMany({
            where,
            orderBy: [{ issueDate: "desc" }, { createdAt: "desc" }],
            skip: (page - 1) * PAGE_SIZE,
            take: PAGE_SIZE,
            include: { _count: { select: { attachments: true } }, ...billSettlementInclude },
          }),
        ]);
        return { bills: bills.map(serializeBillRow), total, page, pageSize: PAGE_SIZE };
      })
  ));

  handlers.set("bill_get", defineTool(
    "Get one supplier bill by id, with its lines, attachment names, journal number and the payments allocated to it. Attachment files themselves are not served over Hermes. Amounts are integer pence.",
    { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async (args) =>
      tryCatchTool(async () => {
        const bill = await prisma.bill.findUnique({ where: { id: String(args.id ?? "") }, include: billDetail });
        return bill ? serializeBill(bill) : { error: "Bill not found" };
      })
  ));
}
