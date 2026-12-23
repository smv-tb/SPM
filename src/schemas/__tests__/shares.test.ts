import { describe, it, expect } from "vitest";
import { shareEventSchema } from "../shares";

const subdivision = {
  kind: "SUBDIVISION", date: "2026-02-28", classId: "c1", sharesBefore: 1, nominalBefore: "1.00",
  sharesAfter: 100, nominalAfter: "0.01", authority: "Written resolution 1",
};
const ok = (body: unknown) => shareEventSchema.safeParse(body).success;

describe("shareEventSchema: subdivision", () => {
  it("accepts the full shape", () => expect(ok(subdivision)).toBe(true));

  it("refuses a member rather than ignoring it", () => {
    for (const field of ["memberId", "fromMemberId", "toMemberId"]) expect(ok({ ...subdivision, [field]: "m1" })).toBe(false);
  });

  it("needs every field", () => {
    for (const field of Object.keys(subdivision)) expect(ok({ ...subdivision, [field]: undefined })).toBe(false);
    expect(ok({ ...subdivision, authority: "  " })).toBe(false);
    expect(ok({ ...subdivision, authority: "x".repeat(501) })).toBe(false);
  });

  it("refuses part shares and more than 6 decimal places", () => {
    expect(ok({ ...subdivision, sharesAfter: 1.5 })).toBe(false);
    expect(ok({ ...subdivision, sharesBefore: 0 })).toBe(false);
    expect(ok({ ...subdivision, nominalAfter: "0.0000001" })).toBe(false);
  });
});
