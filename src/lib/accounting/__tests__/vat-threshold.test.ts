import { describe, expect, it } from "vitest";
import { vatThresholdNotice, vatThresholdStatus, vatThresholdWindow, type VatThreshold } from "../vat-threshold";

const at = (turnoverPence: number, booksStart: string | null = null): VatThreshold => ({
  status: vatThresholdStatus(turnoverPence),
  turnoverPence,
  from: "2025-12-18",
  to: "2026-12-17",
  booksStart,
});

describe("VAT registration threshold", () => {
  it("counts the 12 months ending today", () => {
    expect(vatThresholdWindow("2026-12-17")).toEqual({ from: "2025-12-18", to: "2026-12-17" });
    expect(vatThresholdWindow("2026-12-31")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
  });

  it("warns from 80% and is over only past £90,000", () => {
    expect(vatThresholdStatus(7_199_999)).toBe("ok");
    expect(vatThresholdStatus(7_200_000)).toBe("approaching");
    expect(vatThresholdStatus(9_000_000)).toBe("approaching");
    expect(vatThresholdStatus(9_000_001)).toBe("over");
  });

  it("says where it stands, and when the books are too young to tell", () => {
    expect(vatThresholdNotice(at(500_000)).title).toContain("£5,000.00 of £90,000.00");
    expect(vatThresholdNotice(at(8_000_000)).title).toContain("Nearing");
    expect(vatThresholdNotice(at(9_500_000)).title).toContain("Over");
    expect(vatThresholdNotice(at(500_000)).detail).not.toContain("books start");
    expect(vatThresholdNotice(at(500_000, "2026-10-31")).detail).toContain("earlier sales are not counted");
  });
});
