import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { diag } from "./diag";
import { resetSessionCache, sessionCacheFile } from "./session-cache";
import { readVibeCompactionId } from "./transcript-vibe";

/** Independent of the rewriteable session cache, so a prompt cannot drop the compaction mark. */
export function vibeCompactionMarkFile(sessionId: string): string {
  return join(tmpdir(), "hindsight-vibe", `${sessionId}.compaction`);
}

function writeMark(path: string, id: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, id);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Reset once for each newly completed public-history compaction checkpoint. Never throws. */
export function pollVibeCompaction(
  sessionId: string | undefined,
  transcriptPath: string | undefined
): void {
  if (!sessionId || !transcriptPath) return;
  let id: string | undefined;
  try {
    id = readVibeCompactionId(transcriptPath);
  } catch {
    diag("vibe", "compaction_poll_failed");
    return;
  }
  if (!id) return;

  const mark = vibeCompactionMarkFile(sessionId);
  try {
    if (readFileSync(mark, "utf8") === id) return;
  } catch {
    // No mark yet, or an unreadable best-effort sidecar: poll the reset again.
  }

  resetSessionCache(sessionCacheFile("vibe", sessionId));
  try {
    writeMark(mark, id);
  } catch {
    // A later prompt may repeat the reset rather than permanently losing the fresh preamble.
    diag("vibe", "compaction_mark_failed");
  }
  diag("vibe", "session_compacted", { session: sessionId });
}
