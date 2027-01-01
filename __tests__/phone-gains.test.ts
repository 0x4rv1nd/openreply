import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db/client", () => ({ prisma: {} }));
import { accountGain, accountPoints, dayStart, instagramDay, reelGain, shiftDay } from "../lib/phone/gains";
import { businessOf } from "../lib/phone/performance";

const at = (iso: string) => new Date(`${iso}:00Z`);
const reel = (iso: string, views: number) => ({ takenAt: at(iso), views, interactions: views / 10, comments: 1, likes: 0, shares: 0, saves: 0 });
const day = (date: string, taken: string, views: number) => ({ day: new Date(`${date}T00:00:00Z`), takenAt: at(taken), views, interactions: 0, comments: 0, likes: 0, shares: 0, saves: 0, profileVisits: 0, bioTaps: views / 10 });

describe("Instagram days", () => {
  it("start at midnight Pacific, in winter and summer", () => {
    expect(dayStart("2027-01-01")).toEqual(at("2027-01-01T08:00"));
    expect(dayStart("2027-07-01")).toEqual(at("2027-07-01T07:00"));
    expect(instagramDay(at("2027-01-01T07:59"))).toBe("2026-12-31");
    expect(shiftDay("2027-01-01", -1)).toBe("2026-12-31");
  });
});

describe("account gains", () => {
  const rows = [
    day("2026-12-30", "2027-01-01T20:00", 1000), day("2026-12-31", "2027-01-01T20:00", 2400),
    day("2027-01-01", "2027-01-01T20:00", 600), day("2027-01-01", "2027-01-02T07:00", 1000), day("2027-01-01", "2027-01-02T20:00", 1200),
    day("2027-01-02", "2027-01-02T20:00", 300),
  ];
  it("adds the part of each day inside the period", () => {
    const now = at("2027-01-02T20:00").getTime(), hours = (n: number) => now - n * 3_600_000;
    // From 20:00 on Jan 1, when 600 was recorded: 600 more that day, then 300.
    expect(accountGain(accountPoints(rows), hours(24), now)).toMatchObject({ views: 900, bioTaps: 90 });
    // From 20:00 on Dec 31, half of that day's 2,400 by estimate, plus 600.
    expect(accountGain(accountPoints(rows), hours(48), hours(24))).toMatchObject({ views: 1800 });
  });
  it("does not guess before the first recorded day", () => {
    expect(accountGain(accountPoints(rows), at("2026-12-30T07:00").getTime(), at("2027-01-02T20:00").getTime())).toBeNull();
    expect(accountGain(accountPoints([]), 0, 1)).toBeNull();
  });
  it("does not lose views when a new day begins", () => {
    const now = at("2027-01-02T08:10").getTime();
    const early = [day("2026-12-31", "2027-01-01T20:00", 2400), day("2027-01-01", "2027-01-02T07:30", 1000), day("2027-01-01", "2027-01-02T08:10", 1100)];
    expect(accountGain(accountPoints(early), at("2027-01-01T08:00").getTime(), now)).toMatchObject({ views: 1100 });
  });
});

describe("reel gains", () => {
  const rows = [reel("2027-01-02T12:00", 900), reel("2027-01-01T12:00", 500), reel("2027-01-01T10:00", 300)];
  it("counts all views of a reel posted in the period", () => {
    expect(reelGain(at("2027-01-01T09:00"), rows, at("2027-01-01T08:00").getTime())).toMatchObject({ gained: { views: 900 }, complete: true });
  });
  it("counts only the growth of an older reel", () => {
    expect(reelGain(at("2026-12-01T09:00"), rows, at("2027-01-01T11:00").getTime())).toMatchObject({ gained: { views: 500 }, total: { views: 900 }, complete: true });
  });
  it("marks a period that began before recording as incomplete", () => {
    expect(reelGain(at("2026-12-01T09:00"), rows, at("2026-12-31T12:00").getTime())).toMatchObject({ gained: { views: 600 }, complete: false });
    expect(reelGain(at("2026-12-01T09:00"), [], 0)).toBeNull();
  });
  it("never shows negative views when Instagram corrects a total", () => {
    expect(reelGain(at("2026-12-01T09:00"), [reel("2027-01-01T10:00", 100), reel("2027-01-01T12:00", 90)], at("2027-01-01T10:30").getTime())!.gained.views).toBe(0);
  });
});

it("puts each account under its business", () => {
  expect(["qrpress.in", "try.qrpress", "urbanhydrotowers", "verticalhydrofarming"].map(businessOf)).toEqual(["qrpress", "qrpress", "hydro", "hydro"]);
});
