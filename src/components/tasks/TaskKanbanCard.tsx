"use client";

import { useDraggable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { Pencil } from "lucide-react";
import { PriorityBadge } from "@/components/ui/badge";
import { formatDate } from "@/lib/utils";
import { ownerOf } from "@/app/(app)/tasks/tasks-helpers";
import { isPastDue } from "@/app/(app)/tasks/board-helpers";

interface Props {
  task: any;
  todayKey: string;
  saving?: boolean;
  onOpen: () => void;
  overlay?: boolean;
}

export function TaskKanbanCard({ task, todayKey, saving, onOpen, overlay }: Props) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: task.id,
    disabled: saving,
  });

  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  const late = isPastDue(task, todayKey);
  const owner = ownerOf(task);
  const tags: { id: string; name: string }[] = task.taskTags?.map((tt: any) => tt.tag) ?? [];

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...listeners}
      {...attributes}
      // dnd-kit's attributes make this a role="button"; Enter/Space start a
      // keyboard drag, so keyboard users open the editor with the Edit button.
      aria-roledescription="Draggable task"
      aria-label={`${task.code} ${task.title}`}
      data-testid={`task-card-${task.code}`}
      onClick={onOpen}
      className={`rounded-lg border border-border bg-card p-3 text-xs cursor-pointer touch-none select-none ${
        isDragging ? "opacity-30" : ""
      } ${saving ? "opacity-60" : ""} ${overlay ? "shadow-[var(--shadow-elevated)] rotate-1" : ""}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground tabular-nums">{task.code}</span>
        <span className="flex items-center gap-1">
          <PriorityBadge priority={task.priority} size="sm" />
          {!overlay && (
            <button
              type="button"
              aria-label={`Edit ${task.code}`}
              title="Edit"
              // Keep keys and clicks here from reaching the card's drag listeners.
              onKeyDown={e => e.stopPropagation()}
              onPointerDown={e => e.stopPropagation()}
              onClick={e => { e.stopPropagation(); onOpen(); }}
              className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Pencil className="w-3.5 h-3.5" aria-hidden />
            </button>
          )}
        </span>
      </div>
      <p className="font-semibold text-sm mt-1 line-clamp-2">{task.title}</p>
      {task.milestone && (
        <p className="text-muted-foreground truncate mt-0.5" title={task.milestone.title}>
          {task.milestone.code} · {task.milestone.title}
        </p>
      )}

      {tags.length > 0 && (
        <div className="flex gap-1 mt-1.5 flex-wrap">
          {tags.map(tag => (
            <span key={tag.id} className="px-1.5 py-0.5 rounded-full bg-secondary text-muted-foreground ring-1 ring-inset ring-input">
              {tag.name}
            </span>
          ))}
        </div>
      )}

      <div className="mt-2 h-1 rounded-full bg-muted overflow-hidden" aria-hidden>
        <div className="h-full bg-primary" style={{ width: `${Math.max(0, Math.min(100, task.percentDone ?? 0))}%` }} />
      </div>

      <div className="flex items-center justify-between gap-2 mt-2">
        <span className="text-muted-foreground truncate">{owner}</span>
        {task.dueDate && (
          <span className={`whitespace-nowrap ${late ? "text-destructive font-semibold" : "text-muted-foreground"}`}>
            {late && <span aria-hidden>▲ </span>}
            {late && <span className="sr-only">Late: </span>}
            {formatDate(task.dueDate)}
          </span>
        )}
      </div>
    </div>
  );
}
