import { expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ runs: 0, broken: false }));
vi.mock("@/lib/db/client", () => ({ prisma: {
  instagramAccount: { findMany: async () => { state.runs++; return [{ username: "a" }]; } },
  accountDaySnapshot: { findFirst: async () => null, createMany: async () => undefined }, $executeRaw: async () => 0,
} }));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => { if (state.broken) throw new Error("expired"); return { provider: "META" }; }, getAllUserMedia: async () => [], getMediaInsights: vi.fn(),
}));
vi.mock("@/lib/meta/client", () => ({ getAccountDayInsights: async () => null }));
import { refreshInsights } from "../lib/phone/record";

it("shares one pull between quick taps, but retries a failed one", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  state.broken = true;
  expect(await refreshInsights("w")).toEqual(["a"]);
  state.broken = false;
  expect(await Promise.all([refreshInsights("w"), refreshInsights("w")])).toEqual([[], []]);
  await refreshInsights("w");
  expect(state.runs).toBe(2);
});
