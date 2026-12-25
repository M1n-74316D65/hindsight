# Vibe transcript reader contract

Status: source-derived fixture contract for the native `vibe` harness. The fixtures are synthetic; no owner conversation, token, bank, or live session is included.

## Authoritative references

- `https://github.com/mistralai/mistral-vibe.git`, tag `v3.2.8`, commit `d2fb53228473fdce43f012b7ceb4a2249a4aa32d`.
- `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_storage.py`: `STORE_FORMAT`, `CurrentPointerV1`, `GenerationManifestV1`, `StoredFileV1`, `ProjectionStateV1`, projection operations, journal records, log records, canonical document/chunk reads, and digest checks.
- `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_history.py`: ordered history chunks and tail behavior.
- `harness/runtimes/python/python/mistralai_vibe_local_harness/vibe/_session_log.py`: plain-log naming, committed newline boundary, and newest-first log reading.
- `vibe/app_server/models.py`, `vibe/app_server/_projector.py`, `vibe/app_server/_history_projection.py`, and `vibe/questions.py`: public message/effect/checkpoint shapes, completion status, compaction checkpoints, and question answers.
- `docs/adr/0006-local-sessions.md` and `docs/adr/0022-session-store-as-an-append-only-log.md`: session identity/compaction semantics and the forward log reader contract.

The ADRs referenced by ADR 0022 as harness ADR 0016/0019 are not present at those paths in the pinned Vibe tree. No requirement is inferred from their absence; the literal models in `_storage.py` are the authority for the fixtures.

## Formats and integrity

`store_format` is exactly `mistral.vibe.unified-session-store/v1`.

| Layout                             | Minor | Contract                                                                                                                                                           |
| ---------------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Generation                         |    10 | Current writer layout in the pinned source. `CURRENT` names `session_id`, `generation`, `snapshot_sequence`, and `manifest_sha256`.                                |
| Generation with pooled gzip chunks |    11 | Read-ahead compatibility: a referenced chunk may be `<sha256>.json.gz`; plain `<sha256>.json` remains supported.                                                   |
| Append-only log                    |    12 | Read-ahead compatibility from ADR 0022 and `LogPointerV1`; the pinned build reads but does not write this layout. `CURRENT` has `layout: "log"` and no generation. |

A higher minor is unsupported and returns a diagnostic; it is never parsed by guessing. Documents are canonical JSON followed by one newline. Descriptor and manifest SHA-256 values cover the canonical bytes without that newline. Chunk files are canonical JSON arrays followed by one newline, named by the SHA-256 of the bytes without the newline. Gzip chunks decompress to that same newline-terminated representation.

Generation replay reads `CURRENT`, verifies `generations/<generation>/manifest.json` against `manifest_sha256`, checks the manifest/session/sequence agreement, reads the referenced checkpoint/runtime/projection documents and their digests, loads the ordered projection history chunks, and replays the recovery journal from `recovery_journal_segment.first_sequence`. A chunked projection envelope has an empty `snapshot.history.entries`; the ordered chunks supply the history, including its tail. An unchunked projection may carry entries inline.

Journal records contain `recovery_journal_record_version: 1`, `sequence`, `type`, `previous_record_sha256`, `record_sha256`, and `payload`. Sequences are contiguous. Generation journals form a digest chain beginning with `previous_record_sha256: null`; a record digest covers the canonical record with the `record_sha256` member removed. An unterminated final line is a torn write and is ignored; an unterminated interior line, digest mismatch, or sequence gap invalidates the store.

Log replay selects only the newest plain `logs/<first sequence:016>-<32 lowercase hex log id>.jsonl`; compressed sealed logs are not substituted. It reads backward to the newest valid `checkpoint`, loads that checkpoint's referenced `documents/` and `chunks/`, then replays later records in forward order. Every log starts with `log_header` and a checkpoint. Missing logs/checkpoints/documents/chunks, sequence gaps, or an invalid current log fail the read; an older log/checkpoint is never presented as current. A rewind checkpoint's `cutoff_sequence` excludes the records between that cutoff and the checkpoint. Invalid record digests are skipped with a diagnostic as ADR 0022 specifies; any resulting sequence/integrity gap fails closed. Unknown record types require a newer reader.

## Projection operations

The pinned `ProjectionOp` union contains all five operations below; replay must implement all of them, not only the three common tail operations:

- `append_entry`: append `entry`.
- `replace_entry`: replace the entry with matching `id` in place.
- `remove_entry`: remove the entry with matching `id`.
- `set_envelope`: replace public-state fields other than `history.entries`; it does not replace conversation entries.
- `set_history_entries`: replace the complete entry list, required for duplicate-id/rewrite cases where by-id operations are ambiguous.

`projection_delta` payloads carry `watermark`, `delta`, and optional `session_api`. Other journal record types do not authorize inventing conversation turns.

## Public entry normalization

- Message entries use `type: "message"`, `role`, and `content: [{type: "text", text: ...}]`. Keep completed user/assistant text; drop system/context messages, provisional (`generationStatus: "in_progress"`) entries, reasoning, notices, checkpoints, and other non-conversation variants.
- Filter entries whose `sessionId` differs from the store's own `session_id`. Also filter the pinned fork shape: inherited public entries are re-stamped with the new session id and carry `id: "imported-N"`, `source: "harness"`, and `turnId: null`. These are copied parent history, not new turns. Apply the shared `stripInjectedMemory` wrapper removal before retaining text.
- Effect entries use `detail.toolName`, `detail.input`, and `state.status`/`state.output`. Completed effects become compact `toolTurn(toolName, input, failed)` actions; routine outputs are not retained as user text.
- `ui.ask_user_question` completed output contains `state.output.structured_content.answers`, whose items have `question`, `answer`, and `isOther`; preserve each answer as a user turn formatted `<question>: <answer>`. `structured_content.cancelled: true` contributes no answer.
- Compaction checkpoints use `type: "checkpoint"`, `kind: "compaction"`, and `generationStatus`. Only the latest completed checkpoint supplies the compaction id. The id is opaque: live projection and restored history do not share a safe prefix, so no prefix is used for detection.

## Fixture manifest

`__fixtures__/vibe/manifest.json` is the machine-readable contract used by `transcript-vibe-contract.test.ts` and the reader tests. It covers:

- equivalent `generation-basic` and `log-basic` histories, including chunk ordering, replace/append/remove/envelope replay, injected-memory stripping, provisional/system/reasoning/notice filtering, parent filtering, tool actions, question answers, and final assistant text;
- `unknown-newer` and `corrupt` failure cases with explicit reasons;
- focused `provisional`, `question-answers`, `parent-copy`, and `compaction` cases.

The checkpoint/runtime envelopes in these small fixtures are synthetic digest-checked containers for reader tests, not fixtures intended to resume a Vibe Core. Projection/history/journal shapes and all integrity rules above come from the pinned source. Additional writer-valid fixtures must be added before claiming compatibility with any variant not represented here.
