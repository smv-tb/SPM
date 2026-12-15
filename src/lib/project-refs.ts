import { prisma } from "@/lib/prisma";
import { ProjectAccessError } from "@/lib/project-membership";

/**
 * Every id a request names must belong to the project being written.
 *
 * `requireProjectAccess` answers "may this user write here?"; it says nothing
 * about the *other* records named in the body. Without this, a member of one
 * project can link, or read the names of, another project's records. A record
 * that is missing and one in another project get the same 404.
 */
export interface ProjectRefs {
  phaseId?: string | null;
  milestoneIds?: (string | null | undefined)[];
  resourceId?: string | null;
  tagIds?: string[] | null;
  /** A `projectId` sent in an update: records do not move between projects. */
  projectId?: string | null;
}

export type RecordModule = "PROJECT" | "PHASE" | "MILESTONE" | "TASK" | "RESOURCE" | "FUNDING_RECORD" | "LIVING_LAB";

const COUNT: Record<Exclude<RecordModule, "PROJECT"> | "TAG", (ids: string[], projectId: string) => Promise<number>> = {
  PHASE: (ids, projectId) => prisma.phase.count({ where: { id: { in: ids }, projectId } }),
  MILESTONE: (ids, projectId) => prisma.milestone.count({ where: { id: { in: ids }, projectId } }),
  TASK: (ids, projectId) => prisma.task.count({ where: { id: { in: ids }, projectId } }),
  RESOURCE: (ids, projectId) => prisma.resource.count({ where: { id: { in: ids }, projectId } }),
  FUNDING_RECORD: (ids, projectId) => prisma.fundingRecord.count({ where: { id: { in: ids }, projectId } }),
  LIVING_LAB: (ids, projectId) => prisma.livingLab.count({ where: { id: { in: ids }, projectId } }),
  TAG: (ids, projectId) => prisma.tag.count({ where: { id: { in: ids }, projectId } }),
};

async function assertAll(kind: keyof typeof COUNT, projectId: string, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return;
  if ((await COUNT[kind](wanted, projectId)) !== wanted.length) throw new ProjectAccessError("not_member", projectId);
}

export async function requireSameProject(projectId: string, refs: ProjectRefs): Promise<void> {
  if (refs.projectId && refs.projectId !== projectId) throw new ProjectAccessError("not_member", refs.projectId);
  await assertAll("PHASE", projectId, [refs.phaseId]);
  await assertAll("MILESTONE", projectId, refs.milestoneIds ?? []);
  await assertAll("RESOURCE", projectId, [refs.resourceId]);
  await assertAll("TAG", projectId, refs.tagIds ?? []);
}

/** The record a custom field value is attached to. */
export async function requireRecordInProject(projectId: string, module: RecordModule, id: string): Promise<void> {
  if (module !== "PROJECT") return assertAll(module, projectId, [id]);
  if (id !== projectId) throw new ProjectAccessError("not_member", id);
}
