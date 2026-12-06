import { percentDoneForStatus } from "@/lib/utils";

/**
 * Pure rules for the task board (docs/kanban/ROADMAP.md, K1). Kept free of
 * React and dnd-kit so they can be unit-tested and reused by Hermes later.
 */

export type BoardStatus = "BACKLOG" | "IN_PROGRESS" | "BLOCKED" | "ON_HOLD" | "DONE" | "OVERDUE";

/** Workflow order, left to right. */
export const BOARD_STATUSES: readonly BoardStatus[] = ["BACKLOG", "IN_PROGRESS", "BLOCKED", "ON_HOLD", "DONE", "OVERDUE"];

/**
 * `OVERDUE` is a stored status left over from the spreadsheet migration, not a
 * place anyone means to put work. Its column appears only while it holds cards,
 * so they are never hidden, and nothing invites new ones in.
 */
const SHOW_ONLY_WHEN_FILLED: ReadonlySet<BoardStatus> = new Set(["OVERDUE"]);

export const BOARD_STATUS_LABEL: Record<BoardStatus, string> = {
  BACKLOG: "Backlog",
  IN_PROGRESS: "In progress",
  BLOCKED: "Blocked",
  ON_HOLD: "On hold",
  DONE: "Done",
  OVERDUE: "Overdue",
};

export function isBoardStatus(value: unknown): value is BoardStatus {
  return typeof value === "string" && (BOARD_STATUSES as readonly string[]).includes(value);
}

export interface BoardColumn<T> {
  status: BoardStatus;
  label: string;
  tasks: T[];
}

/**
 * Splits already-filtered, already-sorted tasks into columns, keeping their
 * order. A task with a status the board does not know lands in Backlog rather
 * than vanishing.
 */
export function boardColumns<T extends { status: string }>(tasks: T[]): BoardColumn<T>[] {
  const buckets = new Map<BoardStatus, T[]>(BOARD_STATUSES.map(s => [s, []]));
  for (const t of tasks) {
    buckets.get(isBoardStatus(t.status) ? t.status : "BACKLOG")!.push(t);
  }
  return BOARD_STATUSES
    .filter(s => !SHOW_ONLY_WHEN_FILLED.has(s) || buckets.get(s)!.length > 0)
    .map(s => ({ status: s, label: BOARD_STATUS_LABEL[s], tasks: buckets.get(s)! }));
}

/**
 * The fields to send when a card is dropped on another column, or null when
 * nothing changes. Uses the same %-done rule as the list and the task editor,
 * and carries `updatedAt` so a card someone else has just changed is refused
 * (409) instead of overwritten.
 */
export function statusMovePatch(
  task: { status: string; percentDone: number; updatedAt?: string },
  to: BoardStatus,
): { status: BoardStatus; percentDone: number; updatedAt?: string } | null {
  if (task.status === to) return null;
  const patch: { status: BoardStatus; percentDone: number; updatedAt?: string } = {
    status: to,
    percentDone: percentDoneForStatus(to, task.percentDone),
  };
  if (task.updatedAt) patch.updatedAt = task.updatedAt;
  return patch;
}

/**
 * Past its due date and not done. `todayKey` is the local calendar day
 * (`YYYY-MM-DD`), compared against the due date's own calendar day so a task
 * due today is not shown as late.
 */
export function isPastDue(task: { status: string; dueDate?: string | null }, todayKey: string): boolean {
  if (task.status === "DONE" || !task.dueDate) return false;
  return task.dueDate.slice(0, 10) < todayKey;
}
