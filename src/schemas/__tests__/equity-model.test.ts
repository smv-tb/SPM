import { describe, it, expect } from "vitest";
import { equityModelRowSchema, equityModelRowUpdateSchema, equityScenarioSchema } from "../equity-model";

const scenario = { name: "Plan", baseShares: 1_000_000, note: "Board model" };
const row = {
  scenarioId: "s1",
  holder: "Alice Example",
  instrument: "Ordinary shares",
  status: "PROMISED",
  shares: 1_000,
  note: null,
};

const acceptsScenario = (value: unknown) => equityScenarioSchema.safeParse(value).success;
const acceptsRow = (value: unknown) => equityModelRowSchema.safeParse(value).success;

describe("equityScenarioSchema", () => {
  it("accepts the full shape and an absent note", () => {
    expect(acceptsScenario(scenario)).toBe(true);
    expect(acceptsScenario({ ...scenario, note: undefined })).toBe(true);
    expect(acceptsScenario({ ...scenario, note: null })).toBe(true);
  });

  it("limits name to 1 to 80 characters", () => {
    expect(acceptsScenario({ ...scenario, name: " " })).toBe(false);
    expect(acceptsScenario({ ...scenario, name: "x".repeat(80) })).toBe(true);
    expect(acceptsScenario({ ...scenario, name: "x".repeat(81) })).toBe(false);
  });

  it("limits note to 500 characters", () => {
    expect(acceptsScenario({ ...scenario, note: "x".repeat(500) })).toBe(true);
    expect(acceptsScenario({ ...scenario, note: "x".repeat(501) })).toBe(false);
  });

  it("needs positive whole base shares", () => {
    expect(acceptsScenario({ ...scenario, baseShares: 0 })).toBe(false);
    expect(acceptsScenario({ ...scenario, baseShares: -1 })).toBe(false);
    expect(acceptsScenario({ ...scenario, baseShares: 1.5 })).toBe(false);
    expect(acceptsScenario({ ...scenario, baseShares: 1 })).toBe(true);
  });
});

describe("equityModelRowSchema", () => {
  it("accepts the full shape", () => expect(acceptsRow(row)).toBe(true));

  it("needs every field except the optional note", () => {
    for (const field of ["scenarioId", "holder", "instrument", "status", "shares"]) {
      expect(acceptsRow({ ...row, [field]: undefined })).toBe(false);
    }
    expect(acceptsRow({ ...row, note: undefined })).toBe(true);
  });

  it("limits holder to 120 and instrument to 60 characters", () => {
    expect(acceptsRow({ ...row, holder: "x".repeat(120) })).toBe(true);
    expect(acceptsRow({ ...row, holder: "x".repeat(121) })).toBe(false);
    expect(acceptsRow({ ...row, instrument: "x".repeat(60) })).toBe(true);
    expect(acceptsRow({ ...row, instrument: "x".repeat(61) })).toBe(false);
  });

  it("needs a known status and positive whole shares", () => {
    expect(acceptsRow({ ...row, status: "DONE" })).toBe(false);
    expect(acceptsRow({ ...row, shares: 0 })).toBe(false);
    expect(acceptsRow({ ...row, shares: 1.5 })).toBe(false);
    expect(acceptsRow({ ...row, shares: 1 })).toBe(true);
  });

  it("leaves absent fields absent on an update", () => {
    expect(equityModelRowUpdateSchema.safeParse({ shares: 5 }).success).toBe(true);
    expect(equityModelRowUpdateSchema.safeParse({ shares: 0 }).success).toBe(false);
  });

  it("parses an empty patch to an empty object", () => {
    expect(equityModelRowUpdateSchema.parse({})).toEqual({});
  });

  it("limits note to 500 characters", () => {
    expect(acceptsRow({ ...row, note: "x".repeat(500) })).toBe(true);
    expect(acceptsRow({ ...row, note: "x".repeat(501) })).toBe(false);
  });
});
