import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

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

function logPath(root: string): string {
  const name = readdirSync(join(root, "logs"))
    .filter((item) => /^\d{16}-[0-9a-f]{32}\.jsonl$/.test(item))
    .sort()
    .at(-1);
  if (!name) throw new Error("missing plain log fixture");
  return join(root, "logs", name);
}

function writeCanonical(path: string, value: unknown): string {
  const body = canonicalJson(value);
  writeFileSync(path, Buffer.concat([body, Buffer.from("\n")]));
  return createHash("sha256").update(body).digest("hex");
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

describe("Vibe append-only log reader", () => {
  it("replays log checkpoints and later records with generation-equivalent normalization", async () => {
    const reader = await loadReader();
    const result = reader.readVibeTranscriptDetailed(fixture("log-basic"));
    expect(result).toMatchObject({ ok: true, turns: expectedTurns("log-basic") });
    expect(reader.readVibeTranscript(fixture("log-basic"))).toEqual(expectedTurns("log-basic"));
  });

  it("uses the latest completed compaction checkpoint from a log store", async () => {
    const reader = await loadReader();
    expect(reader.readVibeCompactionId(fixture("log-basic"))).toBe("checkpoint:compaction:fixture");
  });

  it("polls only the newest log tail and applies later compaction appends", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      const path = logPath(root);
      const lines = readFileSync(path, "utf8").trim().split("\n");
      const checkpoint = JSON.parse(lines[1]) as {
        payload: { projection_state: { chunks: string[] } };
      };
      const originalDigest = checkpoint.payload.projection_state.chunks[0];
      const entries = JSON.parse(
        readFileSync(join(root, "chunks", `${originalDigest}.json`), "utf8")
      ) as Record<string, unknown>[];
      const olderBody = canonicalJson(entries.slice(0, -2));
      const newerBody = canonicalJson(entries.slice(-2));
      const olderDigest = createHash("sha256").update(olderBody).digest("hex");
      const newerDigest = createHash("sha256").update(newerBody).digest("hex");
      const olderPath = join(root, "chunks", `${olderDigest}.json`);
      writeFileSync(olderPath, Buffer.concat([olderBody, Buffer.from("\n")]));
      writeFileSync(
        join(root, "chunks", `${newerDigest}.json`),
        Buffer.concat([newerBody, Buffer.from("\n")])
      );
      checkpoint.payload.projection_state.chunks = [olderDigest, newerDigest];
      const completed = {
        id: "newest-log-completed",
        sessionId: "session-fixture",
        type: "checkpoint",
        kind: "compaction",
        generationStatus: "completed",
      };
      writeFileSync(
        path,
        Buffer.concat([
          Buffer.from(`${lines[0]}\n`),
          journalRecord("checkpoint", checkpoint.payload, 2, null),
          journalRecord(
            "projection_delta",
            {
              watermark: 3,
              delta: [{ op: "append_entry", entry: completed }],
              session_api: null,
            },
            3,
            null
          ),
        ])
      );
      writeFileSync(olderPath, "corrupt\n");

      expect(reader.readVibeCompactionId(root)).toBe("newest-log-completed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("selects only the newest plain log and ignores older or compressed logs", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      writeFileSync(
        join(root, "logs", "0000000000000000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jsonl"),
        "not json\n"
      );
      writeFileSync(
        join(root, "logs", "0000000000000009-ffffffffffffffffffffffffffffffff.jsonl.gz"),
        "not json\n"
      );
      expect(reader.readVibeTranscriptDetailed(root)).toMatchObject({
        ok: true,
        turns: expectedTurns("log-basic"),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the newest log checkpoint and excludes rewind cutoff history", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      const path = logPath(root);
      const lines = readFileSync(path, "utf8").trim().split("\n");
      const previous = JSON.parse(lines[1]) as { payload: Record<string, unknown> };
      const projection = JSON.parse(
        readFileSync(join(root, "documents", "projection-state.json"), "utf8")
      ) as { snapshot_sequence: number; snapshot: { history: { entries: unknown[] } } };
      projection.snapshot_sequence = 4;
      projection.snapshot.history.entries = [message("rewind-user", "user", "rewound question")];
      const projectionDigest = writeCanonical(
        join(root, "documents", "rewind-projection.json"),
        projection
      );
      const runtime = JSON.parse(
        readFileSync(join(root, "documents", "runtime-state.json"), "utf8")
      ) as { snapshot_sequence: number };
      runtime.snapshot_sequence = 4;
      const runtimeDigest = writeCanonical(join(root, "documents", "rewind-runtime.json"), runtime);
      const checkpoint = journalRecord(
        "checkpoint",
        {
          ...previous.payload,
          cutoff_sequence: 3,
          projection_state: { path: "rewind-projection.json", sha256: projectionDigest },
          runtime_state: { path: "rewind-runtime.json", sha256: runtimeDigest },
        },
        4,
        null
      );
      const later = journalRecord(
        "projection_delta",
        {
          watermark: 5,
          delta: [
            {
              op: "append_entry",
              entry: message("after-rewind", "assistant", "after rewind"),
            },
          ],
          session_api: null,
        },
        5,
        null
      );
      writeFileSync(path, Buffer.concat([readFileSync(path), checkpoint, later]));

      expect(reader.readVibeTranscriptDetailed(root)).toMatchObject({
        ok: true,
        turns: [
          { role: "user", content: "rewound question" },
          { role: "assistant", content: "after rewind" },
        ],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a log without a checkpoint instead of guessing history", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      const path = logPath(root);
      const header = readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter((line) => (JSON.parse(line) as { type: string }).type === "log_header");
      writeFileSync(path, `${header.join("\n")}\n`);
      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("missing_checkpoint");
      expect(reader.readVibeTranscript(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails on missing log checkpoint documents and chunks", async () => {
    const reader = await loadReader();
    for (const item of [
      { path: "documents/projection-state.json", reason: "missing_document" },
      {
        path: "chunks/b88e6311ee9d5f61558e35b81a60ec84b01e084f8fb63ad81065c4500ee1abd8.json",
        reason: "missing_chunk",
      },
    ]) {
      const root = copyFixture("log-basic");
      try {
        rmSync(join(root, item.path));
        const result = reader.readVibeTranscriptDetailed(root);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe(item.reason);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("rejects a log sequence gap", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      writeFileSync(
        logPath(root),
        journalRecord("turn", { turn_id: "turn-5", status: "completed" }, 5, null),
        { flag: "a" }
      );
      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("sequence_gap");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("logs a skipped bad-digest line and rejects the resulting log sequence gap", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    const diagFile = join(root, "diag.jsonl");
    vi.stubEnv("HINDSIGHT_DIAG_FILE", diagFile);
    try {
      const path = logPath(root);
      const lines = readFileSync(path, "utf8").trim().split("\n");
      lines[1] = lines[1].replace(
        /"record_sha256":"[0-9a-f]{64}"/,
        `"record_sha256":"${"0".repeat(64)}"`
      );
      writeFileSync(path, `${lines.join("\n")}\n`);
      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("sequence_gap");
      const events = readFileSync(diagFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events).toContainEqual(
        expect.objectContaining({ harness: "vibe", event: "log_record_skipped" })
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unknown record in the newest plain log without using an older log", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      writeFileSync(
        join(root, "logs", "0000000000000004-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jsonl"),
        journalRecord("future_record", {}, 4, null)
      );
      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("unsupported_log_record");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unknown-newer log minor", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      const path = join(root, "CURRENT");
      const current = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      writeCanonical(path, { ...current, store_format_minor: 13 });
      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("unsupported_store_minor");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when only compressed logs are present", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      const path = logPath(root);
      renameSync(path, `${path}.gz`);
      const result = reader.readVibeTranscriptDetailed(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("missing_log");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores an unterminated torn final log line", async () => {
    const reader = await loadReader();
    const root = copyFixture("log-basic");
    try {
      writeFileSync(logPath(root), Buffer.from('{"type":'), { flag: "a" });
      expect(reader.readVibeTranscriptDetailed(root)).toMatchObject({
        ok: true,
        turns: expectedTurns("log-basic"),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
