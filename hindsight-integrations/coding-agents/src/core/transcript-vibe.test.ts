import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const fixtureRoot = fileURLToPath(new URL("./__fixtures__/vibe/", import.meta.url));
const readerPath = fileURLToPath(new URL("./transcript-vibe.ts", import.meta.url));
const moduleSpecifier = "./transcript-vibe";

type Turn = { role: string; content: string };
type ManifestCase = {
  name: string;
  fixture: string;
  expect: "turns" | "failure" | "compaction";
  expected?: { turns?: Turn[]; compactionId?: string };
  reason?: string;
};
type ReaderModule = {
  readVibeTranscript(path: string): Turn[];
  readVibeTranscriptDetailed(
    path: string
  ): { ok: true; turns: Turn[] } | { ok: false; reason: string };
  readVibeCompactionId(path: string | undefined): string | undefined;
};

const manifest = JSON.parse(readFileSync(join(fixtureRoot, "manifest.json"), "utf8")) as {
  cases: ManifestCase[];
};

function testCase(name: string): ManifestCase {
  const found = manifest.cases.find((item) => item.name === name);
  if (!found) throw new Error(`missing fixture case ${name}`);
  return found;
}

function fixture(name: string): string {
  return join(fixtureRoot, testCase(name).fixture);
}

function expectedTurns(name: string): Turn[] {
  return testCase(name).expected?.turns ?? [];
}

async function loadReader(): Promise<ReaderModule> {
  expect(existsSync(readerPath), "missing src/core/transcript-vibe.ts").toBe(true);
  return (await import(moduleSpecifier)) as ReaderModule;
}

// Test-only canonical JSON and journal writer, matching the pinned runtime's wire format.
function canonicalJson(value: unknown): Buffer {
  if (value === null || typeof value !== "object") {
    return Buffer.from(JSON.stringify(value), "utf8");
  }
  if (Array.isArray(value)) {
    return Buffer.concat([
      Buffer.from("["),
      ...value.flatMap((item, index) => [
        ...(index > 0 ? [Buffer.from(",")] : []),
        canonicalJson(item),
      ]),
      Buffer.from("]"),
    ]);
  }
  const record = value as Record<string, unknown>;
  return Buffer.concat([
    Buffer.from("{"),
    ...Object.keys(record)
      .sort()
      .flatMap((key, index) => [
        ...(index > 0 ? [Buffer.from(",")] : []),
        Buffer.from(JSON.stringify(key)),
        Buffer.from(":"),
        canonicalJson(record[key]),
      ]),
    Buffer.from("}"),
  ]);
}

function journalRecord(
  type: string,
  payload: unknown,
  sequence: number,
  previous: string | null
): Buffer {
  const header: Record<string, unknown> = {
    recovery_journal_record_version: 1,
    sequence,
    type,
    previous_record_sha256: previous,
  };
  const payloadBytes = canonicalJson(payload);
  const unsigned = Buffer.concat([
    Buffer.from('{"payload":'),
    payloadBytes,
    Buffer.from(","),
    canonicalJson(header).subarray(1),
  ]);
  const digest = createHash("sha256").update(unsigned).digest("hex");
  header.record_sha256 = digest;
  return Buffer.concat([
    Buffer.from('{"payload":'),
    payloadBytes,
    Buffer.from(","),
    canonicalJson(header).subarray(1),
    Buffer.from("\n"),
  ]);
}

function message(id: string, role: string, text: string): Record<string, unknown> {
  return {
    id,
    sessionId: "session-fixture",
    turnId: "turn-1",
    inputEntryId: null,
    relatedEntryId: null,
    createdAt: 1,
    updatedAt: 1,
    generationStatus: "completed",
    type: "message",
    role,
    content: [{ type: "text", text }],
    source: "turn_start",
  };
}

function copyFixture(name: string): string {
  const destination = mkdtempSync(join(tmpdir(), "vibe-reader-"));
  cpSync(fixture(name), destination, { recursive: true });
  return destination;
}

function journalPath(root: string): string {
  const current = JSON.parse(readFileSync(join(root, "CURRENT"), "utf8")) as { generation: string };
  const manifestPath = join(root, "generations", current.generation, "manifest.json");
  const generation = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    recovery_journal_segment: { path: string };
  };
  return join(root, generation.recovery_journal_segment.path);
}

describe("Vibe generation transcript reader", () => {
  it("replays chunks and journal operations into normalized turns", async () => {
    const reader = await loadReader();
    const result = reader.readVibeTranscriptDetailed(fixture("generation-basic"));
    expect(result).toMatchObject({ ok: true, turns: expectedTurns("generation-basic") });
    expect(reader.readVibeTranscript(fixture("generation-basic"))).toEqual(
      expectedTurns("generation-basic")
    );
  });

  it("keeps valid empty history distinct from an unsupported store", async () => {
    const reader = await loadReader();
    expect(reader.readVibeTranscriptDetailed(fixture("compaction"))).toMatchObject({
      ok: true,
      turns: [],
    });
    const unknown = reader.readVibeTranscriptDetailed(fixture("unknown-newer"));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toContain("unsupported_store_minor");
    expect(reader.readVibeTranscript(fixture("unknown-newer"))).toEqual([]);
  });

  it("fails open on digest corruption with a diagnostic reason", async () => {
    const reader = await loadReader();
    const result = reader.readVibeTranscriptDetailed(fixture("corrupt"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("digest_mismatch");
    expect(reader.readVibeTranscript(fixture("corrupt"))).toEqual([]);
  });

  it("filters provisional entries, parent copies, and cancelled questions", async () => {
    const reader = await loadReader();
    for (const name of ["provisional", "parent-copy", "question-answers"]) {
      expect(reader.readVibeTranscriptDetailed(fixture(name))).toMatchObject({
        ok: true,
        turns: expectedTurns(name),
      });
    }
  });

  it("uses only the latest completed compaction checkpoint id", async () => {
    const reader = await loadReader();
    expect(reader.readVibeCompactionId(fixture("compaction"))).toBe("arbitrary-completed-id");
    expect(reader.readVibeCompactionId(undefined)).toBeUndefined();
  });

  it("ignores a torn final journal line without losing committed turns", async () => {
    const reader = await loadReader();
    const root = copyFixture("generation-basic");
    try {
      writeFileSync(journalPath(root), Buffer.from('{"type":'), { flag: "a" });
      expect(reader.readVibeTranscriptDetailed(root)).toMatchObject({
        ok: true,
        turns: expectedTurns("generation-basic"),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a sequence gap even when the record digest is recomputed", async () => {
    const reader = await loadReader();
    const root = copyFixture("generation-basic");
    try {
      writeFileSync(
        journalPath(root),
        journalRecord("projection_delta", { watermark: 3, delta: [], session_api: null }, 3, null)
      );
      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(/sequence|digest/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies remove_entry and set_history_entries from the complete operation union", async () => {
    const reader = await loadReader();
    const removed = copyFixture("generation-basic");
    const replaced = copyFixture("generation-basic");
    try {
      writeFileSync(
        journalPath(removed),
        journalRecord(
          "projection_delta",
          { watermark: 2, delta: [{ op: "remove_entry", id: "user-1" }], session_api: null },
          2,
          null
        )
      );
      const removedResult = reader.readVibeTranscriptDetailed(removed);
      expect(removedResult.ok).toBe(true);
      if (removedResult.ok) {
        expect(removedResult.turns.map((turn) => turn.content)).not.toContain(
          "Please remember the deployment decision"
        );
      }

      const entries = [
        message("replacement-user", "user", "replacement history"),
        message("replacement-assistant", "assistant", "replacement answer"),
      ];
      writeFileSync(
        journalPath(replaced),
        journalRecord(
          "projection_delta",
          {
            watermark: 2,
            delta: [{ op: "set_history_entries", entries }],
            session_api: null,
          },
          2,
          null
        )
      );
      expect(reader.readVibeTranscriptDetailed(replaced)).toMatchObject({
        ok: true,
        turns: [
          { role: "user", content: "replacement history" },
          { role: "assistant", content: "replacement answer" },
        ],
      });
    } finally {
      rmSync(removed, { recursive: true, force: true });
      rmSync(replaced, { recursive: true, force: true });
    }
  });

  it("applies projection_advanced snapshots from the recovery journal", async () => {
    const reader = await loadReader();
    const root = copyFixture("generation-basic");
    try {
      const current = JSON.parse(readFileSync(join(root, "CURRENT"), "utf8")) as {
        generation: string;
      };
      const projectionPath = join(root, "generations", current.generation, "projection-state.json");
      const projection = JSON.parse(readFileSync(projectionPath, "utf8")) as {
        snapshot: { history: { entries: unknown[] } };
      };
      projection.snapshot.history.entries = [
        message("advanced-user", "user", "advanced snapshot question"),
        message("advanced-assistant", "assistant", "advanced snapshot answer"),
      ];
      writeFileSync(
        journalPath(root),
        journalRecord(
          "projection_advanced",
          { watermark: 2, snapshot: projection.snapshot },
          2,
          null
        )
      );
      expect(reader.readVibeTranscriptDetailed(root)).toMatchObject({
        ok: true,
        turns: [
          { role: "user", content: "advanced snapshot question" },
          { role: "assistant", content: "advanced snapshot answer" },
        ],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies session_relocated projection deltas", async () => {
    const reader = await loadReader();
    const root = copyFixture("generation-basic");
    try {
      writeFileSync(
        journalPath(root),
        journalRecord(
          "session_relocated",
          {
            watermark: 2,
            delta: [
              {
                op: "set_history_entries",
                entries: [message("relocated-user", "user", "relocated question")],
              },
            ],
            metadata: {},
            plugin_lock: {},
          },
          2,
          null
        )
      );
      expect(reader.readVibeTranscriptDetailed(root)).toMatchObject({
        ok: true,
        turns: [{ role: "user", content: "relocated question" }],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates chunks referenced by checkpoint descriptors", async () => {
    const reader = await loadReader();
    const root = copyFixture("generation-basic");
    try {
      const currentPath = join(root, "CURRENT");
      const current = JSON.parse(readFileSync(currentPath, "utf8")) as {
        generation: string;
        manifest_sha256: string;
      };
      const manifestPath = join(root, "generations", current.generation, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        checkpoint: { chunks?: string[] };
      };
      manifest.checkpoint.chunks = ["0".repeat(64)];
      const manifestBody = canonicalJson(manifest);
      writeFileSync(manifestPath, Buffer.concat([manifestBody, Buffer.from("\n")]));
      current.manifest_sha256 = createHash("sha256").update(manifestBody).digest("hex");
      writeFileSync(currentPath, Buffer.concat([canonicalJson(current), Buffer.from("\n")]));

      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("missing_chunk");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads only the newest history tail needed for compaction polling", async () => {
    const reader = await loadReader();
    const root = copyFixture("compaction");
    try {
      const currentPath = join(root, "CURRENT");
      const current = JSON.parse(readFileSync(currentPath, "utf8")) as {
        generation: string;
        manifest_sha256: string;
      };
      const manifestPath = join(root, "generations", current.generation, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        projection_state: { chunks: string[] };
      };
      const [olderDigest, newerDigest] = manifest.projection_state.chunks;
      const newerPath = join(root, "chunks", `${newerDigest}.json`);
      const entries = JSON.parse(readFileSync(newerPath, "utf8")) as Record<string, unknown>[];
      entries[0] = { ...entries[0], id: "newest-completed-id", generationStatus: "completed" };
      const chunkBody = canonicalJson(entries);
      const newestDigest = createHash("sha256").update(chunkBody).digest("hex");
      writeFileSync(
        join(root, "chunks", `${newestDigest}.json`),
        Buffer.concat([chunkBody, Buffer.from("\n")])
      );
      manifest.projection_state.chunks = [olderDigest, newestDigest];
      const manifestBody = canonicalJson(manifest);
      writeFileSync(manifestPath, Buffer.concat([manifestBody, Buffer.from("\n")]));
      current.manifest_sha256 = createHash("sha256").update(manifestBody).digest("hex");
      writeFileSync(currentPath, Buffer.concat([canonicalJson(current), Buffer.from("\n")]));
      writeFileSync(join(root, "chunks", `${olderDigest}.json`), "corrupt\n");

      expect(reader.readVibeCompactionId(root)).toBe("newest-completed-id");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("caches compaction polling by generation and journal metadata", async () => {
    const reader = await loadReader();
    const root = copyFixture("compaction");
    try {
      expect(reader.readVibeCompactionId(root)).toBe("arbitrary-completed-id");
      const completed = {
        id: "new-completed-id",
        sessionId: "session-fixture",
        type: "checkpoint",
        kind: "compaction",
        generationStatus: "completed",
      };
      writeFileSync(
        journalPath(root),
        journalRecord(
          "projection_delta",
          { watermark: 2, delta: [{ op: "append_entry", entry: completed }], session_api: null },
          2,
          null
        )
      );
      expect(reader.readVibeCompactionId(root)).toBe("new-completed-id");

      const chunk = join(
        root,
        "chunks",
        "3befeb92e8d1d4c84a387f3f98b0ff4dc912db31520ae2b3982abd55a3146ece.json"
      );
      writeFileSync(chunk, "corrupt\n");
      expect(reader.readVibeCompactionId(root)).toBe("new-completed-id");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
