import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { httpUrl } from "../_helpers";
import { fundingSchema } from "../funding";
import { projectUpdateSchema } from "../project";
import { userSchema } from "../user";

describe("httpUrl", () => {
  it.each(["https://funder.example.org/call", "http://example.com", "HTTPS://EXAMPLE.COM/x"])(
    "accepts %s",
    (value) => expect(httpUrl.safeParse(value).success).toBe(true)
  );

  it.each([
    "javascript:alert(document.cookie)",
    "JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "ftp://example.com",
  ])("refuses %s", (value) => expect(httpUrl.safeParse(value).success).toBe(false));
});

describe("URL fields use httpUrl", () => {
  const evil = "javascript:alert(1)";

  it("funding funderUrl", () => {
    const base = {
      fundId: "F1", fundName: "Grant", type: "GRANT", section: "PIPELINE", source: "Funder",
      amount: 1000, projectId: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
    };
    expect(fundingSchema.safeParse({ ...base, funderUrl: "https://funder.example.org" }).success).toBe(true);
    expect(fundingSchema.safeParse({ ...base, funderUrl: evil }).success).toBe(false);
  });

  it("project logoUrl", () => {
    const id = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
    expect(projectUpdateSchema.safeParse({ id, logoUrl: evil }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({ id, logoUrl: "https://cdn.example.com/logo.png" }).success).toBe(true);
  });

  it("user avatarUrl", () => {
    const user = { email: "a@example.com", name: "A" };
    expect(userSchema.safeParse({ ...user, avatarUrl: evil }).success).toBe(false);
  });

  // The cases above name schemas one by one, so a URL field declared inline in a
  // route (POST /api/project once took `javascript:` logos that way, pentest PT-04)
  // went unseen. This scans the source: a bare `.url(` anywhere but _helpers.ts fails.
  it("no URL field anywhere bypasses httpUrl", () => {
    const root = join(process.cwd(), "src");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) return name === "__tests__" || name === "generated" ? [] : files(full);
        return /\.(ts|tsx)$/.test(name) ? [full] : [];
      });
    const offenders = files(root)
      .filter((f) => !f.endsWith(join("schemas", "_helpers.ts")))
      .filter((f) => /\.url\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(root, f));
    expect(offenders, "use httpUrl from src/schemas/_helpers.ts instead of z.string().url()").toEqual([]);
  });
});
