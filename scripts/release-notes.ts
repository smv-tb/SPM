// Usage: yarn tsx scripts/release-notes.ts <x.y.z>
// Prints the GitHub Release body for vX.Y.Z as Markdown: the highlights from
// src/lib/releases.ts, then the migrations added since the previous tag.
// Run by .github/workflows/release.yml; also handy to preview the notes locally.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { RELEASES } from "@/lib/releases";
import { compareVersions } from "@/lib/version";

const version = process.argv[2] ?? "";
const fail = (m: string): never => {
  console.error(`✖ ${m}`);
  process.exit(1);
};
const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" }).trim();

if (!/^\d+\.\d+\.\d+$/.test(version)) fail("Give the version as x.y.z");
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
if (pkg.version !== version) fail(`package.json says ${pkg.version}, not ${version}`);
const release = RELEASES.find((r) => r.version === version) ?? fail(`No notes for ${version} in src/lib/releases.ts`);

// The newest release tag older than this one.
const previous = git("tag", "--list", "v*.*.*")
  .split("\n")
  .map((t) => t.slice(1))
  .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && compareVersions(v, version) < 0)
  .sort(compareVersions)
  .at(-1);

const lines = release.highlights.map((h) => `- ${h}`);

if (previous) {
  const migrations = git(
    "diff", "--name-only", "--diff-filter=A", `v${previous}`, "HEAD", "--", "prisma/migrations",
  )
    .split("\n")
    .filter((f) => f.endsWith("/migration.sql"))
    .map((f) => f.split("/").at(-2))
    .sort();
  lines.push("");
  if (migrations.length === 0) {
    lines.push(`No new migrations since v${previous}.`);
  } else {
    const n = migrations.length === 1 ? "One new migration" : `${migrations.length} new migrations`;
    lines.push(`${n} since v${previous}: ${migrations.map((m) => `\`${m}\``).join(", ")}.`);
    lines.push("", "Take a backup before deploying; `./deploy.sh` applies them.");
  }
}

console.log(lines.join("\n"));
