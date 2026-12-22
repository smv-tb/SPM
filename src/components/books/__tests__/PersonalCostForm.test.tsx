import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { PersonalCostForm, sterlingValue } from "../PersonalCostForm";
import type { BooksAccount } from "../JournalForm";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

const accounts: BooksAccount[] = [
  { id: "a-bank", code: "1200", name: "Business bank account", type: "ASSET" },
  { id: "a-soft", code: "6400", name: "Software and subscriptions", type: "EXPENSE" },
];

let posts: { url: string; body: any }[];
let postResponse: { ok: boolean; status: number; body: unknown };

beforeEach(() => {
  posts = [];
  postResponse = { ok: true, status: 201, body: { id: "j1", number: 7 } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "GET") {
        const rate = { currency: "NGN", date: "2026-12-01", rate: "2050", source: "Bank receipt" };
        return { ok: true, status: 200, url: String(url), json: async () => ({ rate }) };
      }
      posts.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return { ...postResponse, url: String(url), json: async () => postResponse.body };
    })
  );
});

const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const post = () => screen.getByRole("button", { name: "Post" });

function renderForm() {
  const onPosted = vi.fn();
  render(<PersonalCostForm accounts={accounts} onPosted={onPosted} onCancel={vi.fn()} />);
  set("Spent on", "a-soft");
  set("Description", "Hosting");
  return { onPosted };
}

describe("PersonalCostForm", () => {
  it("offers only accounts a cost can go to", () => {
    renderForm();
    expect(screen.queryByText(/Business bank account/)).toBeNull();
    expect(screen.getByText(/Software and subscriptions/)).toBeInTheDocument();
  });

  it("offers the last rate with its date, and uses it only when asked", async () => {
    const { onPosted } = renderForm();
    set("Currency", "NGN");
    set("Amount in NGN", "1000000");
    const use = await screen.findByRole("button", { name: "Use this rate" });
    expect((screen.getByLabelText("NGN per £1") as HTMLInputElement).value).toBe("");
    expect(post()).toBeDisabled();

    fireEvent.click(use);
    expect(screen.getByText("£487.80")).toBeInTheDocument();
    fireEvent.click(post());
    await waitFor(() => expect(onPosted).toHaveBeenCalledWith("j1", null));
    expect(posts[0].url).toContain("/api/books/personal-costs");
    expect(posts[0].body).toMatchObject({
      accountId: "a-soft", currency: "NGN", amount: "1000000", exchangeRate: "2050", rateSource: "Bank receipt",
    });
  });

  it("asks for no rate in sterling, and shows a refusal", async () => {
    postResponse = { ok: false, status: 422, body: { error: "Journal cannot be posted", problems: [{ message: "The books are locked" }] } };
    const { onPosted } = renderForm();
    set("Amount in GBP", "12.50");
    expect(screen.queryByLabelText(/per £1/)).toBeNull();
    fireEvent.click(post());
    expect(await screen.findByRole("alert")).toHaveTextContent("Journal cannot be posted — The books are locked");
    expect(posts[0].body).not.toHaveProperty("exchangeRate");
    expect(onPosted).not.toHaveBeenCalled();
  });

  it("has no sterling value until both figures make sense", () => {
    expect(sterlingValue("NGN", "1000", "")).toBeNull();
    expect(sterlingValue("NGN", "1,000", "2000")).toBeNull();
    expect(sterlingValue("GBP", "0", "")).toBeNull();
    expect(sterlingValue("GBP", "5", "")).toBe(500);
  });
});
