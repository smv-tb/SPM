import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TransferForm } from "../TransferForm";

const accounts = [
  {
    bankAccountId: "ngn",
    name: "Naira account",
    currency: "NGN",
    lines: [
      { id: "far", date: "2026-07-30", amount: 100_000_000, description: "LATER" },
      { id: "near", date: "2026-07-03", amount: 200_000_000, description: "TRANSFER IN" },
      { id: "out", date: "2026-07-02", amount: -100, description: "CHARGE" },
    ],
  },
];
const line = { id: "l1", date: "2026-07-02", amount: -100_000 };

function show(props: Partial<React.ComponentProps<typeof TransferForm>> = {}) {
  const onSubmit = vi.fn();
  render(<TransferForm line={line} currency="GBP" accounts={accounts} busy={false} onSubmit={onSubmit} onCancel={vi.fn()} {...props} />);
  return { onSubmit, record: () => screen.getByRole("button", { name: "Record transfer and match" }) };
}

describe("TransferForm", () => {
  it("offers only lines going the other way, nearest first", () => {
    show();
    const options = screen.getByLabelText("On that statement").querySelectorAll("option");
    expect([...options].map((o) => o.value)).toEqual(["", "near", "far", "typed"]);
  });

  it("shows the rate before posting, and sends the line", () => {
    const { onSubmit, record } = show();
    expect((record() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("On that statement"), { target: { value: "near" } });
    expect(screen.getByRole("status").textContent).toContain("£1,000.00 for ₦2,000,000.00, which is ₦2,000 per £1");
    fireEvent.click(record());
    expect(onSubmit).toHaveBeenCalledWith({ otherBankAccountId: "ngn", otherStatementLineId: "near", otherAmount: null });
  });

  it("takes the amount when that statement is not in yet, from either side", () => {
    const { onSubmit, record } = show({
      line: { ...line, amount: 200_000_000 },
      currency: "NGN",
      accounts: [{ bankAccountId: "uk", name: "Sterling", currency: "GBP", lines: [] }],
    });
    fireEvent.change(screen.getByLabelText("Amount that was sent (GBP)"), { target: { value: "-5" } });
    expect((record() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Amount that was sent (GBP)"), { target: { value: "1000" } });
    expect(screen.getByRole("status").textContent).toContain("₦2,000 per £1");
    fireEvent.click(record());
    expect(onSubmit).toHaveBeenCalledWith({ otherBankAccountId: "uk", otherStatementLineId: null, otherAmount: "1000" });
  });
});
