import { describe, expect, it } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { FilterMenu, FilterSearch } from "../filter-bar";

const options = [
  { value: "BACKLOG", label: "Backlog", count: 2 },
  { value: "DONE", label: "Done", count: 0 },
];

function Harness({ single, required, initial = [] }: { single?: boolean; required?: boolean; initial?: string[] }) {
  const [selected, setSelected] = useState<string[]>(initial);
  return (
    <>
      <FilterMenu label="Status" options={options} selected={selected} onChange={setSelected} single={single} required={required} />
      <output data-testid="value">{selected.join(",")}</output>
    </>
  );
}

const value = () => screen.getByTestId("value").textContent;

describe("FilterMenu", () => {
  it("opens a menu of options with counts and toggles several values", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Filter by status" }));
    expect(screen.getByRole("menuitemcheckbox", { name: /Backlog/ })).toHaveTextContent("2");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Backlog/ }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Done/ }));
    expect(value()).toBe("BACKLOG,DONE");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Backlog/ }));
    expect(value()).toBe("DONE");
  });

  it("shows what is selected on the pill and can be removed in one click", () => {
    render(<Harness initial={["DONE"]} />);
    expect(screen.getByRole("button", { name: "Status: Done. Change filter" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove status filter" }));
    expect(value()).toBe("");
    expect(screen.getByRole("button", { name: "Filter by status" })).toBeInTheDocument();
  });

  it("single mode replaces the value and closes", () => {
    render(<Harness single initial={["BACKLOG"]} />);
    fireEvent.click(screen.getByRole("button", { name: /Change filter/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Done/ }));
    expect(value()).toBe("DONE");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("required mode can't be emptied and has no remove button", () => {
    render(<Harness required initial={["BACKLOG"]} />);
    expect(screen.queryByRole("button", { name: /Remove/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Status: Backlog. Change" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Backlog/ }));
    expect(value()).toBe("BACKLOG");
  });
});

describe("FilterSearch", () => {
  it("clears with the × button or Escape", () => {
    function S() {
      const [q, setQ] = useState("rig");
      return <FilterSearch label="Search tasks" value={q} onChange={setQ} />;
    }
    render(<S />);
    const box = screen.getByLabelText("Search tasks") as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(box.value).toBe("");
    fireEvent.change(box, { target: { value: "abc" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box.value).toBe("");
  });
});
