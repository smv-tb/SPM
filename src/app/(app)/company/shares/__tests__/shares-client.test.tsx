import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { SharesClient } from "../shares-client";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/company/shares",
}));

/**
 * A blank required box must be caught on the screen and name the field: the
 * server's own refusal for an empty string is just "Too small", and a grey
 * placeholder in the box looks exactly like something already typed.
 */

const props = {
  asAt: "2026-12-17",
  today: "2026-12-17",
  register: { statement: { classes: [], totalShares: 0, totalNominalPence: 0, totalUnpaidPence: 0 }, members: [] },
  classes: [],
  members: [],
  events: [],
  eventCount: 0,
  banks: [],
  canEdit: true,
};

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
  vi.stubGlobal("fetch", fetchMock);
});

function openClassDialog() {
  render(<SharesClient {...props} />);
  fireEvent.click(screen.getByRole("tab", { name: "Share classes" }));
  fireEvent.click(screen.getByRole("button", { name: /Add class/ }));
}

describe("share class dialog", () => {
  it("says Rights is required, and sends nothing, when only the placeholder is showing", () => {
    openClassDialog();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ordinary" } });
    fireEvent.change(screen.getByLabelText(/Nominal value/), { target: { value: "0.0001" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Rights is required.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists every blank field", () => {
    openClassDialog();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Name, Nominal value and Rights are required.");
  });

  it("treats spaces as blank", () => {
    openClassDialog();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ordinary" } });
    fireEvent.change(screen.getByLabelText(/Nominal value/), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Rights"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Rights is required.");
  });

  it("saves once everything is filled in", async () => {
    openClassDialog();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ordinary" } });
    fireEvent.change(screen.getByLabelText(/Nominal value/), { target: { value: "0.0001" } });
    fireEvent.change(screen.getByLabelText("Rights"), { target: { value: "Voting, dividend and capital rights" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/company/share-classes");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      name: "Ordinary", nominalValue: "0.0001", rights: "Voting, dividend and capital rights",
    });
  });

  it("names the field when the server refuses with field errors", async () => {
    fetchMock.mockResolvedValue({
      ok: false, status: 400,
      json: async () => ({ error: "Invalid request data", details: { fieldErrors: { nominalValue: ["Use pounds with up to 6 decimal places, e.g. 0.0001"] } } }),
    });
    openClassDialog();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ordinary" } });
    fireEvent.change(screen.getByLabelText(/Nominal value/), { target: { value: "abc" } });
    fireEvent.change(screen.getByLabelText("Rights"), { target: { value: "Voting" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nominal value: Use pounds with up to 6 decimal places");
  });
});

describe("member dialog", () => {
  it("asks for the service address by name", () => {
    render(<SharesClient {...props} />);
    fireEvent.click(screen.getByRole("tab", { name: "Members" }));
    fireEvent.click(screen.getByRole("button", { name: /Add member/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "A Person" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Service address is required.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("subdivision", () => {
  const cls = { id: "c1", name: "Ordinary", currency: "GBP", nominalValue: "1", rights: "Votes", archived: false };
  const member = { id: "m1", kind: "INDIVIDUAL", name: "Alice Example", address: "1 High Street", archived: false };
  const recorded = {
    id: "e2", seq: "2", kind: "SUBDIVISION", date: "2026-02-28", classId: "c1", memberId: null, fromMemberId: null, toMemberId: null,
    shares: 100, sharesBefore: 1, nominalBefore: "1", nominalAfter: "0.01", pricePerShare: null, unpaidPerShare: null,
    consideration: null, considerationNote: null, authority: "Written resolution 1", journalId: null,
  };
  const openForm = (over = {}) => {
    render(<SharesClient {...props} classes={[cls]} members={[member]} {...over} />);
    fireEvent.click(screen.getByRole("button", { name: /Allot shares/ }));
  };
  const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it("asks for both sides and no member, and sends only those", async () => {
    openForm();
    type("What happened", "SUBDIVISION");
    expect(screen.queryByLabelText("Allotted to")).toBeNull();
    expect(screen.queryByLabelText("Shares held by")).toBeNull();
    expect(screen.queryByLabelText("Number of shares")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Record" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Shares before, Shares after, Nominal value after and Authority are required.");
    expect(fetchMock).not.toHaveBeenCalled();

    type("Date", "2026-02-28");
    type("Shares before", "1");
    type("Shares after", "100");
    type(/Nominal value after/, "0.01");
    type("Authority", "Written resolution 1");
    fireEvent.click(screen.getByRole("button", { name: "Record" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/company/share-events");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      kind: "SUBDIVISION", date: "2026-02-28", classId: "c1", sharesBefore: 1, nominalBefore: "1",
      sharesAfter: 100, nominalAfter: "0.01", authority: "Written resolution 1",
    });
  });

  it("shows in the history with both sides", () => {
    render(<SharesClient {...props} classes={[cls]} members={[member]} events={[recorded]} eventCount={1} />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByText("Subdivision")).toBeInTheDocument();
    expect(screen.getByText("All holders")).toBeInTheDocument();
    expect(screen.getByText("1 → 100")).toBeInTheDocument();
    expect(screen.getByText(/nominal £1 → £0.01 a share/)).toBeInTheDocument();
  });

  it("previews a backdated allotment at the nominal value of its day", () => {
    openForm({ classes: [{ ...cls, nominalValue: "0.01" }], subdivisions: [recorded], banks: [{ id: "b1", code: "1200", name: "Bank" }] });
    type("Number of shares", "1");
    type(/Issue price per share/, "1");
    type("Date", "2025-01-01");
    expect(screen.getByText(/Credit share capital/)).toHaveTextContent("Credit share capital £1.00.");
    type("Date", "2026-03-01");
    expect(screen.getByText(/Credit share capital/)).toHaveTextContent("Credit share capital £0.01 and share premium £0.99.");
  });
});
