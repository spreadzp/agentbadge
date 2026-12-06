import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("package dependency boundary", () => {
  it("never imports AgentBadge application internals", () => {
    const src = join(__dirname, "..", "src");
    const offenders = sourceFiles(src).filter((file) => {
      const text = readFileSync(file, "utf8");
      return text.includes("@agentbadge/") || text.includes("src/server/");
    });
    expect(offenders).toEqual([]);
  });
});
