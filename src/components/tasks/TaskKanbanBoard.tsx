"use client";

import { useMemo, useState } from "react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDroppable,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { calendarDateKey } from "@/lib/accounting/dates";
import { boardColumns, isBoardStatus, type BoardColumn, type BoardStatus } from "@/app/(app)/tasks/board-helpers";
import { TaskKanbanCard } from "./TaskKanbanCard";

interface Props {
  /** Already filtered and sorted by the Tasks page; the board keeps that order. */
  tasks: any[];
  savingId: string | null;
  onOpen: (task: any) => void;
  onMove: (task: any, to: BoardStatus) => void;
}

export function TaskKanbanBoard({ tasks, savingId, onOpen, onMove }: Props) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const todayKey = calendarDateKey();

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const columns = useMemo(() => boardColumns(tasks), [tasks]);
  const activeTask = activeId ? tasks.find(t => t.id === activeId) ?? null : null;

  function handleDragEnd(event: DragEndEvent) {
    setActiveId(null);
    const { active, over } = event;
    if (!over || !isBoardStatus(over.id)) return;
    const task = tasks.find(t => t.id === active.id);
    if (task && task.status !== over.id) onMove(task, over.id);
  }

  return (
    <DndContext
      sensors={sensors}
      onDragStart={(e: DragStartEvent) => setActiveId(String(e.active.id))}
      onDragEnd={handleDragEnd}
      onDragCancel={() => setActiveId(null)}
      accessibility={{
        announcements: {
          onDragStart: ({ active }) => `Picked up ${labelOf(tasks, active.id)}.`,
          onDragOver: ({ active, over }) =>
            over ? `${labelOf(tasks, active.id)} is over ${columnLabel(columns, over.id)}.` : `${labelOf(tasks, active.id)} is not over a column.`,
          onDragEnd: ({ active, over }) =>
            over ? `${labelOf(tasks, active.id)} moved to ${columnLabel(columns, over.id)}.` : `${labelOf(tasks, active.id)} was dropped. Status unchanged.`,
          onDragCancel: ({ active }) => `Move cancelled. ${labelOf(tasks, active.id)} keeps its status.`,
        },
      }}
    >
      {/* `relative` so absolutely positioned children (the sr-only "Late:"
          labels) are clipped by this scroller instead of widening the page. */}
      <div className="relative flex gap-4 overflow-x-auto pb-4" role="list" aria-label="Task board">
        {columns.map(col => (
          <TaskKanbanColumn
            key={col.status}
            column={col}
            todayKey={todayKey}
            savingId={savingId}
            onOpen={onOpen}
          />
        ))}
      </div>
      <DragOverlay>
        {activeTask ? <TaskKanbanCard task={activeTask} todayKey={todayKey} onOpen={() => {}} overlay /> : null}
      </DragOverlay>
    </DndContext>
  );
}

function labelOf(tasks: any[], id: string | number): string {
  const t = tasks.find(x => x.id === id);
  return t ? `task ${t.code}` : "task";
}

function columnLabel(columns: BoardColumn<unknown>[], id: string | number): string {
  return columns.find(c => c.status === id)?.label ?? String(id);
}

function TaskKanbanColumn({
  column,
  todayKey,
  savingId,
  onOpen,
}: {
  column: BoardColumn<any>;
  todayKey: string;
  savingId: string | null;
  onOpen: (task: any) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: column.status });
  const legacy = column.status === "OVERDUE";

  return (
    <section
      ref={setNodeRef}
      role="listitem"
      aria-label={`${column.label}, ${column.tasks.length} task${column.tasks.length === 1 ? "" : "s"}`}
      data-testid={`board-column-${column.status}`}
      className={`flex-shrink-0 w-72 rounded-xl border p-3 flex flex-col gap-2 min-h-[220px] transition-colors ${
        isOver ? "border-primary bg-primary/5" : "border-border bg-surface-container-low/40"
      } ${column.status === "DONE" ? "opacity-90" : ""}`}
    >
      <div className="flex items-center justify-between px-1">
        <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{column.label}</h3>
        <span className="text-xs text-muted-foreground tabular-nums">{column.tasks.length}</span>
      </div>
      {legacy && (
        <p className="px-1 text-xs text-muted-foreground">
          Imported status. Move these to where the work really is.
        </p>
      )}
      <div className="space-y-2">
        {column.tasks.map(task => (
          <TaskKanbanCard
            key={task.id}
            task={task}
            todayKey={todayKey}
            saving={savingId === task.id}
            onOpen={() => onOpen(task)}
          />
        ))}
      </div>
    </section>
  );
}
