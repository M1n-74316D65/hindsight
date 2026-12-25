import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionCache, sessionCacheFile, writeSessionCache } from "./session-cache";

const reader = vi.hoisted(() => ({ readId: vi.fn() }));
vi.mock("./transcript-vibe", () => ({ readVibeCompactionId: reader.readId }));

import { pollVibeCompaction, vibeCompactionMarkFile } from "./vibe-compaction";

const SESSION = "vibe-compaction-session";
let root: string;
let diagFile: string;

function diagnosticEvents(): Record<string, unknown>[] {
  if (!existsSync(diagFile)) return [];
  return readFileSync(diagFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-compaction-test-"));
  vi.stubEnv("TMPDIR", root);
  vi.stubEnv("TMP", root);
  vi.stubEnv("TEMP", root);
  diagFile = join(root, "diag.jsonl");
  vi.stubEnv("HINDSIGHT_DIAG_FILE", diagFile);
  reader.readId.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("Vibe compaction polling", () => {
  it("resets once per completed checkpoint and keeps its mark outside the session cache", () => {
    const cache = sessionCacheFile("vibe", SESSION);
    const mark = vibeCompactionMarkFile(SESSION);
    reader.readId.mockReturnValue("checkpoint-a");
    writeSessionCache(cache, { turns: 2, reflectAnswer: "cached" });

    pollVibeCompaction(SESSION, "/store");
    expect(reader.readId).toHaveBeenCalledWith("/store");
    expect(existsSync(cache)).toBe(false);
    expect(readFileSync(mark, "utf8")).toBe("checkpoint-a");
    expect(diagnosticEvents().filter((event) => event.event === "session_compacted")).toHaveLength(
      1
    );

    writeSessionCache(cache, { turns: 3 });
    pollVibeCompaction(SESSION, "/store");
    expect(readSessionCache(cache).turns).toBe(3);
    expect(readFileSync(mark, "utf8")).toBe("checkpoint-a");
    expect(diagnosticEvents().filter((event) => event.event === "session_compacted")).toHaveLength(
      1
    );

    // In-progress, failed, unreadable, and not-yet-compacted stores all produce no new id.
    reader.readId.mockReturnValue(undefined);
    writeSessionCache(cache, { turns: 4 });
    pollVibeCompaction(SESSION, "/store");
    expect(readSessionCache(cache).turns).toBe(4);
    expect(diagnosticEvents().filter((event) => event.event === "session_compacted")).toHaveLength(
      1
    );

    reader.readId.mockReturnValue("checkpoint-b");
    pollVibeCompaction(SESSION, "/store");
    expect(existsSync(cache)).toBe(false);
    expect(readFileSync(mark, "utf8")).toBe("checkpoint-b");
    expect(diagnosticEvents().filter((event) => event.event === "session_compacted")).toHaveLength(
      2
    );

    writeSessionCache(cache, { turns: 5 });
    pollVibeCompaction(SESSION, "/store");
    expect(readSessionCache(cache).turns).toBe(5);
    expect(diagnosticEvents().filter((event) => event.event === "session_compacted")).toHaveLength(
      2
    );
  });

  it("fails open on reader errors and missing identifiers", () => {
    const cache = sessionCacheFile("vibe", SESSION);
    writeSessionCache(cache, { turns: 7 });
    reader.readId.mockImplementation(() => {
      throw new Error("read failed");
    });

    expect(() => pollVibeCompaction(SESSION, "/store")).not.toThrow();
    expect(readSessionCache(cache).turns).toBe(7);
    expect(diagnosticEvents()).toContainEqual(
      expect.objectContaining({ harness: "vibe", event: "compaction_poll_failed" })
    );

    reader.readId.mockClear();
    pollVibeCompaction(undefined, "/store");
    pollVibeCompaction(SESSION, undefined);
    expect(reader.readId).not.toHaveBeenCalled();
    expect(readSessionCache(cache).turns).toBe(7);
  });
});
