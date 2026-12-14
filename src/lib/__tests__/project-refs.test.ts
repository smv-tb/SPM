import { beforeEach, describe, expect, it, vi } from "vitest";

/** Which project each record belongs to. */
const rows: Record<string, Record<string, string>> = {
  phase: { ph1: "A", ph2: "B" },
  milestone: { m1: "A", m2: "B" },
  task: { t1: "A", t2: "B" },
  resource: { r1: "A", r2: "B" },
  tag: { g1: "A", g2: "B" },
};
const model = (name: string) => ({
  count: async ({ where }: { where: { id: { in: string[] }; projectId: string } }) =>
    where.id.in.filter((id) => rows[name]?.[id] === where.projectId).length,
});
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_t, name: string) => model(name) }),
}));

const { requireSameProject, requireRecordInProject } = await import("@/lib/project-refs");

describe("references stay inside one project", () => {
  beforeEach(() => vi.clearAllMocks());

  it("allows records of the same project, and empty or repeated ids", async () => {
    await expect(
      requireSameProject("A", { projectId: "A", phaseId: "ph1", milestoneIds: ["m1", "m1", null, undefined], resourceId: "r1", tagIds: ["g1"] })
    ).resolves.toBeUndefined();
    await expect(requireSameProject("A", { resourceId: null, tagIds: [] })).resolves.toBeUndefined();
  });

  it.each([
    ["another project id", { projectId: "B" }],
    ["its phase", { phaseId: "ph2" }],
    ["its milestone among good ones", { milestoneIds: ["m1", "m2"] }],
    ["its resource", { resourceId: "r2" }],
    ["its tag", { tagIds: ["g2"] }],
    ["a record that does not exist", { resourceId: "nope" }],
  ])("refuses %s with a 404", async (_label, refs) => {
    await expect(requireSameProject("A", refs)).rejects.toMatchObject({ status: 404 });
  });

  it("checks the record a custom field value is attached to", async () => {
    await expect(requireRecordInProject("A", "TASK", "t1")).resolves.toBeUndefined();
    await expect(requireRecordInProject("A", "TASK", "t2")).rejects.toMatchObject({ status: 404 });
    await expect(requireRecordInProject("A", "PROJECT", "A")).resolves.toBeUndefined();
    await expect(requireRecordInProject("A", "PROJECT", "B")).rejects.toMatchObject({ status: 404 });
  });
});
