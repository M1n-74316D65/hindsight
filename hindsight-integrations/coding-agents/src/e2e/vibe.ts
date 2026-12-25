import type { HarnessDockerSetup } from "./harness";

/**
 * Mistral Vibe 3.2.8 — `vibe -p` runs one prompt non-interactively.
 *
 * The wrapper writes a generic OpenAI-compatible provider named `llamacpp` after the Hindsight
 * installer has written the plugin. The pinned schema accepts an arbitrary provider name, an
 * `api_key_env_var`, and a model alias; no Mistral account or real credential is mounted. The
 * dummy key and stub URL arrive only from this setup, and the wrapper also disables telemetry.
 */
export const vibeDockerSetup: HarnessDockerSetup = {
  name: "vibe",
  hindsightHarness: "vibe",
  installCommand: "hindsight-coding-agents install vibe",
  stubModelEnv: (baseUrl) => ({
    HINDSIGHT_STUB_BASE_URL: `${baseUrl}/v1`,
    HINDSIGHT_E2E_VIBE_API_KEY: "hindsight-e2e",
    VIBE_AUTH_MECHANISM: "api_key",
  }),
  command: (prompt) => ["hindsight-vibe-e2e-exec", prompt],
};
