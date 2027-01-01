"use client";

import { useState } from "react";
import type { Business, getPerformance } from "@/lib/phone/performance";
import { Chips, DailyChart, Failed, Loading, show, time, useView, type Load } from "./shared";

type Performance = Awaited<ReturnType<typeof getPerformance>>;
type Period = "24h" | "3d" | "7d" | "30d";
type Group = keyof Performance["groups"];
type Sort = "gained" | "new" | "comments";

const BUSINESSES: [Business, string][] = [["hydro", "Hydro farms"], ["qrpress", "QRPress"]];
const PERIOD: Record<Period, [string, string]> = { "24h": ["24 hours", "last 24 hours"], "3d": ["3 days", "last 3 days"], "7d": ["7 days", "last 7 days"], "30d": ["30 days", "last 30 days"] };
const GROUPS: Record<Group, string> = { all: "All reels", trial: "Trial reels", api: "Posted by OpenReply" };

function Change({ now, before }: { now: number; before?: number }) {
  if (before === undefined) return null;
  if (!before) return <span className="text-muted">{now ? "none the period before" : "same as before"}</span>;
  const change = Math.round(((now - before) / before) * 100);
  if (!change) return <span className="text-muted">same as before</span>;
  return <span className={change > 0 ? "text-success" : "text-error"}>{change > 0 ? "▲" : "▼"} {show(Math.abs(change))}%</span>;
}

function Numbers({ data, period }: { data: Performance; period: Period }) {
  const { totals, before } = data;
  if (!totals) return <p className="panel rounded p-4 text-sm">No numbers recorded yet. They are recorded every 30 minutes, so look again soon.</p>;
  const tiles: [string, keyof typeof totals][] = [["Engagement", "interactions"], ["Comments", "comments"], ["Bio link taps", "bioTaps"], ["Profile visits", "profileVisits"], ["Likes", "likes"], ["Shares", "shares"], ["Saves", "saves"]];
  return (
    <section aria-labelledby="views">
      <h2 id="views" className="text-sm text-muted">Views, {PERIOD[period][1]}</h2>
      <p className="text-5xl font-semibold tabular-nums">{show(totals.views)}</p>
      <p className="mt-1 text-sm"><Change now={totals.views} before={before?.views} />{before && <span className="text-muted"> · {show(before.views)} in the {PERIOD[period][0]} before</span>}</p>
      <dl className="mt-4 grid grid-cols-2 gap-3">
        {tiles.map(([label, key]) => (
          <div key={key} className={`panel rounded p-3 ${key === "interactions" ? "col-span-2" : ""}`}>
            <dt className="text-sm text-muted">{label}</dt>
            <dd className="text-2xl font-semibold tabular-nums">{show(totals[key])}</dd>
            <dd className="text-xs"><Change now={totals[key]} before={before?.[key]} />
              {key === "interactions" && totals.views > 0 && <span className="text-muted">{before ? " · " : ""}{((totals.interactions / totals.views) * 100).toFixed(1)} for every 100 views</span>}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ReelList({ data, period }: { data: Performance; period: Period }) {
  const [group, setGroup] = useState<Group>("all");
  const [sort, setSort] = useState<Sort>("gained");
  const [all, setAll] = useState(false);
  const g = data.groups[group];
  const rows = data.reels.filter((r) => group === "all" || (group === "trial" ? r.trial : r.viaApi))
    .sort((a, b) => sort === "new" ? b.postedAt.localeCompare(a.postedAt) : sort === "comments" ? b.gained.comments - a.gained.comments : b.gained.views - a.gained.views);
  return (
    <section aria-labelledby="reel-views" className="space-y-3">
      <h2 id="reel-views" className="font-semibold">Views from reels, {PERIOD[period][1]}</h2>
      <Chips label="Which reels" value={group} onChange={(v) => { setGroup(v); setAll(false); }} options={(Object.keys(GROUPS) as Group[]).map((value) => ({ value, label: GROUPS[value] }))} />
      {!rows.length ? <p className="py-6 text-center text-sm">{group === "all" ? "No reels recorded yet." : group === "trial" ? "No trial reels posted through OpenReply." : "No reels posted through OpenReply."}</p> : <>
        <dl className="grid grid-cols-2 gap-3">
          <div className="panel rounded p-3"><dt className="text-sm text-muted">New views</dt><dd className="text-2xl font-semibold tabular-nums">{show(g.gained.views)}{g.complete ? "" : "+"}</dd><dd className="text-xs text-muted">from {show(g.reels)} {g.reels === 1 ? "reel" : "reels"}, old and new</dd></div>
          <div className="panel rounded p-3"><dt className="text-sm text-muted">Posted in this period</dt><dd className="text-2xl font-semibold tabular-nums">{show(g.posted)}</dd><dd className="text-xs text-muted">{show(g.postedViews)} views so far</dd></div>
        </dl>
        {!g.complete && <p className="text-sm text-muted">+ means there is more. Older reels count only from when recording began, until this period has been recorded in full.</p>}
        <Chips label="Sort by" value={sort} onChange={setSort} options={[{ value: "gained", label: "Most new views" }, { value: "comments", label: "Most new comments" }, { value: "new", label: "Newest" }]} />
        <ul className="divide-y divide-border border-y border-border">
          {(all ? rows : rows.slice(0, 10)).map((r) => (
            <li key={r.id} className="flex gap-3 py-3">
              {/* eslint-disable-next-line @next/next/no-img-element -- short-lived Instagram CDN link */}
              {r.thumbnailUrl && <img src={r.thumbnailUrl} alt="" loading="lazy" className="h-24 w-14 shrink-0 rounded bg-surface object-cover" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />}
              <div className="min-w-0 flex-1 text-sm">
                <p className="break-words text-xs text-muted">@{r.account} · {time(r.postedAt)}{r.trial && <span className="ml-2 rounded bg-surface-hover px-2 py-0.5 font-medium text-foreground">Trial</span>}</p>
                <p className="mt-1"><strong className="text-xl font-semibold tabular-nums">+{show(r.gained.views)}</strong> <span className="text-muted">new views{r.complete ? "" : " since recording began"} · {show(r.total.views)} in total</span></p>
                <p className="text-muted">+{show(r.gained.comments)} comments · +{show(r.gained.likes)} likes · +{show(r.gained.shares)} shares · +{show(r.gained.saves)} saves</p>
                {r.permalink ? <a href={r.permalink} target="_blank" rel="noreferrer" className="mt-1 line-clamp-2 break-words underline decoration-border-hover underline-offset-2">{r.caption || "Open on Instagram"}</a> : <p className="mt-1 line-clamp-2 break-words">{r.caption}</p>}
              </div>
            </li>
          ))}
        </ul>
        {rows.length > 10 && <button type="button" onClick={() => setAll(!all)} className="min-h-10 text-sm font-medium underline">{all ? "Show fewer" : `Show all ${rows.length}`}</button>}
      </>}
    </section>
  );
}

export function ViewsTab({ load, refresh }: { load: Load; refresh: number }) {
  const [business, setBusiness] = useState<Business>("hydro");
  const [period, setPeriod] = useState<Period>("24h");
  const { data, error, retry } = useView<Performance>(load, { view: "views", business, period }, refresh);
  return (
    <div className="space-y-5">
      <div role="group" aria-label="Business" className="grid grid-cols-2 border-b border-border">
        {BUSINESSES.map(([value, label]) => (
          <button key={value} type="button" aria-pressed={value === business} onClick={() => setBusiness(value)}
            className={`-mb-px min-h-12 border-b-2 ${value === business ? "border-accent font-semibold" : "border-transparent text-muted"}`}>{label}</button>
        ))}
      </div>
      <Chips label="Period" value={period} onChange={setPeriod} options={(Object.keys(PERIOD) as Period[]).map((value) => ({ value, label: PERIOD[value][0] }))} />
      {error ? <Failed error={error} retry={retry} /> : !data ? <Loading text="Loading…" /> : <>
        {data.updatedAt && data.late.length > 0 && <p role="alert" className="rounded border border-error p-3 text-sm font-medium text-error">⚠ No new numbers for {data.late.map((a) => `@${a}`).join(", ")} in the last 90 minutes. What you see may be old.</p>}
        <Numbers data={data} period={period} />
        {data.accounts.length > 1 && data.totals && <section aria-labelledby="by-account">
          <h2 id="by-account" className="font-semibold">By account</h2>
          <ul className="mt-2 divide-y divide-border border-y border-border">
            {data.accounts.map((a) => (
              <li key={a.username} className="py-3 text-sm">
                <p className="flex items-baseline justify-between gap-3"><span className="min-w-0 break-all font-medium">@{a.username}</span><strong className="shrink-0 text-lg font-semibold tabular-nums">{show(a.now?.views)}</strong></p>
                {a.now && <p className="flex justify-between gap-3 text-muted"><span>{show(a.now.interactions)} engagement · {show(a.now.comments)} comments · {show(a.now.bioTaps)} bio taps</span><span className="shrink-0"><Change now={a.now.views} before={a.before?.views} /></span></p>}
              </li>
            ))}
          </ul>
        </section>}
        {data.daily.length > 0 && <div><DailyChart daily={data.daily} title="Views per day" unit="views" />
          <p className="mt-1 text-xs text-muted">Instagram&apos;s own days, which start around 1 pm in India. The last bar is still growing.</p></div>}
        <ReelList data={data} period={period} />
        <p className="text-xs text-muted">{data.updatedAt && `Recorded ${time(data.updatedAt)}, every 30 minutes. `}The big numbers cover everything on the accounts, as Instagram reports them, and can run a little behind the reels. Trial reels are those posted through OpenReply; Instagram does not say which others are trials.</p>
      </>}
    </div>
  );
}
