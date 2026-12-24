import { prisma } from "@/lib/prisma";
import { computeVariance, groupVariance, summarizeVariance } from "@/lib/variance";
import { computeTaskSpend } from "@/lib/funding";

export const VARIANCE_DIMENSIONS = ["phase", "milestone", "category", "task"] as const;
export type VarianceDimension = (typeof VARIANCE_DIMENSIONS)[number];

export const isVarianceDimension = (value: unknown): value is VarianceDimension =>
  typeof value === "string" && (VARIANCE_DIMENSIONS as readonly string[]).includes(value);

/**
 * Budget vs actual, sliced by phase, milestone, cost category or task. Shared
 * by GET /api/funding/variance and the Hermes `funding_variance` tool.
 *
 * Actuals come from the task rows rather than the cash ledger: the ledger dates
 * spend by proxy (a task has no transaction date of its own), which is right for
 * cash flow but would make a budget comparison depend on scheduling. Budget vs
 * actual asks "did this cost what we said" — a question about totals, not dates.
 */
export async function loadVariance(where: { projectId: string | { in: string[] } }, by: VarianceDimension) {
  const tasks = await prisma.task.findMany({
    where,
    select: {
      id: true,
      code: true,
      title: true,
      estBudget: true,
      actualSpend: true,
      extCosts: true,
      costCategoryId: true,
      milestoneId: true,
      milestone: { select: { id: true, code: true, title: true, phaseId: true } },
    },
  });

  // extCosts counts toward both sides: it is budgeted external work and it is
  // money spent. Matches computeTaskSpend and the milestone budget rollup.
  const rows = tasks.map((t) => ({
    task: t,
    estBudget: Number(t.estBudget ?? 0) + Number(t.extCosts ?? 0),
    actualSpend: computeTaskSpend(t.actualSpend, t.extCosts),
  }));

  let variance;

  if (by === "task") {
    variance = computeVariance(
      rows.map((r) => ({
        id: r.task.id,
        name: `${r.task.code} — ${r.task.title}`,
        estBudget: r.estBudget,
        actualSpend: r.actualSpend,
      }))
    ).sort((a, b) => a.variance - b.variance);
  } else if (by === "milestone") {
    const names = new Map(
      tasks
        .filter((t) => t.milestone)
        .map((t) => [t.milestone!.id, `${t.milestone!.code} — ${t.milestone!.title}`])
    );
    variance = groupVariance(
      rows.map((r) => ({ groupId: r.task.milestoneId, ...r })),
      names,
      "No milestone"
    );
  } else if (by === "category") {
    const categories = await prisma.costCategory.findMany({ select: { id: true, name: true } });
    variance = groupVariance(
      rows.map((r) => ({ groupId: r.task.costCategoryId, ...r })),
      new Map(categories.map((c) => [c.id, c.name])),
      "Uncategorised"
    );
  } else {
    const phases = await prisma.phase.findMany({ where, select: { id: true, name: true } });
    variance = groupVariance(
      rows.map((r) => ({ groupId: r.task.milestone?.phaseId ?? null, ...r })),
      new Map(phases.map((p) => [p.id, p.name])),
      "No phase"
    );
  }

  return { by, rows: variance, totals: summarizeVariance(variance), dimensions: [...VARIANCE_DIMENSIONS] };
}
