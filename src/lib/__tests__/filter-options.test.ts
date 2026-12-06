import { describe, expect, it } from "vitest";
import { countBy, enumOptions, filterSummary, humaniseEnum, inFilter, matchesOption, toggleFilterValue } from "../filter-options";

const opts = [
  { value: "BACKLOG", label: "Backlog" },
  { value: "IN_PROGRESS", label: "In progress" },
  { value: "DONE", label: "Done" },
];

describe("toggleFilterValue", () => {
  it("adds and removes without mutating", () => {
    const start = ["A"];
    expect(toggleFilterValue(start, "B")).toEqual(["A", "B"]);
    expect(toggleFilterValue(start, "A")).toEqual([]);
    expect(start).toEqual(["A"]);
  });
});

describe("filterSummary", () => {
  it("names one or two short values, counts more", () => {
    expect(filterSummary(opts, [])).toBe("");
    expect(filterSummary(opts, ["IN_PROGRESS"])).toBe("In progress");
    expect(filterSummary(opts, ["BACKLOG", "DONE"])).toBe("Backlog, Done");
    expect(filterSummary(opts, ["BACKLOG", "IN_PROGRESS"])).toBe("2 selected");
    expect(filterSummary(opts, ["BACKLOG", "IN_PROGRESS", "DONE"])).toBe("3 selected");
  });
  it("falls back to the raw value for an option that has gone", () => {
    expect(filterSummary(opts, ["GONE"])).toBe("GONE");
  });
});

describe("inFilter", () => {
  it("passes everything when nothing is selected", () => {
    expect(inFilter([], "X")).toBe(true);
    expect(inFilter([], null)).toBe(true);
  });
  it("passes only selected values", () => {
    expect(inFilter(["A", "B"], "B")).toBe(true);
    expect(inFilter(["A"], "B")).toBe(false);
    expect(inFilter(["A"], undefined)).toBe(false);
  });
});

describe("countBy", () => {
  it("counts single and multi values once per row", () => {
    const rows = [{ s: "A", t: ["x", "y", "x"] }, { s: "A", t: ["x"] }, { s: null, t: [] }];
    expect(Object.fromEntries(countBy(rows, r => r.s))).toEqual({ A: 2 });
    expect(Object.fromEntries(countBy(rows, r => r.t))).toEqual({ x: 2, y: 1 });
  });
});

describe("options", () => {
  it("humanises enum values and drops the empty 'all' entry", () => {
    expect(humaniseEnum("ON_HOLD")).toBe("On hold");
    expect(enumOptions(["", "HIGH", "LOW"], new Map([["HIGH", 3]]))).toEqual([
      { value: "HIGH", label: "High", count: 3 },
      { value: "LOW", label: "Low", count: 0 },
    ]);
  });
  it("matches label or value", () => {
    expect(matchesOption(opts[1], "prog")).toBe(true);
    expect(matchesOption(opts[1], "in_pro")).toBe(true);
    expect(matchesOption(opts[1], "done")).toBe(false);
    expect(matchesOption(opts[1], "  ")).toBe(true);
  });
});
