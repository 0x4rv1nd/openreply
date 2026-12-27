import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ counts: new Map<string, number>(), down: false }));
vi.mock("@/lib/db/client", () => ({ prisma: {} }));
vi.mock("@/lib/instagram/provider", () => ({}));
vi.mock("@/lib/ops/worker-health", () => ({ getWorkerHealth: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/integrations/auth", () => ({
  limiter: async () => {
    if (state.down) throw new Error("down");
    return { eval: async (script: string, _n: number, a: string, b: string) => {
      if (script.includes("DEL")) { state.counts.delete(a); state.counts.delete(b); return 2; }
      return [a, b].map((k) => { state.counts.set(k, (state.counts.get(k) ?? 0) + 1); return state.counts.get(k); });
    } };
  },
}));

import { checkPin, hashPin, newSlug, pinProblem, signSession, validSession, verifyPin } from "../lib/phone/access";
import { explainError, explainStatus, findDuplicates, median } from "../lib/phone/data";

beforeEach(() => { vi.stubEnv("ENCRYPTION_KEY", "b".repeat(64)); state.counts.clear(); state.down = false; });

describe("phone PIN", () => {
  it("accepts six digits that are not trivial", () => {
    expect(pinProblem("482916")).toBeNull();
    for (const pin of ["48291", "4829167", "48291a", "111111", "123456", "654321", ""]) expect(pinProblem(pin)).toBeTruthy();
  });
  it("stores a salted hash tied to the server key", () => {
    const hash = hashPin("482916");
    expect(hash).not.toContain("482916");
    expect(hashPin("482916")).not.toBe(hash);
    expect(verifyPin("482916", hash)).toBe(true);
    expect(verifyPin("482917", hash)).toBe(false);
    vi.stubEnv("ENCRYPTION_KEY", "c".repeat(64));
    expect(verifyPin("482916", hash)).toBe(false);
  });
  it("locks after five wrong tries, even for the right PIN, also in parallel", async () => {
    const dashboard = { workspaceId: "w", pinHash: hashPin("482916") };
    const tries = await Promise.allSettled(Array.from({ length: 8 }, () => checkPin(dashboard, "000001")));
    expect(tries.map((t) => (t as PromiseRejectedResult).reason.status)).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
    await expect(checkPin(dashboard, "482916")).rejects.toMatchObject({ status: 429 });
  });
  it("resets after the right PIN and refuses everyone without Redis", async () => {
    const dashboard = { workspaceId: "w", pinHash: hashPin("482916") };
    await expect(checkPin(dashboard, "000001")).rejects.toMatchObject({ status: 401 });
    await checkPin(dashboard, "482916");
    expect(state.counts.size).toBe(0);
    state.down = true;
    await expect(checkPin(dashboard, "482916")).rejects.toMatchObject({ status: 503 });
  });
  it("ends sessions on expiry, a new PIN, another workspace or tampering", () => {
    const me = { workspaceId: "w", version: 1 };
    const session = signSession(me);
    expect(validSession(session, me)).toBe(true);
    expect(validSession(session, { ...me, version: 2 })).toBe(false);
    expect(validSession(session, { ...me, workspaceId: "x" })).toBe(false);
    expect(validSession(session.replace(/^w\.1/, "w.2"), { ...me, version: 2 })).toBe(false);
    expect(validSession(session, me, Date.now() + 31 * 86_400_000)).toBe(false);
    for (const bad of [undefined, "", ".", "a.b"]) expect(validSession(bad, me)).toBe(false);
  });
  it("makes unguessable links", () => { expect(newSlug()).toMatch(/^[\w-]{22}$/); });
});

describe("what went wrong", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 27) + minutes * 60_000);
  const row = (over: object) => ({ id: "1", automationId: "a", instagramAccountId: "i", commenterId: "p", commenterName: "p", commentText: "Farm", commentId: "c1", status: "SENT", createdAt: at(0), publicReplySentAt: null, ...over });
  it("finds real duplicates only", () => {
    expect(findDuplicates([row({}), row({ commentText: "(button tap)", commentId: "reveal:1", createdAt: at(1) }), row({ commentId: "c2", createdAt: at(25 * 60) }),
      row({ automationId: "b", commentId: "c3", createdAt: at(2) }), row({ commentId: "c4", status: "SKIPPED_DEDUP", createdAt: at(3) })])).toEqual([]);
    expect(findDuplicates([row({ createdAt: at(5), commentId: "c2" }), row({})]).map((d) => d.what)).toEqual(["Got the same campaign's DM twice within a day"]);
    expect(findDuplicates([row({}), row({ automationId: "b", createdAt: at(1) })]).map((d) => d.what)).toEqual(["Got two DMs for one comment"]);
    expect(findDuplicates([row({ publicReplySentAt: at(0) }), row({ automationId: "b", status: "SKIPPED_DEDUP", publicReplySentAt: at(1), createdAt: at(1) })])).toHaveLength(1);
  });
  it("explains errors in plain words", () => {
    expect(explainError("PermissionError 10: envoyé (/v25.0/1/messages) [code=10 sub=2534022 type=X trace=Y]")).toMatch(/window had closed/);
    expect(explainError("Odd problem (/v25.0/1/messages) [code=-1 trace=Z]")).toBe("Odd problem");
    expect(explainStatus("SENT", null)).toBeNull();
  });
  it("takes the median", () => { expect([median([]), median([3, 1, 2]), median([1, 2, 3, 10])]).toEqual([null, 2, 2.5]); });
});
