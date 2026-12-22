import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

/**
 * The List / Board toggle and what a board move does to the page: an
 * optimistic move, the PATCH it sends, and the rollback when it is refused.
 * Dragging itself is dnd-kit's job (jsdom has no layout to drag across), so
 * the board is swapped for a stub that calls onMove the way a drop would; a
 * second block renders the real board.
 */

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }), usePathname: () => "/tasks" }));
vi.mock("@/components/ui/custom-field-columns", () => ({
  useCustomFieldColumns: () => ({ columns: [], cell: () => "", reload: vi.fn() }),
}));
vi.mock("@/components/modals/TaskModal", () => ({ TaskModal: () => null }));

const fetchMock = vi.fn();
vi.mock("@/lib/client-fetch", () => ({ clientFetch: (...args: unknown[]) => fetchMock(...args) }));

function task(over: Record<string, unknown> = {}) {
  return {
    id: "t1",
    code: "T-001",
    title: "Wire the sensors",
    status: "BACKLOG",
    priority: "HIGH",
    percentDone: 0,
    startDate: "2026-11-01T00:00:00.000Z",
    dueDate: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
    estBudget: null,
    actualSpend: null,
    extCosts: null,
    milestone: { id: "m1", code: "M1", title: "Pilot" },
    taskAssignments: [],
    taskTags: [],
    resource: null,
    ...over,
  };
}

const baseProps = {
  milestones: [{ id: "m1", code: "M1", title: "Pilot" }],
  tags: [],
  resources: [],
  costCategories: [],
  projectId: "p1",
  projectName: "Pilot project",
};

beforeEach(() => {
  fetchMock.mockReset();
  refresh.mockReset();
});

describe("Tasks page board view", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@/components/tasks/TaskKanbanBoard", () => ({
      TaskKanbanBoard: ({ tasks, onMove }: { tasks: any[]; onMove: (t: any, s: string) => void }) => (
        <div data-testid="board">
          {tasks.map(t => (
            <div key={t.id}>
              <span data-testid={`status-${t.code}`}>{t.status}</span>
              <button onClick={() => onMove(t, "DONE")}>Drop {t.code} on Done</button>
            </div>
          ))}
        </div>
      ),
    }));
  });

  async function renderClient(tasks = [task()]) {
    const { TasksClient } = await import("../tasks-client");
    return render(<TasksClient initialTasks={tasks} {...baseProps} />);
  }

  it("starts on the list and switches to the board, remembering the choice", async () => {
    await renderClient();
    expect(screen.queryByTestId("board")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Board/ }));
    expect(screen.getByTestId("board")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Board/ })).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("smartvie:tasks:view")).toBe("board");
  });

  it("opens on the board when that was the last choice", async () => {
    localStorage.setItem("smartvie:tasks:view", "board");
    await renderClient();
    expect(await screen.findByTestId("board")).toBeInTheDocument();
  });

  it("sends the status, the %-done rule and updatedAt, and keeps the move", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => task({ status: "DONE", percentDone: 100, updatedAt: "2026-12-05T10:00:00.000Z" }),
    });
    await renderClient();
    fireEvent.click(screen.getByRole("button", { name: /Board/ }));
    fireEvent.click(screen.getByRole("button", { name: "Drop T-001 on Done" }));

    expect(screen.getByTestId("status-T-001")).toHaveTextContent("DONE"); // optimistic
    await waitFor(() => expect(refresh).toHaveBeenCalled());

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/tasks/t1");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ status: "DONE", percentDone: 100, updatedAt: "2026-12-01T09:00:00.000Z" });
    expect(screen.getByTestId("status-T-001")).toHaveTextContent("DONE");
  });

  it("puts the card back and says why when the save is refused", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: "Forbidden" }) });
    await renderClient();
    fireEvent.click(screen.getByRole("button", { name: /Board/ }));
    fireEvent.click(screen.getByRole("button", { name: "Drop T-001 on Done" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Forbidden");
    expect(screen.getByTestId("status-T-001")).toHaveTextContent("BACKLOG");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("reloads the tasks when someone else changed the card first", async () => {
    fetchMock
      // Production shape: apiError drops `details` (and its code) there.
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "This record was modified by someone else" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [task({ status: "BLOCKED" })] }) });
    await renderClient();
    fireEvent.click(screen.getByRole("button", { name: /Board/ }));
    fireEvent.click(screen.getByRole("button", { name: "Drop T-001 on Done" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/T-001 was not moved: This record was modified by someone else/);
    await waitFor(() => expect(screen.getByTestId("status-T-001")).toHaveTextContent("BLOCKED"));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/tasks");
  });

  it("puts the card back on a network failure", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await renderClient();
    fireEvent.click(screen.getByRole("button", { name: /Board/ }));
    fireEvent.click(screen.getByRole("button", { name: "Drop T-001 on Done" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/not moved/);
    expect(screen.getByTestId("status-T-001")).toHaveTextContent("BACKLOG");
  });
});

describe("TaskKanbanBoard", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@/components/tasks/TaskKanbanBoard");
  });

  it("puts each card in its status column and flags late work", async () => {
    const { TaskKanbanBoard } = await import("@/components/tasks/TaskKanbanBoard");
    render(
      <TaskKanbanBoard
        tasks={[
          task(),
          task({ id: "t2", code: "T-002", title: "Old one", status: "IN_PROGRESS", dueDate: "2020-01-01T00:00:00.000Z" }),
          task({ id: "t3", code: "T-003", title: "Finished", status: "DONE", dueDate: "2020-01-01T00:00:00.000Z" }),
        ]}
        savingId={null}
        onOpen={vi.fn()}
        onMove={vi.fn()}
      />
    );

    expect(within(screen.getByTestId("board-column-BACKLOG")).getByText("Wire the sensors")).toBeInTheDocument();
    expect(within(screen.getByTestId("board-column-IN_PROGRESS")).getByText("Old one")).toBeInTheDocument();
    expect(screen.queryByTestId("board-column-OVERDUE")).not.toBeInTheDocument();

    expect(within(screen.getByTestId("task-card-T-002")).getByText(/Late:/)).toBeInTheDocument();
    expect(within(screen.getByTestId("task-card-T-003")).queryByText(/Late:/)).not.toBeInTheDocument();
  });

  it("opens the editor from the card's Edit button", async () => {
    const onOpen = vi.fn();
    const { TaskKanbanBoard } = await import("@/components/tasks/TaskKanbanBoard");
    render(<TaskKanbanBoard tasks={[task()]} savingId={null} onOpen={onOpen} onMove={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit T-001" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
