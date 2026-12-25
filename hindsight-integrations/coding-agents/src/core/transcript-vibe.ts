import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { TransportTurn } from "./chat";
import { diag } from "./diag";
import { stripInjectedMemory, toolTurn } from "./transcript-util";

const STORE_FORMAT = "mistral.vibe.unified-session-store/v1";
const READABLE_STORE_FORMAT_MINOR = 12;
const SHA256_RE = /^[0-9a-f]{64}$/;
const JOURNAL_DIGEST_FIELD = Buffer.from(',"record_sha256":"');
const JOURNAL_TYPES = new Set([
  "command_reserved",
  "core_input",
  "action_intent",
  "action_result",
  "process_operation_dispatched",
  "process_state_changed",
  "process_notification_submitted",
  "callback_registered",
  "callback_resolved",
  "receipt_succeeded",
  "receipt_failed",
  "projection_advanced",
  "projection_delta",
  "session_relocated",
]);
const LOG_RECORD_TYPES = new Set([...JOURNAL_TYPES, "log_header", "checkpoint", "turn"]);
const LOG_FILE_RE = /^(\d{16})-([0-9a-f]{32})\.jsonl$/;

type JsonObject = Record<string, unknown>;
type JournalRecord = JsonObject & { type: string; sequence: number; record_sha256: string };

export type VibeTranscriptReadResult =
  { ok: true; turns: TransportTurn[] } | { ok: false; reason: string };

class VibeReadError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "VibeReadError";
  }
}

function fail(code: string): never {
  throw new VibeReadError(code);
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonical JSON for the JSON values used by the store (sorted keys, no whitespace). */
function canonicalJson(value: unknown): Buffer {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) fail("invalid_json_value");
    return Buffer.from(encoded, "utf8");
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
  const record = value as JsonObject;
  return Buffer.concat([
    Buffer.from("{"),
    ...Object.keys(record)
      .sort()
      .flatMap((key, index) => [
        ...(index > 0 ? [Buffer.from(",")] : []),
        Buffer.from(JSON.stringify(key), "utf8"),
        Buffer.from(":"),
        canonicalJson(record[key]),
      ]),
    Buffer.from("}"),
  ]);
}

function readDocument(path: string, expectedDigest?: string): { value: unknown; body: Buffer } {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    fail("missing_document");
  }
  if (data.length === 0 || data[data.length - 1] !== 0x0a) fail("invalid_document");
  const body = data.subarray(0, data.length - 1);
  if (expectedDigest !== undefined && sha256(body) !== expectedDigest) fail("digest_mismatch");
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    fail("invalid_json");
  }
  if (!canonicalJson(value).equals(body)) fail("non_canonical_document");
  return { value, body };
}

function descriptor(value: unknown): { path: string; sha256: string; chunks?: string[] } {
  if (!isObject(value) || typeof value.path !== "string" || typeof value.sha256 !== "string") {
    fail("invalid_descriptor");
  }
  if (!/^[^/\\]+$/.test(value.path) || !SHA256_RE.test(value.sha256)) fail("invalid_descriptor");
  let chunks: string[] | undefined;
  if (value.chunks !== undefined && value.chunks !== null) {
    if (
      !Array.isArray(value.chunks) ||
      value.chunks.some((item) => typeof item !== "string" || !SHA256_RE.test(item))
    ) {
      fail("invalid_descriptor");
    }
    chunks = value.chunks as string[];
  }
  return { path: value.path, sha256: value.sha256, chunks };
}

function readDescriptor(
  directory: string,
  value: unknown
): { value: unknown; descriptor: ReturnType<typeof descriptor> } {
  const desc = descriptor(value);
  const document = readDocument(join(directory, desc.path), desc.sha256);
  return { value: document.value, descriptor: desc };
}

function validateDescriptorChunks(root: string, desc: ReturnType<typeof descriptor>): void {
  for (const digest of desc.chunks ?? []) readChunk(root, digest);
}

function readChunk(root: string, digest: string): JsonObject[] {
  const plain = join(root, "chunks", `${digest}.json`);
  const compressed = join(root, "chunks", `${digest}.json.gz`);
  let data: Buffer;
  try {
    data = readFileSync(compressed);
    data = gunzipSync(data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail("invalid_chunk");
    try {
      data = readFileSync(plain);
    } catch {
      fail("missing_chunk");
    }
  }
  if (data.length === 0 || data[data.length - 1] !== 0x0a) fail("invalid_chunk");
  const body = data.subarray(0, data.length - 1);
  if (sha256(body) !== digest) fail("digest_mismatch");
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    fail("invalid_chunk");
  }
  if (!Array.isArray(value) || value.some((item) => !isObject(item))) fail("invalid_chunk");
  return value as JsonObject[];
}

function nestedObject(value: unknown, key: string): JsonObject {
  if (!isObject(value) || !isObject(value[key])) fail("invalid_projection");
  return value[key] as JsonObject;
}

function snapshotEntries(snapshot: unknown): JsonObject[] {
  const history = nestedObject(snapshot, "history");
  if (!Array.isArray(history.entries) || history.entries.some((item) => !isObject(item))) {
    fail("invalid_projection");
  }
  return history.entries as JsonObject[];
}

function projectionEntries(projection: unknown): JsonObject[] {
  return snapshotEntries(nestedObject(projection, "snapshot"));
}

function recordDigest(raw: Buffer): string | null {
  const start = raw.lastIndexOf(JOURNAL_DIGEST_FIELD);
  if (start < 0) return null;
  const digestStart = start + JOURNAL_DIGEST_FIELD.length;
  const digestEnd = digestStart + 64;
  if (raw[digestEnd] !== 0x22) return null;
  const stored = raw.subarray(digestStart, digestEnd).toString("ascii");
  if (!SHA256_RE.test(stored)) return null;
  const actual = sha256(Buffer.concat([raw.subarray(0, start), raw.subarray(digestEnd + 1)]));
  return actual === stored ? stored : null;
}

function parseJournalRecord(
  raw: Buffer,
  expectedSequence: number,
  previous: string | null
): JournalRecord {
  const digest = recordDigest(raw);
  if (digest === null) fail("invalid_record_digest");
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    fail("invalid_journal_record");
  }
  if (!isObject(value) || typeof value.type !== "string" || !JOURNAL_TYPES.has(value.type)) {
    fail("unsupported_journal_record");
  }
  if (value.record_sha256 !== digest) fail("invalid_record_digest");
  if (value.sequence !== expectedSequence) fail("sequence_gap");
  if (value.previous_record_sha256 !== previous) fail("digest_chain_mismatch");
  return value as JournalRecord;
}

function journalDescriptor(root: string, value: unknown): { path: string; firstSequence: number } {
  if (
    !isObject(value) ||
    typeof value.path !== "string" ||
    !Number.isInteger(value.first_sequence)
  ) {
    fail("invalid_journal_descriptor");
  }
  const firstSequence = value.first_sequence as number;
  if (
    firstSequence < 1 ||
    value.path.length === 0 ||
    value.path.startsWith("/") ||
    value.path.split("/").includes("..")
  ) {
    fail("invalid_journal_descriptor");
  }
  return { path: join(root, value.path), firstSequence };
}

function readJournal(root: string, value: unknown): JournalRecord[] {
  const descriptor = journalDescriptor(root, value);
  let data: Buffer;
  try {
    data = readFileSync(descriptor.path);
  } catch {
    fail("missing_journal");
  }
  const records: JournalRecord[] = [];
  let start = 0;
  let expectedSequence = descriptor.firstSequence;
  let previous: string | null = null;
  for (let index = 0; index <= data.length; index += 1) {
    if (index !== data.length && data[index] !== 0x0a) continue;
    if (index === data.length) break; // an unterminated final line is a torn write
    const raw = data.subarray(start, index);
    start = index + 1;
    const record = parseJournalRecord(raw, expectedSequence, previous);
    records.push(record);
    expectedSequence += 1;
    previous = record.record_sha256;
  }
  return records;
}

function applyDelta(entries: JsonObject[], record: JournalRecord): JsonObject[] {
  const payload = nestedObject(record, "payload");
  if (!Array.isArray(payload.delta)) fail("invalid_projection_delta");
  let result = entries;
  for (const operation of payload.delta) {
    if (!isObject(operation) || typeof operation.op !== "string")
      fail("invalid_projection_operation");
    switch (operation.op) {
      case "append_entry":
        if (!isObject(operation.entry)) fail("invalid_projection_operation");
        result = [...result, operation.entry];
        break;
      case "replace_entry": {
        if (typeof operation.id !== "string" || !isObject(operation.entry))
          fail("invalid_projection_operation");
        const index = result.findIndex((entry) => entry.id === operation.id);
        if (index < 0) fail("invalid_projection_operation");
        result = result.map((entry, itemIndex) =>
          itemIndex === index ? (operation.entry as JsonObject) : entry
        );
        break;
      }
      case "remove_entry": {
        if (typeof operation.id !== "string") fail("invalid_projection_operation");
        const remaining = result.filter((entry) => entry.id !== operation.id);
        if (remaining.length === result.length) fail("invalid_projection_operation");
        result = remaining;
        break;
      }
      case "set_history_entries":
        if (
          !Array.isArray(operation.entries) ||
          operation.entries.some((item) => !isObject(item))
        ) {
          fail("invalid_projection_operation");
        }
        result = operation.entries as JsonObject[];
        break;
      case "set_envelope":
        // Envelope metadata is not conversation content; entry replay owns history.
        break;
      default:
        fail("unsupported_projection_operation");
    }
  }
  return result;
}

function replayProjectionRecords(entries: JsonObject[], journal: JournalRecord[]): JsonObject[] {
  let result = entries;
  for (const record of journal) {
    if (record.type === "projection_advanced") {
      result = snapshotEntries(nestedObject(record, "payload").snapshot);
    } else if (record.type === "projection_delta" || record.type === "session_relocated") {
      result = applyDelta(result, record);
    }
  }
  return result;
}

function readGeneration(
  root: string,
  currentValue?: unknown
): { sessionId: string; entries: JsonObject[] } {
  const current =
    currentValue === undefined ? readDocument(join(root, "CURRENT")).value : currentValue;
  if (!isObject(current) || current.store_format !== STORE_FORMAT) fail("unsupported_store_format");
  const minor = current.store_format_minor ?? 1;
  if (typeof minor !== "number" || !Number.isInteger(minor) || minor < 1)
    fail("unsupported_store_minor");
  if (minor > READABLE_STORE_FORMAT_MINOR) fail("unsupported_store_minor");
  if (current.layout === "log") fail("unsupported_layout");
  if (typeof current.session_id !== "string" || typeof current.generation !== "string") {
    fail("invalid_current");
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(current.session_id) ||
    !/^\d{1,16}$/.test(current.generation)
  ) {
    fail("invalid_current");
  }
  const generationDirectory = join(root, "generations", current.generation);
  const manifestValue = readDocument(
    join(generationDirectory, "manifest.json"),
    typeof current.manifest_sha256 === "string" ? current.manifest_sha256 : undefined
  ).value;
  if (!isObject(manifestValue)) fail("invalid_manifest");
  if (
    manifestValue.session_id !== current.session_id ||
    manifestValue.generation !== current.generation ||
    manifestValue.snapshot_sequence !== current.snapshot_sequence
  ) {
    fail("invalid_manifest");
  }

  // Verify every published envelope, but only projection history is conversation input.
  const checkpoint = readDescriptor(generationDirectory, manifestValue.checkpoint);
  validateDescriptorChunks(root, checkpoint.descriptor);
  const runtime = readDescriptor(generationDirectory, manifestValue.runtime_state);
  validateDescriptorChunks(root, runtime.descriptor);
  const projection = readDescriptor(generationDirectory, manifestValue.projection_state);
  if (!isObject(projection.value)) fail("invalid_projection");
  if (
    projection.value.session_id !== current.session_id ||
    projection.value.snapshot_sequence !== manifestValue.snapshot_sequence
  ) {
    fail("invalid_projection");
  }
  const inlineEntries = projectionEntries(projection.value);
  let entries: JsonObject[];
  if (projection.descriptor.chunks === undefined) {
    entries = inlineEntries;
  } else {
    if (inlineEntries.length !== 0) fail("invalid_projection_envelope");
    entries = projection.descriptor.chunks.flatMap((digest) => readChunk(root, digest));
  }

  const journal = readJournal(root, manifestValue.recovery_journal_segment);
  entries = replayProjectionRecords(entries, journal);
  return { sessionId: current.session_id, entries };
}

type LogLine = { offset: number; raw: Buffer };

function parseLogRecord(line: LogLine): JournalRecord | null {
  const digest = recordDigest(line.raw);
  if (digest === null) {
    diag("vibe", "log_record_skipped", { offset: line.offset, reason: "invalid_record_digest" });
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(line.raw.toString("utf8"));
  } catch {
    fail("invalid_log_record");
  }
  if (isObject(value) && typeof value.type === "string" && !LOG_RECORD_TYPES.has(value.type)) {
    fail("unsupported_log_record");
  }
  if (
    !isObject(value) ||
    typeof value.type !== "string" ||
    !LOG_RECORD_TYPES.has(value.type) ||
    value.recovery_journal_record_version !== 1 ||
    typeof value.sequence !== "number" ||
    !Number.isInteger(value.sequence) ||
    value.sequence < 1 ||
    value.record_sha256 !== digest ||
    !("previous_record_sha256" in value) ||
    !isObject(value.payload)
  ) {
    fail("invalid_log_record");
  }
  return value as JournalRecord;
}

function readLogCheckpoint(root: string, sessionId: string, record: JournalRecord): JsonObject[] {
  const payload = nestedObject(record, "payload");
  const cutoff = payload.cutoff_sequence;
  if (
    cutoff !== undefined &&
    cutoff !== null &&
    (typeof cutoff !== "number" || !Number.isInteger(cutoff) || cutoff < 1)
  ) {
    fail("invalid_log_record");
  }
  const documents = join(root, "documents");
  const checkpoint = readDescriptor(documents, payload.checkpoint);
  validateDescriptorChunks(root, checkpoint.descriptor);
  const runtime = readDescriptor(documents, payload.runtime_state);
  validateDescriptorChunks(root, runtime.descriptor);
  const projection = readDescriptor(documents, payload.projection_state);
  if (!isObject(projection.value)) fail("invalid_projection");
  if (
    projection.value.session_id !== sessionId ||
    projection.value.snapshot_sequence !== record.sequence
  ) {
    fail("invalid_projection");
  }
  const inlineEntries = projectionEntries(projection.value);
  if (projection.descriptor.chunks === undefined) return inlineEntries;
  if (inlineEntries.length !== 0) fail("invalid_projection_envelope");
  return projection.descriptor.chunks.flatMap((digest) => readChunk(root, digest));
}

function newestLogPath(root: string): string {
  let names: string[];
  try {
    names = readdirSync(join(root, "logs"));
  } catch {
    fail("missing_log");
  }
  const selected = names
    .flatMap((name) => {
      const match = LOG_FILE_RE.exec(name);
      return match ? [{ name, firstSequence: match[1], logId: match[2] }] : [];
    })
    .sort(
      (a, b) => a.firstSequence.localeCompare(b.firstSequence) || a.logId.localeCompare(b.logId)
    )
    .at(-1);
  if (!selected) fail("missing_log");
  return join(root, "logs", selected.name);
}

function readLogLines(path: string): { lines: LogLine[]; size: number; mtimeMs: number } {
  let data: Buffer;
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(path);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
    data = readFileSync(path);
  } catch {
    fail("missing_log");
  }
  const committedEnd = data.lastIndexOf(0x0a) + 1;
  const lines: LogLine[] = [];
  let start = 0;
  for (let index = 0; index < committedEnd; index += 1) {
    if (data[index] !== 0x0a) continue;
    lines.push({ offset: start, raw: data.subarray(start, index) });
    start = index + 1;
  }
  return { lines, size, mtimeMs };
}

function readLog(
  root: string,
  currentValue?: unknown
): { sessionId: string; entries: JsonObject[] } {
  const current =
    currentValue === undefined ? readDocument(join(root, "CURRENT")).value : currentValue;
  if (!isObject(current) || current.store_format !== STORE_FORMAT) fail("unsupported_store_format");
  const minor = current.store_format_minor;
  if (
    typeof minor !== "number" ||
    !Number.isInteger(minor) ||
    minor < 12 ||
    minor > READABLE_STORE_FORMAT_MINOR
  ) {
    fail("unsupported_store_minor");
  }
  if (current.layout !== "log" || typeof current.session_id !== "string") fail("invalid_current");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(current.session_id)) fail("invalid_current");
  const sessionId = current.session_id;

  const path = newestLogPath(root);
  const { lines } = readLogLines(path);

  let newerSequence: number | null = null;
  const suffix: JournalRecord[] = [];
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const record = parseLogRecord(lines[index]);
    if (record === null) continue;
    if (newerSequence !== null && record.sequence !== newerSequence - 1) fail("sequence_gap");
    newerSequence = record.sequence;
    if (record.type === "log_header") fail("missing_checkpoint");
    if (record.type === "checkpoint") {
      const entries = readLogCheckpoint(root, sessionId, record);
      return { sessionId, entries: replayProjectionRecords(entries, suffix.reverse()) };
    }
    if (record.type !== "turn") suffix.push(record);
  }
  fail("missing_checkpoint");
}

function textContent(entry: JsonObject): string {
  if (!Array.isArray(entry.content)) return "";
  return entry.content
    .filter(
      (block): block is JsonObject =>
        isObject(block) && block.type === "text" && typeof block.text === "string"
    )
    .map((block) => block.text as string)
    .join("\n\n");
}

function questionTurns(entry: JsonObject): TransportTurn[] {
  const state = isObject(entry.state) ? entry.state : {};
  const output = isObject(state.output) ? state.output : {};
  const structured = isObject(output.structured_content) ? output.structured_content : {};
  if (structured.cancelled === true || !Array.isArray(structured.answers)) return [];
  const turns: TransportTurn[] = [];
  for (const answer of structured.answers) {
    if (
      !isObject(answer) ||
      typeof answer.question !== "string" ||
      typeof answer.answer !== "string"
    )
      continue;
    const content = stripInjectedMemory(`${answer.question}: ${answer.answer}`).trim();
    if (content) turns.push({ role: "user", content });
  }
  return turns;
}

function isCopiedParentEntry(entry: JsonObject, sessionId: string): boolean {
  if (typeof entry.sessionId === "string" && entry.sessionId !== sessionId) return true;
  // A fork writes a new store and re-stamps inherited public entries with its own session id.
  // The pinned writer marks those copies imported-N, source=harness, turnId=null; new turns keep
  // their host turn id, so sessionId alone cannot identify this second copy shape.
  return (
    entry.source === "harness" &&
    entry.turnId === null &&
    typeof entry.id === "string" &&
    /^imported-\d+$/.test(entry.id)
  );
}

function normalizeEntries(entries: JsonObject[], sessionId: string): TransportTurn[] {
  const turns: TransportTurn[] = [];
  for (const entry of entries) {
    if (isCopiedParentEntry(entry, sessionId)) continue;
    if (entry.generationStatus !== "completed") continue;
    if (entry.type === "message") {
      if (entry.role !== "user" && entry.role !== "assistant") continue;
      const content = stripInjectedMemory(textContent(entry)).trim();
      if (content) turns.push({ role: entry.role, content });
      continue;
    }
    if (entry.type === "effect") {
      const detail = isObject(entry.detail) ? entry.detail : {};
      const state = isObject(entry.state) ? entry.state : {};
      if (typeof detail.toolName !== "string") continue;
      if (detail.toolName === "ui.ask_user_question") {
        turns.push(...questionTurns(entry));
        continue;
      }
      if (state.status !== "completed" && state.status !== "failed") continue;
      const turn = toolTurn(detail.toolName, detail.input, state.status === "failed");
      if (turn.content.trim()) turns.push({ role: turn.role, content: turn.content });
      continue;
    }
    if (
      ["reasoning", "notice", "checkpoint", "callback", "agent_result"].includes(String(entry.type))
    ) {
      continue;
    }
    diag("vibe", "transcript_entry_skipped", {
      type: typeof entry.type === "string" ? entry.type : "unknown",
    });
  }
  return turns;
}

function failureResult(error: unknown): VibeTranscriptReadResult {
  const reason = error instanceof VibeReadError ? error.code : "invalid_store";
  diag("vibe", "transcript_read_failed", { reason });
  return { ok: false, reason };
}

export function readVibeTranscriptDetailed(path: string): VibeTranscriptReadResult {
  try {
    const current = readDocument(join(path, "CURRENT")).value;
    const store =
      isObject(current) && current.layout === "log"
        ? readLog(path, current)
        : readGeneration(path, current);
    return { ok: true, turns: normalizeEntries(store.entries, store.sessionId) };
  } catch (error) {
    return failureResult(error);
  }
}

export function readVibeTranscript(path: string): TransportTurn[] {
  const result = readVibeTranscriptDetailed(path);
  return result.ok ? result.turns : [];
}

type CompactionMetadata = {
  root: string;
  sessionId: string;
  manifest: JsonObject;
  generationDirectory: string;
  cacheKey: string;
};

type LogCompactionMetadata = {
  root: string;
  sessionId: string;
  path: string;
  lines: LogLine[];
  cacheKey: string;
};

type CompactionTail = { entries: JsonObject[]; complete: boolean };

const COMPACTION_TAIL_ENTRY_LIMIT = 500;
const compactionCache = new Map<string, { key: string; id: string | undefined }>();

function readCompactionMetadata(
  root: string,
  currentDocument: ReturnType<typeof readDocument> = readDocument(join(root, "CURRENT"))
): CompactionMetadata {
  const current = currentDocument.value;
  if (!isObject(current) || current.store_format !== STORE_FORMAT) fail("unsupported_store_format");
  const minor = current.store_format_minor ?? 1;
  if (typeof minor !== "number" || !Number.isInteger(minor) || minor < 1)
    fail("unsupported_store_minor");
  if (minor > READABLE_STORE_FORMAT_MINOR) fail("unsupported_store_minor");
  if (current.layout === "log") fail("unsupported_layout");
  if (typeof current.session_id !== "string" || typeof current.generation !== "string") {
    fail("invalid_current");
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(current.session_id) ||
    !/^\d{1,16}$/.test(current.generation)
  ) {
    fail("invalid_current");
  }
  const generationDirectory = join(root, "generations", current.generation);
  const manifest = readDocument(
    join(generationDirectory, "manifest.json"),
    typeof current.manifest_sha256 === "string" ? current.manifest_sha256 : undefined
  ).value;
  if (!isObject(manifest)) fail("invalid_manifest");
  if (
    manifest.session_id !== current.session_id ||
    manifest.generation !== current.generation ||
    manifest.snapshot_sequence !== current.snapshot_sequence
  ) {
    fail("invalid_manifest");
  }
  const journal = journalDescriptor(root, manifest.recovery_journal_segment);
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(journal.path);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    fail("missing_journal");
  }
  return {
    root,
    sessionId: current.session_id,
    manifest,
    generationDirectory,
    cacheKey: JSON.stringify([currentDocument.body.toString("utf8"), journal.path, size, mtimeMs]),
  };
}

function readLogCompactionMetadata(
  root: string,
  currentDocument: ReturnType<typeof readDocument>
): LogCompactionMetadata {
  const current = currentDocument.value;
  if (!isObject(current) || current.store_format !== STORE_FORMAT) fail("unsupported_store_format");
  const minor = current.store_format_minor;
  if (
    typeof minor !== "number" ||
    !Number.isInteger(minor) ||
    minor < 12 ||
    minor > READABLE_STORE_FORMAT_MINOR
  ) {
    fail("unsupported_store_minor");
  }
  if (current.layout !== "log" || typeof current.session_id !== "string") {
    fail("invalid_current");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(current.session_id)) {
    fail("invalid_current");
  }
  const path = newestLogPath(root);
  const { lines, size, mtimeMs } = readLogLines(path);
  return {
    root,
    sessionId: current.session_id,
    path,
    lines,
    cacheKey: JSON.stringify([currentDocument.body.toString("utf8"), path, size, mtimeMs]),
  };
}

function latestCompactionId(entries: JsonObject[], sessionId: string): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (typeof entry.sessionId === "string" && entry.sessionId !== sessionId) continue;
    if (
      entry.type === "checkpoint" &&
      entry.kind === "compaction" &&
      entry.generationStatus === "completed" &&
      typeof entry.id === "string"
    ) {
      return entry.id;
    }
  }
  return undefined;
}

/** Fold only a history suffix; null means older chunks are needed for a safe answer. */
function foldCompactionTail(
  entries: JsonObject[],
  journal: JournalRecord[],
  hasUnread: boolean
): CompactionTail | null {
  let result = entries;
  let complete = false;
  for (const record of journal) {
    if (record.type === "projection_advanced") {
      result = snapshotEntries(nestedObject(record, "payload").snapshot);
      complete = true;
      continue;
    }
    if (record.type !== "projection_delta" && record.type !== "session_relocated") continue;
    const payload = nestedObject(record, "payload");
    if (!Array.isArray(payload.delta)) fail("invalid_projection_delta");
    for (const operation of payload.delta) {
      if (!isObject(operation) || typeof operation.op !== "string")
        fail("invalid_projection_operation");
      const partial = hasUnread && !complete;
      switch (operation.op) {
        case "append_entry":
          if (!isObject(operation.entry)) fail("invalid_projection_operation");
          result = [...result, operation.entry];
          break;
        case "replace_entry": {
          if (typeof operation.id !== "string" || !isObject(operation.entry)) {
            fail("invalid_projection_operation");
          }
          if (partial) return null;
          const index = result.findIndex((entry) => entry.id === operation.id);
          if (index < 0) fail("invalid_projection_operation");
          result = result.map((entry, itemIndex) =>
            itemIndex === index ? (operation.entry as JsonObject) : entry
          );
          break;
        }
        case "remove_entry": {
          if (typeof operation.id !== "string") fail("invalid_projection_operation");
          if (partial) return null;
          const remaining = result.filter((entry) => entry.id !== operation.id);
          if (remaining.length === result.length) fail("invalid_projection_operation");
          result = remaining;
          break;
        }
        case "set_envelope":
          break;
        case "set_history_entries":
          if (
            !Array.isArray(operation.entries) ||
            operation.entries.some((item) => !isObject(item))
          ) {
            fail("invalid_projection_operation");
          }
          result = operation.entries as JsonObject[];
          complete = true;
          break;
        default:
          fail("unsupported_projection_operation");
      }
    }
  }
  return { entries: result, complete };
}

function readCompactionIdFromProjection(
  root: string,
  sessionId: string,
  snapshotSequence: unknown,
  projection: ReturnType<typeof readDescriptor>,
  journal: JournalRecord[]
): string | undefined {
  if (!isObject(projection.value)) fail("invalid_projection");
  if (
    projection.value.session_id !== sessionId ||
    projection.value.snapshot_sequence !== snapshotSequence
  ) {
    fail("invalid_projection");
  }
  const inlineEntries = projectionEntries(projection.value);
  const chunks = projection.descriptor.chunks;
  if (chunks === undefined) {
    const folded = foldCompactionTail(inlineEntries, journal, false);
    if (folded === null) fail("invalid_projection_operation");
    return latestCompactionId(folded.entries, sessionId);
  }
  if (inlineEntries.length !== 0) fail("invalid_projection_envelope");

  let tail: JsonObject[] = [];
  for (let index = chunks.length - 1; index >= 0; index -= 1) {
    tail = [...readChunk(root, chunks[index]), ...tail];
    const hasUnread = index > 0;
    const folded = foldCompactionTail(tail, journal, hasUnread);
    if (folded === null) {
      if (!hasUnread) fail("invalid_projection_operation");
    } else {
      const id = latestCompactionId(folded.entries, sessionId);
      if (id !== undefined) return id;
      if (folded.complete || !hasUnread) return undefined;
    }
    if (tail.length >= COMPACTION_TAIL_ENTRY_LIMIT && hasUnread) {
      diag("vibe", "compaction_poll_declined", { reason: "checkpoint_outside_tail" });
      return undefined;
    }
  }
  return undefined;
}

function readCompactionIdTail(metadata: CompactionMetadata): string | undefined {
  const projection = readDescriptor(
    metadata.generationDirectory,
    metadata.manifest.projection_state
  );
  const journal = readJournal(metadata.root, metadata.manifest.recovery_journal_segment);
  return readCompactionIdFromProjection(
    metadata.root,
    metadata.sessionId,
    metadata.manifest.snapshot_sequence,
    projection,
    journal
  );
}

function readLogCompactionIdTail(metadata: LogCompactionMetadata): string | undefined {
  let newerSequence: number | null = null;
  const suffix: JournalRecord[] = [];
  for (let index = metadata.lines.length - 1; index >= 0; index -= 1) {
    const record = parseLogRecord(metadata.lines[index]);
    if (record === null) continue;
    if (newerSequence !== null && record.sequence !== newerSequence - 1) fail("sequence_gap");
    newerSequence = record.sequence;
    if (record.type === "log_header") fail("missing_checkpoint");
    if (record.type === "checkpoint") {
      const projection = readDescriptor(
        join(metadata.root, "documents"),
        nestedObject(record, "payload").projection_state
      );
      return readCompactionIdFromProjection(
        metadata.root,
        metadata.sessionId,
        record.sequence,
        projection,
        suffix.reverse()
      );
    }
    if (record.type !== "turn") suffix.push(record);
  }
  fail("missing_checkpoint");
}

function cachedCompactionId(
  path: string,
  cacheKey: string,
  read: () => string | undefined
): string | undefined {
  const cached = compactionCache.get(path);
  if (cached?.key === cacheKey) return cached.id;
  const id = read();
  compactionCache.set(path, { key: cacheKey, id });
  return id;
}

export function readVibeCompactionId(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const currentDocument = readDocument(join(path, "CURRENT"));
    const current = currentDocument.value;
    if (isObject(current) && current.layout === "log") {
      const metadata = readLogCompactionMetadata(path, currentDocument);
      return cachedCompactionId(path, metadata.cacheKey, () => readLogCompactionIdTail(metadata));
    }
    const metadata = readCompactionMetadata(path, currentDocument);
    return cachedCompactionId(path, metadata.cacheKey, () => readCompactionIdTail(metadata));
  } catch (error) {
    compactionCache.delete(path);
    failureResult(error);
    return undefined;
  }
}
