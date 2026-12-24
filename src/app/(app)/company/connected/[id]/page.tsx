export const dynamic = "force-dynamic";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Download, FileText } from "lucide-react";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { BASE_CURRENCY, formatMoney } from "@/lib/currency";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { describeConnection } from "@/lib/accounting/connected-company";
import { documentMeta, listConnectedCompanies } from "@/lib/accounting/connected-companies";
import { IN_POUNDS, STATEMENT_COLUMNS, amountsNote } from "@/lib/accounting/connected-statement";
import { loadConnectedStatement } from "@/lib/accounting/connected-statement-query";
import { AccountingError } from "@/lib/accounting/errors";
import { DocumentsPanel } from "./documents-panel";
import { EditCompanyButton } from "./edit-company-button";

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string }>;
}

/** The statement asked for, or the usual period with why the dates were refused. */
async function statementFor(id: string, query: { from?: string; to?: string }) {
  const params = new URLSearchParams();
  if (typeof query.from === "string") params.set("from", query.from);
  if (typeof query.to === "string") params.set("to", query.to);
  try {
    return { ...(await loadConnectedStatement(prisma, id, params)), refused: null };
  } catch (error) {
    if (!(error instanceof AccountingError)) throw error;
    return { ...(await loadConnectedStatement(prisma, id, new URLSearchParams())), refused: error.message };
  }
}

export default async function ConnectedCompanyPage({ params, searchParams }: PageProps) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "company:view")) redirect("/dashboard");

  const { id } = await params;
  const company = (await listConnectedCompanies(prisma, { includeArchived: true })).find((c) => c.id === id);
  if (!company) notFound();

  const [{ statement, refused }, documents, contacts] = await Promise.all([
    statementFor(id, await searchParams),
    prisma.connectedDocument.findMany({
      where: { companyId: id },
      select: { ...documentMeta, uploadedBy: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.contact.findMany({
      where: { OR: [{ isArchived: false }, { connectedCompany: { id } }] },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
  ]);
  const canEdit = hasPermission(session, "company:register");
  const seesJournals = hasPermission(session, "books:view");
  const period = new URLSearchParams({ from: statement.from, to: statement.to });
  const download = (type: "csv" | "pdf") => `/api/company/connected-companies/${id}/statement/${type}?${period}`;
  const amount = (value: number, currency: string) => (value ? formatMoney(value, currency) : "");

  return (
    <>
      <Topbar
        title={company.name}
        subtitle={[describeConnection(company), company.country, company.registrationNumber, company.isArchived && "Archived"]
          .filter(Boolean)
          .join(" · ")}
        breadcrumbs={[
          { label: "Company", href: "/company/shares" },
          { label: "Connected companies", href: "/company/connected" },
          { label: company.name },
        ]}
        actions={
          <div className="flex gap-2">
            {canEdit && <EditCompanyButton company={company} contacts={contacts} />}
            <Button variant="outline" size="sm" asChild>
              <a href={download("csv")}>
                <Download className="w-3.5 h-3.5" /> Export CSV
              </a>
            </Button>
            <Button variant="outline" size="sm" asChild>
              <a href={download("pdf")} target="_blank" rel="noreferrer">
                <FileText className="w-3.5 h-3.5" /> PDF
              </a>
            </Button>
          </div>
        }
      />
      <main className="flex-1 overflow-auto p-6 space-y-5">
        <Card>
          <CardContent className="p-4">
            <form className="flex flex-wrap items-end gap-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="from">
                  From
                </label>
                <Input key={statement.from} id="from" name="from" type="date" required className="w-44" defaultValue={statement.from} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="to">
                  To
                </label>
                <Input key={statement.to} id="to" name="to" type="date" required className="w-44" defaultValue={statement.to} />
              </div>
              <Button type="submit" variant="outline" size="sm">
                Apply
              </Button>
            </form>
            {refused && (
              <p role="alert" className="mt-3 text-sm text-red-600">
                {refused}. Showing the financial year so far.
              </p>
            )}
          </CardContent>
        </Card>

        {statement.sections.length === 0 && (
          <Card>
            <CardContent className="p-5 text-sm text-muted-foreground">
              Nothing was owed or recorded with {company.name} in this period.
            </CardContent>
          </Card>
        )}
        {statement.sections.map((s) => (
          <Card key={s.key}>
            <CardHeader>
              <CardTitle>{s.title}</CardTitle>
            </CardHeader>
            <CardContent className="p-0 overflow-x-auto">
              <table className="w-full min-w-[40rem] text-sm">
                <thead className="border-b border-border">
                  <tr className="text-xs text-muted-foreground">
                    <th className="text-left px-5 py-2 font-medium w-32">Date</th>
                    <th className="text-left px-3 py-2 font-medium w-16">No.</th>
                    <th className="text-left px-3 py-2 font-medium">Description</th>
                    {STATEMENT_COLUMNS.map((c) => (
                      <th key={c} className="text-right px-3 py-2 last:pr-5 font-medium w-32">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {s.opening !== null && (
                    <tr className="bg-muted/20">
                      <td className="px-5 py-3 text-muted-foreground" colSpan={5}>
                        Opening balance at {formatDate(statement.from)}
                      </td>
                      <td className="pl-3 pr-5 py-3 text-right tabular-nums font-medium">{formatMoney(s.opening, s.currency)}</td>
                    </tr>
                  )}
                  {s.movements.map((m, i) => (
                    <tr key={i}>
                      <td className="px-5 py-3 whitespace-nowrap">{formatDate(m.date)}</td>
                      <td className="px-3 py-3 tabular-nums">
                        {seesJournals ? (
                          <Link href={`/books/journals/${m.entryId}`} className="text-primary hover:underline">
                            {m.number}
                          </Link>
                        ) : (
                          m.number
                        )}
                      </td>
                      <td className="px-3 py-3">{m.description}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{amount(m.added, s.currency)}</td>
                      <td className="px-3 py-3 text-right tabular-nums">{amount(m.takenOff, s.currency)}</td>
                      <td className="pl-3 pr-5 py-3 text-right tabular-nums">{m.balance === null ? "" : formatMoney(m.balance, s.currency)}</td>
                    </tr>
                  ))}
                </tbody>
                {s.closing !== null && (
                  <tfoot className="border-t border-border bg-muted/30 font-semibold">
                    <tr>
                      <td className="px-5 py-3" colSpan={5}>
                        Closing balance at {formatDate(statement.to)}
                      </td>
                      <td className="pl-3 pr-5 py-3 text-right tabular-nums">{formatMoney(s.closing, s.currency)}</td>
                    </tr>
                    {s.closingSterling !== null && (
                      <tr className="font-normal text-muted-foreground">
                        <td className="px-5 pb-3" colSpan={5}>
                          {IN_POUNDS}
                        </td>
                        <td className="pl-3 pr-5 pb-3 text-right tabular-nums">{formatPence(s.closingSterling)}</td>
                      </tr>
                    )}
                  </tfoot>
                )}
              </table>
            </CardContent>
          </Card>
        ))}
        <p className="text-xs text-muted-foreground">
          Send the PDF to the other company and check that its books agree. {amountsNote(statement.sections)} Unpaid invoices
          and bills between the two companies are not included.
          {seesJournals && company.loanCurrency !== BASE_CURRENCY && (
            <>
              {" "}
              At a period end, <Link href={`/books/bank/revaluation?date=${statement.to}`} className="text-primary hover:underline">restate foreign balances</Link> to bring the loan to that day&apos;s rate.
            </>
          )}
        </p>

        <Card>
          <CardHeader>
            <CardTitle>Loan terms</CardTitle>
          </CardHeader>
          <CardContent className="p-5 pt-0 text-sm">
            {company.loanTerms ? (
              <p className="whitespace-pre-line">{company.loanTerms}</p>
            ) : (
              <p className="text-muted-foreground">
                None recorded.{canEdit && " Choose Edit to note the interest rate and when the loan is to be repaid."}
              </p>
            )}
          </CardContent>
        </Card>

        <DocumentsPanel
          companyId={id}
          canEdit={canEdit}
          currentUserId={session.user?.id ?? null}
          documents={documents.map((d) => ({
            id: d.id,
            kind: d.kind,
            fileName: d.fileName,
            size: d.size,
            createdAt: d.createdAt.toISOString(),
            uploadedById: d.uploadedById,
            uploadedByName: d.uploadedBy?.name ?? null,
          }))}
        />
      </main>
    </>
  );
}
