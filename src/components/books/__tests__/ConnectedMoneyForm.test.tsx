import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ConnectedMoneyForm } from "../ConnectedMoneyForm";

const companies = [
  { id: "sub", name: "Acme Overseas Ltd", relationship: "SUBSIDIARY" as const, loanCurrency: "GBP" },
  { id: "sis", name: "Bolt Ltd", relationship: "COMMON_OWNER" as const, loanCurrency: "GBP" },
];
const line = { id: "l1", amount: -100_000, description: "ACME", connectedCompany: { id: "sub" } };

function show(props: Partial<React.ComponentProps<typeof ConnectedMoneyForm>> = {}) {
  const onSubmit = vi.fn();
  render(
    <ConnectedMoneyForm line={line} currency="GBP" companies={companies} rate={null} busy={false} onSubmit={onSubmit} onCancel={vi.fn()} {...props} />
  );
  return { onSubmit, record: () => screen.getByRole("button", { name: "Record and match" }) as HTMLButtonElement };
}

describe("ConnectedMoneyForm", () => {
  it("fills in the company the line names, but never what the money was", () => {
    const { onSubmit, record } = show();
    expect((screen.getByLabelText("Paid to") as HTMLSelectElement).value).toBe("sub");
    expect(screen.getAllByRole("radio").some((r) => (r as HTMLInputElement).checked)).toBe(false);
    expect(record().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/A loan to them/));
    fireEvent.click(record());
    expect(onSubmit).toHaveBeenCalledWith({ companyId: "sub", kind: "LOAN_GIVEN", memo: null });
  });

  it("drops the choice when the company changes, and offers no shares in one we do not own", () => {
    const { record } = show();
    fireEvent.click(screen.getByLabelText(/Buying shares/));
    fireEvent.change(screen.getByLabelText("Paid to"), { target: { value: "sis" } });
    expect(screen.queryByLabelText(/Buying shares/)).toBeNull();
    expect(record().disabled).toBe(true);
  });

  it("needs a rate and its source on a foreign account", () => {
    const { onSubmit, record } = show({ currency: "NGN" });
    fireEvent.click(screen.getByLabelText(/A loan to them/));
    expect(record().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("NGN per £1"), { target: { value: "2000" } });
    fireEvent.change(screen.getByLabelText("Where the rate came from"), { target: { value: "Bank" } });
    expect(screen.getByRole("status").textContent).toContain("£0.50");
    fireEvent.click(record());
    expect(onSubmit).toHaveBeenCalledWith({ companyId: "sub", kind: "LOAN_GIVEN", memo: null, exchangeRate: "2000", rateSource: "Bank" });
  });

  it("asks how much of a loan agreed in another currency it was, but not for shares", () => {
    const abroad = companies.map((c) => ({ ...c, loanCurrency: "NGN" }));
    const { onSubmit, record } = show({ companies: abroad });
    fireEvent.click(screen.getByLabelText(/Buying shares/));
    expect(screen.queryByLabelText(/NGN/)).toBeNull();
    expect(record().disabled).toBe(false);
    fireEvent.click(screen.getByLabelText(/A loan to them/));
    expect(record().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Amount of the loan (NGN)"), { target: { value: "2000000" } });
    expect(screen.getByRole("status").textContent).toContain("£1,000.00");
    fireEvent.click(record());
    expect(onSubmit).toHaveBeenCalledWith({ companyId: "sub", kind: "LOAN_GIVEN", memo: null, loanAmount: "2000000" });
  });

  it("does not ask when the account is already in the loan's currency", () => {
    show({ companies: companies.map((c) => ({ ...c, loanCurrency: "NGN" })), currency: "NGN" });
    fireEvent.click(screen.getByLabelText(/A loan to them/));
    expect(screen.queryByLabelText("Amount of the loan (NGN)")).toBeNull();
  });
});
