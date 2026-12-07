"use client";

import { useState, useMemo, useDeferredValue } from "react";
import { GanttChart } from "./GanttChart";
import { TaskModal } from "@/components/modals/TaskModal";
import { useRouter } from "next/navigation";
import { clientFetch } from "@/lib/client-fetch";
import { FilterBar, FilterClear, FilterMenu, FilterToggle } from "@/components/ui/filter-bar";
import { countBy, inFilter } from "@/lib/filter-options";

interface GanttClientPageProps {
  tasks: any[];
  milestones: { id: string; code: string; title: string }[];
  resources: { id: string; name: string }[];
  costCategories: { id: string; name: string }[];
  tags: { id: string; name: string; color: string }[];
  projectId: string;
}

export function GanttClientPage({ tasks, milestones, resources, costCategories, tags, projectId }: GanttClientPageProps) {
  const [selectedTask, setSelectedTask] = useState<any | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedMilestones, setSelectedMilestones] = useState<string[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [showRequiredOnly, setShowRequiredOnly] = useState(false);
  const router = useRouter();

  const deferredTasks = useDeferredValue(tasks);

  const handleTaskUpdate = async (taskId: string, start: string, end: string) => {
    // Note: on success, GanttChart keeps its optimistic (dragged) position on screen
    // instead of reverting to this component's `tasks` prop. We deliberately don't call
    // router.refresh() here to avoid re-running 5+ server queries on every drag; the
    // dates already match the server thanks to the PUT below. If the request fails,
    // we rethrow so GanttChart knows to revert the bar to its last saved position.
    try {
      const res = await clientFetch(`/api/tasks/${taskId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startDate: start, dueDate: end }),
      });
      if (!res.ok) throw new Error(`Server responded with ${res.status}`);
    } catch (err) {
      // TODO: Replace with a proper toast notification system
      console.error("Failed to update task dates — drag will revert:", err);
      throw err;
    }
  };

  // The chart colours a bar by its first tag, so that is the tag filtered on.
  const filterOptions = useMemo(() => {
    const byTag = countBy(deferredTasks, (t: any) => t.taskTags?.[0]?.tag?.name);
    const byMilestone = countBy(deferredTasks, (t: any) => t.milestone?.code);
    const colour = new Map(tags.map(t => [t.name, t.color]));
    return {
      milestone: milestones.map(m => ({ value: m.code, label: `${m.code} · ${m.title}`, count: byMilestone.get(m.code) ?? 0 })),
      tag: Array.from(byTag.keys()).sort().map(name => ({ value: name, label: name, color: colour.get(name), count: byTag.get(name) })),
    };
  }, [deferredTasks, milestones, tags]);

  const formattedTasks = useMemo(() => {
    return deferredTasks
      .filter((t: any) => {
        if (!inFilter(selectedMilestones, t.milestone?.code)) return false;
        if (selectedTags.length > 0) {
          const tag = t.taskTags?.[0]?.tag?.name;
          if (!tag || !selectedTags.includes(tag)) return false;
        }
        if (showRequiredOnly && !t.isRequired) return false;
        return true;
      })
      .map((t: any) => ({
        id: t.id,
        name: t.title,
        code: t.code,
        start: typeof t.startDate === "string" ? t.startDate.split("T")[0] : t.startDate.toISOString().split("T")[0],
        end: typeof t.dueDate === "string" ? t.dueDate.split("T")[0] : t.dueDate.toISOString().split("T")[0],
        progress: t.percentDone,
        milestone: t.milestone?.code ?? "",
        tag: t.taskTags?.[0]?.tag?.name ?? null,
        isRequired: t.isRequired ?? false,
      }));
  }, [deferredTasks, selectedMilestones, selectedTags, showRequiredOnly]);

  const handleTaskClick = (task: any) => {
    const fullTask = tasks.find((t) => t.id === task.id);
    if (fullTask) {
      setSelectedTask(fullTask);
      setIsModalOpen(true);
    }
  };

  const handleSaved = () => {
    setIsModalOpen(false);
    router.refresh();
  };

  const hasFilters = selectedMilestones.length > 0 || selectedTags.length > 0 || showRequiredOnly;

  return (
    <>
      <FilterBar aria-label="Filter the timeline" className="mb-4">
        <FilterMenu label="Milestone" options={filterOptions.milestone} selected={selectedMilestones} onChange={setSelectedMilestones} />
        {filterOptions.tag.length > 0 && (
          <FilterMenu label="Tag" options={filterOptions.tag} selected={selectedTags} onChange={setSelectedTags} />
        )}
        <FilterToggle label="Required only" pressed={showRequiredOnly} onChange={setShowRequiredOnly} />
        <FilterClear
          show={hasFilters}
          onClear={() => {
            setSelectedMilestones([]);
            setSelectedTags([]);
            setShowRequiredOnly(false);
          }}
        />
      </FilterBar>

      <GanttChart tasks={formattedTasks} onTaskClick={handleTaskClick} onTaskUpdate={handleTaskUpdate} />
      <TaskModal
        open={isModalOpen}
        onOpenChange={setIsModalOpen}
        task={selectedTask}
        milestones={milestones}
        resources={resources}
        costCategories={costCategories}
        tags={tags}
        projectId={projectId}
        onSaved={handleSaved}
      />
    </>
  );
}