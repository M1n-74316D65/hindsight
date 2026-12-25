import { afterEach, expect, it } from "vitest";
import { startStubModel, type StubModel } from "./stub-model";

let stub: StubModel | undefined;
afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

const localUrl = (s: StubModel): string =>
  s.containerUrl.replace("host.docker.internal", "127.0.0.1");

// #7660: an empty or non-JSON body used to throw (`"input" in ""`), an unhandled rejection that
// failed the whole e2e run even when the harness test passed.
it.each(["", "not json", "42", "[1,2]", "null"])(
  "answers a %j body instead of throwing",
  async (body) => {
    stub = await startStubModel();
    const res = await fetch(`${localUrl(stub)}/v1/chat/completions`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(5_000),
    });
    expect(res.status).toBe(200);
    const reply = (await res.json()) as { object: string };
    expect(reply.object).toBe("chat.completion");
    expect(stub.requests()).toBe(1);
  }
);

it("returns terminal usage when a streaming client requests include_usage", async () => {
  stub = await startStubModel();
  const res = await fetch(`${localUrl(stub)}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      model: "x",
      messages: [{ role: "user", content: "marker-123" }],
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  const text = await res.text();
  const events = text
    .split("\n\n")
    .map((block) => block.match(/^data: (.*)$/m)?.[1])
    .filter((data): data is string => Boolean(data && data !== "[DONE]"))
    .map((data) => JSON.parse(data));
  expect(events.at(-1)).toMatchObject({
    object: "chat.completion.chunk",
    choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  expect(text.trim().endsWith("data: [DONE]")).toBe(true);
});

it("still echoes a normal chat-completions body", async () => {
  stub = await startStubModel();
  const res = await fetch(`${localUrl(stub)}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "marker-123" }] }),
  });
  const reply = (await res.json()) as { choices: { message: { content: string } }[] };
  expect(reply.choices[0].message.content).toContain("marker-123");
});
