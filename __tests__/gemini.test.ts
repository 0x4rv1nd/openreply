import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { generateJson } from "../lib/ai/gemini";

const fetchMock = vi.fn();
const ok = (text: string) =>
  Response.json({ steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "text", text }] }] });
const run = () =>
  generateJson({ apiKey: "secret", system: "s", input: "i", schema: z.object({ a: z.number() }) });
const sent = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it("asks Google not to store the conversation and keeps the key out of the URL", async () => {
  fetchMock.mockResolvedValue(ok('{"a":1}'));
  expect(await run()).toEqual({ a: 1 });
  expect(sent(0).store).toBe(false);
  expect(fetchMock.mock.calls[0][0]).not.toContain("secret");
});

it("uses the backup model when the first is busy", async () => {
  fetchMock.mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(ok('{"a":2}'));
  expect(await run()).toEqual({ a: 2 });
  expect(sent(1).model).not.toBe(sent(0).model);
  // The backup model refuses thinking_level "low" with a 400.
  expect(sent(0).generation_config.thinking_level).toBe("low");
  expect(sent(1).generation_config.thinking_level).toBeUndefined();
  expect(sent(1).generation_config.max_output_tokens).toBe(4000);
});

it("does not retry a rejected key, and reports limits as retryable", async () => {
  fetchMock.mockImplementation(async () => new Response("", { status: 403 }));
  await expect(run()).rejects.toMatchObject({ retryable: false });
  expect(fetchMock).toHaveBeenCalledOnce();
  fetchMock.mockImplementation(async () => new Response("", { status: 429 }));
  await expect(run()).rejects.toMatchObject({ retryable: true });
});

it("refuses output that does not match the expected shape", async () => {
  fetchMock.mockResolvedValue(ok("not json"));
  await expect(run()).rejects.toThrow("usable reply");
});
