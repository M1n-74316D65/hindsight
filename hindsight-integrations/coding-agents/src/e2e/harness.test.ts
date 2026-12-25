import { ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendLogLine } from "../core/log";
import { ALL_HARNESS_SETUPS } from "./harnesses";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

it("creates host-owned, owner-only diagnostics before Docker starts and collects appended logs", async () => {
  const root = mkdtempSync(join(tmpdir(), "hs-harness-test-"));
  const configPath = join(root, "config.json");
  const diagnostics = '{"event":"retain"}\n';
  writeFileSync(configPath, JSON.stringify({ apiUrl: "http://localhost:8888" }));
  vi.stubEnv("HINDSIGHT_HARNESS_E2E", "1");
  vi.stubEnv("HINDSIGHT_E2E_CONFIG", configPath);
  vi.stubEnv("HINDSIGHT_E2E_API_URL", "http://localhost:8888");
  vi.stubEnv("HINDSIGHT_E2E_API_TOKEN", "");

  vi.mocked(spawnSync).mockImplementation((command, args) => {
    if (command === "mkdir") {
      for (const directory of args!.slice(1)) mkdirSync(directory, { recursive: true });
    }
    return { pid: 1, output: [], stdout: "", stderr: "", status: 0, signal: null };
  });
  vi.mocked(execFileSync).mockImplementation((command, args) => {
    if (command === "npm") writeFileSync(join(args![2], "plugin.tgz"), "");
    return Buffer.alloc(0);
  });
  vi.mocked(spawn).mockImplementation((command, args) => {
    expect(command).toBe("docker");
    expect(args![0]).toBe("run");
    expect(args).toContain("HINDSIGHT_DIAG_FILE=/results/diagnostics.jsonl");
    const mount = args!.find((argument) => argument.endsWith(",dst=/results"));
    expect(mount).toBeDefined();
    const resultDir = mount!.slice("type=bind,src=".length, -",dst=/results".length);
    const diagnosticsPath = join(resultDir, "diagnostics.jsonl");
    const before = statSync(diagnosticsPath);
    expect(before.uid).toBe(statSync(resultDir).uid);
    expect(before.mode & 0o777).toBe(0o600);
    expect(readFileSync(diagnosticsPath, "utf8")).toBe("");

    appendLogLine(diagnosticsPath, diagnostics);
    const after = statSync(diagnosticsPath);
    expect(after.uid).toBe(before.uid);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);

    const child = new ChildProcess();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  });

  try {
    const { runHarnessE2e } = await import("./harness");
    const result = await runHarnessE2e({
      name: "test",
      hindsightHarness: "test",
      installCommand: "hindsight-coding-agents install test",
      command: () => ["test"],
    });
    expect(spawn).toHaveBeenCalledOnce();
    expect(result.diagnostics).toBe(diagnostics);
  } finally {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("getRetainedConversation", () => {
  const run = {
    harness: "codex",
    bankId: "e2e-codex-x",
    apiUrl: "http://api.test/",
    output: "",
    diagnostics: "",
  };
  const bank = "http://api.test/v1/default/banks/e2e-codex-x";
  const session = {
    session_id: "s1",
    document_id: "conversation:s1",
    settings: { document: true, tags: ["source:chat", "harness:codex"] },
  };
  const turns = { items: [{ seq: 1, role: "user", content: "MARKER: question" }], more: false };

  /** A server that answers each GET path from `routes`, and 404 for anything else. */
  const serve = (routes: Record<string, unknown>): void => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url in routes ? Response.json(routes[url]) : new Response("", { status: 404 })
      )
    );
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("returns the conversation document when it exists (per-turn write-back)", async () => {
    serve({
      [`${bank}/documents?tags=harness%3Acodex&tags_match=all`]: {
        items: [{ id: "conversation:s1" }],
      },
      [`${bank}/documents/conversation%3As1`]: { id: "conversation:s1", text: "MARKER" },
    });
    const { getRetainedConversation } = await import("./harness");
    expect(await getRetainedConversation(run)).toEqual({ id: "conversation:s1", text: "MARKER" });
  });

  // #7677: a session saves into its document only every few turns, so a one-prompt run has turns
  // on the server and no document yet.
  it("returns the session's turns when the session has not saved its document yet", async () => {
    serve({
      [`${bank}/documents?tags=harness%3Acodex&tags_match=all`]: { items: [] },
      [`${bank}/sessions?limit=50`]: { items: [session] },
      [`${bank}/sessions/s1/turns?limit=1000`]: turns,
    });
    const { getRetainedConversation } = await import("./harness");
    expect(await getRetainedConversation(run)).toEqual(turns);
  });

  it("does not count a session that never saves into a document, or another harness's", async () => {
    vi.useFakeTimers();
    serve({
      [`${bank}/documents?tags=harness%3Acodex&tags_match=all`]: { items: [] },
      [`${bank}/sessions?limit=50`]: {
        items: [
          { ...session, settings: { ...session.settings, document: false } },
          { ...session, settings: { document: true, tags: ["harness:claude-code"] } },
        ],
      },
      [`${bank}/sessions/s1/turns?limit=1000`]: turns,
    });
    const { getRetainedConversation } = await import("./harness");
    const result = getRetainedConversation(run);
    const failed = expect(result).rejects.toThrow("did not retain a conversation document");
    await vi.runAllTimersAsync();
    await failed;
  });
});

describe("Vibe real-CLI setup", () => {
  const setup = () => {
    const found = ALL_HARNESS_SETUPS.find((candidate) => candidate.name === "vibe");
    if (!found) throw new Error("Vibe is not registered in ALL_HARNESS_SETUPS");
    return found;
  };

  it("uses only the isolated stub and never declares a subscription credential", () => {
    const vibe = setup();
    expect(vibe).toMatchObject({
      name: "vibe",
      hindsightHarness: "vibe",
      installCommand: "hindsight-coding-agents install vibe",
    });
    expect(vibe.credentialPath).toBeUndefined();
    expect(vibe.credentialTarget).toBeUndefined();
    expect(vibe.command("QUESTION", {})).toEqual(["hindsight-vibe-e2e-exec", "QUESTION"]);
    expect(vibe.stubModelEnv?.("http://stub.test:1234")).toEqual({
      HINDSIGHT_STUB_BASE_URL: "http://stub.test:1234/v1",
      HINDSIGHT_E2E_VIBE_API_KEY: "hindsight-e2e",
      VIBE_AUTH_MECHANISM: "api_key",
    });
  });

  it("ships the pinned uv image and an isolated OpenAI-compatible wrapper", () => {
    const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    const dockerfilePath = join(root, "e2e", "Dockerfile.vibe");
    const wrapperPath = join(root, "e2e", "vibe-e2e-exec.sh");
    expect(existsSync(dockerfilePath)).toBe(true);
    expect(existsSync(wrapperPath)).toBe(true);
    const dockerfile = readFileSync(dockerfilePath, "utf8");
    const wrapper = readFileSync(wrapperPath, "utf8");
    expect(dockerfile).toContain("ARG VERSION=3.2.8");
    expect(dockerfile).toContain('uv tool install "mistral-vibe==${VERSION}"');
    expect(dockerfile).toContain("vibe-e2e-exec.sh");
    expect(wrapper).toContain("[[providers]]");
    expect(wrapper).toContain('name = "llamacpp"');
    expect(wrapper).toContain('api_style = "openai"');
    expect(wrapper).toContain('api_key_env_var = "HINDSIGHT_E2E_VIBE_API_KEY"');
    expect(wrapper).toContain("[[models]]");
    expect(wrapper).toContain("enable_telemetry = false");
    expect(wrapper).toContain("vibe --prompt");
    expect(wrapper).not.toContain("hindsight-m1n.exe.xyz");
    expect(wrapper).not.toContain("Casa - Dev");
  });
});
