import { prisma } from "@/lib/prisma";
import { loadCashFlow } from "@/lib/cash-flow";
import { VARIANCE_DIMENSIONS, isVarianceDimension, loadVariance } from "@/lib/variance-query";
import { getDashboardDataForApi } from "@/lib/dashboard";
import { tryCatchTool, defineTool } from "../errors";

/**
 * The project for a project-level report: the given projectId, or the only
 * active project. With several active projects and no projectId it refuses
 * (listing them) rather than quietly adding every project's money together.
 */
export async function resolveReportProject(
  projectId: unknown
): Promise<{ project: { id: string; name: string } } | { error: string; projects?: { id: string; name: string }[] }> {
  if (projectId !== undefined && projectId !== null && projectId !== "") {
    const project = await prisma.project.findUnique({ where: { id: String(projectId) }, select: { id: true, name: true } });
    return project ? { project } : { error: "Project not found" };
  }
  const active = await prisma.project.findMany({
    where: { archivedAt: null },
    select: { id: true, name: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (active.length === 1) return { project: active[0] };
  if (active.length === 0) return { error: "No active project; pass a projectId (see project_list with includeArchived)" };
  return { error: "There are several active projects; pass a projectId", projects: active };
}

const PROJECT_ID = {
  type: "string",
  description: "The project to report on. May be left out only when exactly one active project exists.",
} as const;

export function registerFundingAnalyticsTools(
  handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
) {
  handlers.set("funding_cash_flow", defineTool(
    "A project's cash flow, the same as the Funding → Cash flow screen: 12 months of real history from the cash ledger, the monthly burn (trailing six months of actuals, else the ledger average), and a 24-month projection with the month the cash runs out. Unreceived tranches count in full; pipeline funding counts at its stage probability, landing three months after its deadline, unless includePipeline is false. Amounts are pounds.",
    { type: "object", properties: { projectId: PROJECT_ID, includePipeline: { type: "boolean" } } },
    async (args) =>
      tryCatchTool(async () => {
        const resolved = await resolveReportProject(args.projectId);
        if ("error" in resolved) return resolved;
        const cashFlow = await loadCashFlow({ projectId: resolved.project.id }, { includePipeline: args.includePipeline !== false });
        return { project: resolved.project, ...cashFlow };
      })
  ));

  handlers.set("funding_variance", defineTool(
    `Budget vs actual for a project, the same as the Funding → Budget vs actual screen, grouped by ${VARIANCE_DIMENSIONS.join(", ")} (default phase). Actual spend is task spend plus external costs; external costs also count as budget. Rows run worst overrun first; status is UNDER, ON_TRACK, OVER or NO_BUDGET. Amounts are pounds.`,
    { type: "object", properties: { projectId: PROJECT_ID, by: { type: "string", enum: [...VARIANCE_DIMENSIONS] } } },
    async (args) =>
      tryCatchTool(async () => {
        if (args.by !== undefined && !isVarianceDimension(args.by)) {
          return { error: `by must be one of ${VARIANCE_DIMENSIONS.join(", ")}` };
        }
        const resolved = await resolveReportProject(args.projectId);
        if ("error" in resolved) return resolved;
        const variance = await loadVariance({ projectId: resolved.project.id }, isVarianceDimension(args.by) ? args.by : "phase");
        return { project: resolved.project, ...variance };
      })
  ));

  handlers.set("dashboard_summary", defineTool(
    "A project's dashboard figures: task counts by status, budget and spend totals, and progress per milestone — the same numbers as the Dashboard.",
    { type: "object", properties: { projectId: PROJECT_ID } },
    async (args) =>
      tryCatchTool(async () => {
        const resolved = await resolveReportProject(args.projectId);
        if ("error" in resolved) return resolved;
        return { project: resolved.project, ...(await getDashboardDataForApi({ projectId: resolved.project.id })) };
      })
  ));
}
