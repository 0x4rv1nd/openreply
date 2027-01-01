/** Turns recorded totals into what was gained between two moments. */

const DAY = 86_400_000;
export const REEL_METRICS = ["views", "interactions", "comments", "likes", "shares", "saves"] as const;
export const ACCOUNT_METRICS = [...REEL_METRICS, "profileVisits", "bioTaps"] as const;
type Totals<K extends string> = Record<K, number>;
type Point<K extends string> = { at: number; totals: Totals<K> };

const build = <K extends string>(metrics: readonly K[], value: (metric: K) => number) =>
  Object.fromEntries(metrics.map((m) => [m, value(m)])) as Totals<K>;
export const addUp = <K extends string>(metrics: readonly K[], rows: Totals<K>[]) =>
  build(metrics, (m) => rows.reduce((sum, r) => sum + r[m], 0));

const pacific = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" });
/** The Instagram day a moment falls in, as YYYY-MM-DD. */
export const instagramDay = (at: Date) => pacific.format(at);
/** When an Instagram day starts: midnight Pacific, 08:00 UTC, or 07:00 in summer. */
export function dayStart(day: string) {
  const summer = new Date(`${day}T07:00:00Z`);
  return instagramDay(summer) === day ? summer : new Date(`${day}T08:00:00Z`);
}
export const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY).toISOString().slice(0, 10);

/** The running total at a moment, on a straight line between recordings. Null before the first. */
export function totalAt<K extends string>(points: Point<K>[], at: number, metrics: readonly K[]): Totals<K> | null {
  const next = points.findIndex((p) => p.at > at);
  if (next === 0 || !points.length) return null;
  if (next === -1) return points[points.length - 1].totals;
  const [a, b] = [points[next - 1], points[next]];
  const share = (at - a.at) / (b.at - a.at);
  return build(metrics, (m) => a.totals[m] + (b.totals[m] - a.totals[m]) * share);
}

const minus = <K extends string>(metrics: readonly K[], a: Totals<K>, b: Totals<K>) => build(metrics, (m) => Math.max(0, Math.round(a[m] - b[m])));

type DayRow = Totals<(typeof ACCOUNT_METRICS)[number]> & { day: Date; takenAt: Date };
/** Joins an account's days into one running total. */
export function accountPoints(rows: DayRow[]) {
  const days = new Map<string, DayRow[]>();
  for (const row of [...rows].sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime())) {
    const day = row.day.toISOString().slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), row]);
  }
  const points: Point<(typeof ACCOUNT_METRICS)[number]>[] = [];
  let before = build(ACCOUNT_METRICS, () => 0);
  for (const [day, taken] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    const start = dayStart(day).getTime(), end = dayStart(shiftDay(day, 1)).getTime(), last = taken[taken.length - 1];
    const upTo = (row: DayRow) => build(ACCOUNT_METRICS, (m) => before[m] + Math.min(row[m], last[m]));
    points.push({ at: start, totals: before });
    for (const row of taken) if (row.takenAt.getTime() > start && row.takenAt.getTime() < end) points.push({ at: row.takenAt.getTime(), totals: upTo(row) });
    before = upTo(last);
    // Recorded after the day was over, so this is where the day ended.
    if (last.takenAt.getTime() >= end) points.push({ at: end, totals: before });
  }
  return points;
}

/** What an account gained in a period, or null when its start was not recorded. */
export function accountGain(points: ReturnType<typeof accountPoints>, from: number, to: number) {
  const a = totalAt(points, from, ACCOUNT_METRICS), b = totalAt(points, to, ACCOUNT_METRICS);
  return a && b && minus(ACCOUNT_METRICS, b, a);
}

/**
 * What a reel gained since a moment. A reel posted later gained everything it
 * has. For one posted earlier but first recorded later, only the growth since
 * that first recording is known, so the result is marked incomplete.
 */
export function reelGain(postedAt: Date, rows: (Totals<(typeof REEL_METRICS)[number]> & { takenAt: Date })[], from: number) {
  const points = rows.map((r) => ({ at: r.takenAt.getTime(), totals: build(REEL_METRICS, (m) => r[m]) })).sort((a, b) => a.at - b.at);
  if (!points.length) return null;
  const now = points[points.length - 1].totals;
  if (postedAt.getTime() >= from) return { gained: now, total: now, complete: true };
  const start = totalAt(points, from, REEL_METRICS);
  return { gained: minus(REEL_METRICS, now, start ?? points[0].totals), total: now, complete: start !== null };
}
