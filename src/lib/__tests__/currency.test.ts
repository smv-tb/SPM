import { describe, it, expect } from "vitest";
import {
  formatMoney,
  formatPlain,
  formatRate,
  fromRate,
  isForeignCurrency,
  rateBetween,
  stripCurrency,
  toRate,
  toSterling,
} from "@/lib/currency";
import { MoneyError } from "@/lib/money";

describe("toRate / fromRate", () => {
  it("reads rates exactly and writes them back", () => {
    for (const text of ["2000", "1.27", "0.000001", "2045.123456", "999999999.999999"]) {
      expect(fromRate(toRate(text))).toBe(text);
    }
    expect(toRate("1.2700000")).toBe(1_270_000);
    expect(toRate(1.27)).toBe(1_270_000);
    expect(toRate({ toFixed: () => "2000" })).toBe(2_000_000_000);
  });

  it("refuses anything it would have to guess or round", () => {
    for (const bad of ["", "0", "0.000000", "-1", "2,000", "₦2000", "1e3", "1.2345678", "1000000000"]) {
      expect(() => toRate(bad), bad).toThrow(MoneyError);
    }
  });
});

describe("toSterling", () => {
  it("divides by units per pound", () => {
    expect(toSterling(100_000_000, toRate("2000"))).toBe(50_000); // ₦1,000,000 → £500.00
    expect(toSterling(100_000_000, toRate("2100"))).toBe(47_619); // £476.19
    expect(toSterling(12_700, toRate("1.27"))).toBe(10_000);
  });

  it("rounds half away from zero, the same both ways", () => {
    expect(toSterling(1, toRate("2"))).toBe(1);
    expect(toSterling(-1, toRate("2"))).toBe(-1);
    expect(toSterling(1, toRate("2.000001"))).toBe(0);
    expect(Object.is(toSterling(-1, toRate("2000")), 0)).toBe(true);
  });

  it("stays exact where a float product would not", () => {
    // 9,007,199,254,740,991 minor units at 1:1 is itself.
    expect(toSterling(Number.MAX_SAFE_INTEGER, toRate("1"))).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => toSterling(Number.MAX_SAFE_INTEGER, toRate("0.5"))).toThrow(MoneyError);
    expect(() => toSterling(1.5, toRate("1"))).toThrow(MoneyError);
    expect(() => toSterling(1, 0)).toThrow(MoneyError);
  });
});

describe("formatting", () => {
  it("shows the currency's own sign", () => {
    expect(formatMoney(100_000_000, "NGN")).toBe("₦1,000,000.00");
    expect(formatMoney(-2_500, "USD")).toBe("-US$25.00");
    expect(formatMoney(5, "EUR")).toBe("€0.05");
    expect(formatRate(toRate("2000"), "NGN")).toBe("₦2,000 per £1");
    expect(formatRate(toRate("1.2734"), "USD")).toBe("US$1.2734 per £1");
  });

  it("knows which currencies are foreign", () => {
    expect(isForeignCurrency("NGN")).toBe(true);
    expect(isForeignCurrency("GBP")).toBe(false);
    expect(isForeignCurrency("JPY")).toBe(false);
  });
});

describe("rateBetween", () => {
  it("gives the rate two real amounts make", () => {
    expect(rateBetween(200_000_000, 100_000)).toBe(toRate("2000"));
    expect(fromRate(rateBetween(200_000_000, 98_039))).toBe("2040.004488");
  });

  it("explains the amounts it came from to within its own rounding", () => {
    for (const [units, pounds] of [[127_000_013, 100_000_000], [33_333_333, 9_999_999], [1, 3], [500_000_000_000, 243_902_439]]) {
      const rate = rateBetween(units, pounds);
      expect(Math.abs(toSterling(units, rate) - pounds)).toBeLessThanOrEqual(1 + Math.floor(pounds / (2 * rate)));
    }
  });

  it("refuses nothing, and a rate too extreme to hold", () => {
    expect(() => rateBetween(0, 1)).toThrow(MoneyError);
    expect(() => rateBetween(1, 0)).toThrow(MoneyError);
    expect(() => rateBetween(1, 10_000_000_000)).toThrow(MoneyError);
    expect(() => rateBetween(100_000_000_000_000, 1)).toThrow(MoneyError);
  });
});

describe("stripCurrency", () => {
  it("takes the account's own mark off", () => {
    expect(stripCurrency("₦1,000.00", "NGN")).toBe("1,000.00");
    expect(stripCurrency("-NGN 5", "NGN")).toBe("-5");
    expect(stripCurrency("$5", "USD")).toBe("5");
    expect(stripCurrency("US$5", "USD")).toBe("5");
    expect(stripCurrency("£ 5", "GBP")).toBe("5");
  });

  it("leaves any other currency's there to be refused", () => {
    expect(stripCurrency("£5", "NGN")).toBe("£5");
    expect(stripCurrency("₦5", "GBP")).toBe("₦5");
    expect(stripCurrency("GBP 5", "GBP")).toBe("GBP 5");
  });
});

it("formats without a sign where a heading names the currency", () => {
  expect(formatPlain(-100_000_000)).toBe("-1,000,000.00");
});
