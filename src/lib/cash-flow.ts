import { prisma } from "@/lib/prisma";
import { FUNDING_STAGE_META, isTerminalStage } from "@/lib/funding";
import {
  buildMonthlyCashFlow,
  computeTrailingBurn,
  projectCashOut,
  monthKey,
  type ScheduledFlow,
} from "@/lib/cash-ledger";

export const CASH_FLOW_HISTORY_MONTHS = 12;
export const CASH_FLOW_HORIZON_MONTHS = 24;
/** Money lands after a decision, not on the submission deadline. One quarter is the working assumption. */
export const PIPELINE_LAG_MONTHS = 3;

/**
 * Cash flow: where the money actually went, and when it runs out. Shared by
 * GET /api/funding/cash-flow and the Hermes `funding_cash_flow` tool so the
 * two always agree.
 *
 * Unlike /api/funding/analytics — which can only average total spend over the
 * project's life — this reads the dated ledger, so the history is real and the
 * forward projection accounts for *when* committed money lands. Pipeline
 * funding is included at its stage probability unless `includePipeline` is
 * false (the contracted-only picture).
 */
export async function loadCashFlow(
  where: { projectId: string | { in: string[] } },
  { includePipeline = true, now = new Date() }: { includePipeline?: boolean; now?: Date } = {}
) {
  const [entries, unsettledTranches, pipelineRecords] = await Promise.all([
    prisma.cashTransaction.findMany({
      where,
      select: { date: true, amount: true, direction: true },
      orderBy: { date: "asc" },
    }),
    prisma.fundingTranche.findMany({
      where: { status: { not: "RECEIVED" }, fundingRecord: where },
      include: { fundingRecord: { select: { fundName: true, section: true, stage: true } } },
      orderBy: { dueDate: "asc" },
    }),
    prisma.fundingRecord.findMany({
      where: { ...where, section: "PIPELINE", deadline: { not: null } },
    }),
  ]);

  // ── History: real movements, no averaging ────────────────────────────────
  const months: string[] = [];
  for (let i = CASH_FLOW_HISTORY_MONTHS - 1; i >= 0; i--) {
    months.push(monthKey(new Date(now.getFullYear(), now.getMonth() - i, 1)));
  }

  const windowStart = months[0];
  const priorNet = entries
    .filter((e) => monthKey(e.date) < windowStart)
    .reduce((s, e) => s + (e.direction === "IN" ? 1 : -1) * Number(e.amount), 0);

  const history = buildMonthlyCashFlow(entries, months, priorNet);
  const currentBalance = history.length > 0 ? history[history.length - 1].closingBalance : priorNet;

  // ── Burn: trailing actuals, falling back to the whole-ledger average ─────
  const trailingBurn = computeTrailingBurn(entries, now);
  const totalOut = entries
    .filter((e) => e.direction === "OUT")
    .reduce((s, e) => s + Number(e.amount), 0);
  const observedMonths = new Set(
    entries.filter((e) => e.direction === "OUT").map((e) => monthKey(e.date))
  ).size;
  const fallbackBurn = observedMonths > 0 ? totalOut / observedMonths : 0;
  const monthlyBurn = trailingBurn ?? fallbackBurn;

  // ── Scheduled flows: contracted first, pipeline weighted and optional ────
  const scheduled: ScheduledFlow[] = [];

  for (const t of unsettledTranches) {
    scheduled.push({
      // An overdue tranche hasn't stopped being owed — pull it to this month
      // rather than dropping it out of the projection entirely.
      date: t.dueDate < now ? now : t.dueDate,
      amount: Number(t.amount),
      direction: t.direction === "OUTGOING" ? "OUT" : "IN",
      probability: 1,
      label: `${t.fundingRecord.fundName} — ${t.label}`,
    });
  }

  if (includePipeline) {
    for (const r of pipelineRecords) {
      if (isTerminalStage(r.stage)) continue;
      const stageDefault = r.stage ? FUNDING_STAGE_META[r.stage].defaultProbability : 0;
      const probability = (r.probability ?? stageDefault) / 100;
      if (probability <= 0 || !r.deadline) continue;
      scheduled.push({
        date: new Date(r.deadline.getFullYear(), r.deadline.getMonth() + PIPELINE_LAG_MONTHS, 1),
        amount: Number(r.amount),
        direction: "IN",
        probability,
        label: r.fundName,
      });
    }
  }

  const projection = projectCashOut(currentBalance, monthlyBurn, scheduled, now, CASH_FLOW_HORIZON_MONTHS);

  return {
    currentBalance,
    monthlyBurn,
    burnMethod: trailingBurn != null ? "trailing-6-month-actuals" : "ledger-average",
    history,
    ...projection,
    includePipeline,
    pipelineLagMonths: PIPELINE_LAG_MONTHS,
    scheduledCount: scheduled.length,
    ledgerEntryCount: entries.length,
    upcomingFlows: scheduled
      .slice()
      .sort((a, b) => a.date.getTime() - b.date.getTime())
      .slice(0, 10)
      .map((f) => ({
        date: f.date,
        amount: f.amount,
        weightedAmount: f.amount * f.probability,
        direction: f.direction,
        probability: f.probability,
        label: f.label,
      })),
  };
}
