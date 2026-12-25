import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const fixtureRoot = fileURLToPath(new URL("./__fixtures__/vibe/", import.meta.url));
const manifestPath = join(fixtureRoot, "manifest.json");

type ContractCase = {
  name: string;
  layout: "generation" | "log";
  fixture: string;
  expect: "turns" | "failure" | "compaction";
  expected?: { turns?: unknown; compactionId?: unknown };
  reason?: string;
};

function readManifest(): { formats: Array<Record<string, unknown>>; cases: ContractCase[] } {
  if (!existsSync(manifestPath)) return { formats: [], cases: [] };
  return JSON.parse(readFileSync(manifestPath, "utf8")) as {
    formats: Array<Record<string, unknown>>;
    cases: ContractCase[];
  };
}

describe("Vibe transcript source contract", () => {
  it("ships a source-derived fixture manifest", () => {
    expect(existsSync(manifestPath), "missing src/core/__fixtures__/vibe/manifest.json").toBe(true);
    const manifest = readManifest();
    expect(manifest.formats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ layout: "generation", storeFormatMinor: 10 }),
        expect.objectContaining({ layout: "log", storeFormatMinor: 12 }),
      ])
    );
  });

  it("covers both layouts and every safety-sensitive normalization case", () => {
    const names = new Set(readManifest().cases.map((testCase) => testCase.name));
    expect([...names].sort()).toEqual(
      expect.arrayContaining([
        "generation-basic",
        "log-basic",
        "unknown-newer",
        "corrupt",
        "provisional",
        "question-answers",
        "parent-copy",
        "compaction",
      ])
    );
  });

  it("declares a CURRENT file and an explicit expected result for every case", () => {
    const cases = readManifest().cases;
    expect(cases.length).toBeGreaterThanOrEqual(8);
    for (const testCase of cases) {
      expect(
        existsSync(join(fixtureRoot, testCase.fixture, "CURRENT")),
        `${testCase.name} has no CURRENT fixture`
      ).toBe(true);
      if (testCase.expect === "failure") {
        expect(testCase.reason, `${testCase.name} has no failure reason`).toBeTruthy();
      } else if (testCase.expect === "turns") {
        expect(
          Array.isArray(testCase.expected?.turns),
          `${testCase.name} has no expected turns`
        ).toBe(true);
      } else {
        expect(
          typeof testCase.expected?.compactionId,
          `${testCase.name} has no expected compaction id`
        ).toBe("string");
      }
    }
  });
});
