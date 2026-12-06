import { describe, it, expect } from "vitest";
import { boardColumns, isPastDue, statusMovePatch, BOARD_STATUSES } from "../board-helpers";

const t = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, status, percentDone: 0, ...extra });

describe("boardColumns", () => {
  it("lays out the workflow columns in order and hides an empty Overdue", () => {
    const cols = boardColumns([t("a", "DONE"), t("b", "BACKLOG")]);
    expect(cols.map(c => c.status)).toEqual(["BACKLOG", "IN_PROGRESS", "BLOCKED", "ON_HOLD", "DONE"]);
  });

  it("shows Overdue while imported tasks still sit in it", () => {
    const cols = boardColumns([t("a", "OVERDUE")]);
    expect(cols.map(c => c.status)).toEqual([...BOARD_STATUSES]);
    expect(cols.at(-1)!.tasks.map(x => x.id)).toEqual(["a"]);
  });

  it("keeps the incoming order inside a column", () => {
    const cols = boardColumns([t("c", "BLOCKED"), t("a", "BLOCKED"), t("b", "BLOCKED")]);
    expect(cols.find(c => c.status === "BLOCKED")!.tasks.map(x => x.id)).toEqual(["c", "a", "b"]);
  });

  it("puts a status it does not know in Backlog instead of dropping the task", () => {
    const cols = boardColumns([t("x", "SOMETHING_NEW")]);
    expect(cols[0].tasks.map(x => x.id)).toEqual(["x"]);
    expect(cols.reduce((n, c) => n + c.tasks.length, 0)).toBe(1);
  });
});

describe("statusMovePatch", () => {
  it("is null when the card is dropped back on its own column", () => {
    expect(statusMovePatch({ status: "DONE", percentDone: 100 }, "DONE")).toBeNull();
  });

  it("uses the same %-done rule as the list and the editor", () => {
    expect(statusMovePatch({ status: "BACKLOG", percentDone: 0 }, "DONE")).toEqual({ status: "DONE", percentDone: 100 });
    expect(statusMovePatch({ status: "BACKLOG", percentDone: 0 }, "IN_PROGRESS")).toEqual({ status: "IN_PROGRESS", percentDone: 50 });
    expect(statusMovePatch({ status: "DONE", percentDone: 100 }, "BACKLOG")).toEqual({ status: "BACKLOG", percentDone: 0 });
  });

  it("leaves %-done alone for Blocked and On hold", () => {
    expect(statusMovePatch({ status: "IN_PROGRESS", percentDone: 70 }, "BLOCKED")!.percentDone).toBe(70);
    expect(statusMovePatch({ status: "IN_PROGRESS", percentDone: 35 }, "ON_HOLD")!.percentDone).toBe(35);
  });

  it("carries updatedAt so a stale card is refused rather than overwriting", () => {
    const stamp = "2026-12-01T10:00:00.000Z";
    expect(statusMovePatch({ status: "BACKLOG", percentDone: 0, updatedAt: stamp }, "BLOCKED")!.updatedAt).toBe(stamp);
  });
});

describe("isPastDue", () => {
  it("is late only after the due day, never on it", () => {
    expect(isPastDue({ status: "IN_PROGRESS", dueDate: "2026-12-04T00:00:00.000Z" }, "2026-12-05")).toBe(true);
    expect(isPastDue({ status: "IN_PROGRESS", dueDate: "2026-12-05T00:00:00.000Z" }, "2026-12-05")).toBe(false);
  });

  it("never marks done work or work without a due date", () => {
    expect(isPastDue({ status: "DONE", dueDate: "2020-01-01T00:00:00.000Z" }, "2026-12-05")).toBe(false);
    expect(isPastDue({ status: "BACKLOG", dueDate: null }, "2026-12-05")).toBe(false);
  });
});
