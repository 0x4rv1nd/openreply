import { prisma } from "@/lib/db/client";
import { ACCOUNT_METRICS, REEL_METRICS, accountGain, accountPoints, addUp, instagramDay, reelGain, shiftDay } from "./gains";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const LATE_MS = 90 * 60_000;
const CHART_DAYS = 14;
export type Business = "hydro" | "qrpress";
export const PERIODS = { "24h": DAY, "3d": 3 * DAY, "7d": 7 * DAY, "30d": 30 * DAY } as const;

export const businessOf = (username: string): Business => (/qrpress/i.test(username) ? "qrpress" : "hydro");

/** Views, engagement, bio taps and reels of one business's accounts over the last hours or days. */
export async function getPerformance(workspaceId: string, { business, period }: { business: Business; period: keyof typeof PERIODS }) {
  const length = PERIODS[period];
  const all = await prisma.instagramAccount.findMany({ where: { workspaceId }, orderBy: { username: "asc" }, select: { id: true, username: true } });
  const accounts = all.filter((a) => businessOf(a.username) === business);
  const ids = accounts.map((a) => a.id);
  const [days, reels, posted] = await Promise.all([
    prisma.accountDaySnapshot.findMany({ where: { instagramAccountId: { in: ids } } }),
    // Two extra days, so the recording just before the period is included.
    prisma.reel.findMany({ where: { instagramAccountId: { in: ids } }, include: { snapshots: { where: { takenAt: { gte: new Date(Date.now() - length - 2 * DAY) } } } } }),
    prisma.postTarget.findMany({ where: { instagramAccountId: { in: ids }, externalId: { not: null } }, select: { externalId: true, post: { select: { trialGraduation: true } } } }),
  ]);
  const viaApi = new Map(posted.map((p) => [p.externalId, p.post.trialGraduation !== null]));

  const perAccount = accounts.map((a) => {
    const rows = days.filter((d) => d.instagramAccountId === a.id);
    const updated = rows.length ? Math.max(...rows.map((r) => r.takenAt.getTime())) : null;
    const points = accountPoints(rows), to = updated ?? 0;
    return { id: a.id, username: a.username, updated, late: updated === null || Date.now() - updated > LATE_MS,
      now: accountGain(points, to - length, to), before: accountGain(points, to - 2 * length, to - length) };
  });
  const sum = (rows: (NonNullable<(typeof perAccount)[number]["now"]> | null)[]) => {
    const known = rows.filter((r) => r !== null);
    return known.length ? addUp(ACCOUNT_METRICS, known) : null;
  };
  const updates = perAccount.flatMap((a) => (a.updated === null ? [] : [a.updated]));

  const list = reels.flatMap((r) => {
    const account = perAccount.find((a) => a.id === r.instagramAccountId)!;
    const from = (account.updated ?? Date.now()) - length;
    const gain = reelGain(r.postedAt, r.snapshots, from);
    if (!gain) return [];
    return [{ id: r.id, account: account.username, postedAt: r.postedAt.toISOString(), caption: r.caption, permalink: r.permalink, thumbnailUrl: r.thumbnailUrl,
      isNew: r.postedAt.getTime() >= from, trial: viaApi.get(r.id) === true, viaApi: viaApi.has(r.id), ...gain }];
  }).sort((a, b) => b.gained.views - a.gained.views);
  const group = (rows: typeof list) => ({
    reels: rows.length, posted: rows.filter((r) => r.isNew).length, postedViews: rows.reduce((n, r) => n + (r.isNew ? r.total.views : 0), 0),
    gained: addUp(REEL_METRICS, rows.map((r) => r.gained)), complete: rows.every((r) => r.complete),
  });

  const today = instagramDay(new Date());
  const last = new Map<string, (typeof days)[number]>();
  for (const d of days) {
    const key = `${d.instagramAccountId}:${d.day.toISOString().slice(0, 10)}`;
    if (!last.has(key) || last.get(key)!.takenAt < d.takenAt) last.set(key, d);
  }
  const daily = Array.from({ length: CHART_DAYS }, (_, i) => shiftDay(today, i + 1 - CHART_DAYS)).map((date) => ({
    date, count: ids.reduce((n, id) => n + (last.get(`${id}:${date}`)?.views ?? 0), 0),
  }));

  return {
    allAccounts: all.map((a) => a.username),
    updatedAt: updates.length ? new Date(Math.min(...updates)).toISOString() : null,
    late: perAccount.filter((a) => a.late).map((a) => a.username),
    totals: sum(perAccount.map((a) => a.now)),
    // A comparison that misses an account would show growth that is not real.
    before: perAccount.some((a) => a.now && !a.before) ? null : sum(perAccount.map((a) => a.before)),
    accounts: perAccount.map(({ username, now, before }) => ({ username, now, before })),
    daily: days.length ? daily : [],
    groups: { all: group(list), trial: group(list.filter((r) => r.trial)), api: group(list.filter((r) => r.viaApi)) },
    reels: list,
  };
}
