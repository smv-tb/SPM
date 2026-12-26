import { z } from "zod";
import { partialUpdate } from "./_helpers";
import { EQUITY_STATUSES } from "@/lib/company/equity-model-rules";

const shares = z.number().int().positive().max(2_147_483_647);
const note = z.string().trim().max(500).nullable().optional();

export const equityScenarioSchema = z.object({
  name: z.string().trim().min(1).max(80),
  baseShares: shares,
  note,
});

export const equityScenarioUpdateSchema = partialUpdate(
  z.object({
    name: z.string().trim().min(1).max(80),
    baseShares: shares,
    note,
  }),
);

export const equityModelRowSchema = z.object({
  scenarioId: z.string().min(1),
  holder: z.string().trim().min(1).max(120),
  instrument: z.string().trim().min(1).max(60),
  status: z.enum(EQUITY_STATUSES),
  shares,
  note,
});

export const equityModelRowUpdateSchema = partialUpdate(
  z.object({
    holder: z.string().trim().min(1).max(120),
    instrument: z.string().trim().min(1).max(60),
    status: z.enum(EQUITY_STATUSES),
    shares,
    note,
  }),
);
