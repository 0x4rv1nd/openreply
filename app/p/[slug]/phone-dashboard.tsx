"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { getMessages, getOverview, getReels } from "@/lib/phone/data";
import { Chips, DailyChart, Failed, Loading, Person, message, percent, show, time, useView, type Load } from "./shared";
import { ViewsTab } from "./views-tab";

type Overview = Awaited<ReturnType<typeof getOverview>>;
type Reels = Awaited<ReturnType<typeof getReels>>;
type Messages = Awaited<ReturnType<typeof getMessages>>;
type Message = Messages["rows"][number];

function Pin({ slug, onUnlock }: { slug: string; onUnlock: () => void }) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function unlock(value: string) {
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/phone/${slug}/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: value }) });
      if (!response.ok) throw new Error((await response.json()).error);
      onUnlock();
    } catch (e) { setError(message(e)); setPin(""); setBusy(false); requestAnimationFrame(() => input.current?.focus()); }
  }

  return (
    <main className="mx-auto flex min-h-[80dvh] max-w-xs flex-col justify-center px-4">
      <h1 className="text-xl font-semibold">Reports</h1>
      <label htmlFor="pin" className="mt-1 text-sm text-muted">Enter your 6-digit PIN</label>
      <input id="pin" ref={input} autoFocus type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} disabled={busy}
        aria-describedby="pin-error" style={{ fontSize: 28 }}
        className="mt-4 w-full rounded border border-border-hover p-3 text-center tracking-[0.5em]"
        onChange={(e) => { const value = e.target.value.replace(/\D/g, ""); setPin(value); if (value.length === 6) void unlock(value); }} />
      <p id="pin-error" role="alert" className="mt-3 min-h-10 text-sm text-error">{error}</p>
    </main>
  );
}

function OverviewTab({ load, refresh, openProblems }: { load: Load; refresh: number; openProblems: () => void }) {
  const [days, setDays] = useState("7");
  const [all, setAll] = useState(false);
  const { data, error, retry } = useView<Overview>(load, { view: "overview", days, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }, refresh);
  return (
    <div className="space-y-6">
      <Chips label="Period" value={days} onChange={setDays} options={[{ value: "1", label: "Today" }, { value: "7", label: "7 days" }, { value: "30", label: "30 days" }]} />
      {error ? <Failed error={error} retry={retry} /> : !data ? <Loading text="Loading…" /> : <>
        {data.alerts.map((a) => <p key={a} role="alert" className="rounded border border-error p-3 text-sm font-medium text-error">⚠ {a}</p>)}
        <section aria-labelledby="problems">
          <h2 id="problems" className="font-semibold">{data.issueCount ? `⚠ ${data.issueCount} to check` : "✓ Nothing went wrong"}</h2>
          {!data.issueCount && <p className="mt-1 text-sm text-muted">No failed DMs, duplicates or messages waiting for you in this period.</p>}
          {data.issueCount > 0 && <ul className="mt-2 divide-y divide-border border-y border-border">
            {(all ? data.issues : data.issues.slice(0, 5)).map((i) => (
              <li key={i.id} className="py-3 text-sm">
                <p className="font-medium text-error">{i.title}</p>
                <p>{i.user !== null || i.title !== "Post not published" ? <><Person name={i.user} /> </> : null}<span className="text-muted">on @{i.account} · {time(i.at)}</span></p>
                <p className="mt-1 break-words">{i.detail}</p>
              </li>
            ))}
          </ul>}
          {data.issues.length > 5 && <button type="button" onClick={() => setAll(!all)} className="mr-4 min-h-10 text-sm font-medium underline">{all ? "Show fewer" : `Show all ${data.issues.length}`}</button>}
          {data.issueCount > 0 && <button type="button" onClick={openProblems} className="min-h-10 text-sm font-medium underline">Open failed DMs</button>}
        </section>
        <dl className="grid grid-cols-2 gap-3">
          <div className="panel rounded p-4"><dt className="text-sm text-muted">People messaged</dt><dd className="mt-1 text-3xl font-semibold">{show(data.people)}</dd></div>
          <div className="panel rounded p-4"><dt className="text-sm text-muted">Tapped the button</dt><dd className="mt-1 text-3xl font-semibold">{show(data.tapped)}</dd><dd className="text-sm text-muted">{percent(data.tapped, data.people)} of people</dd></div>
        </dl>
        {data.daily.length > 1 && <DailyChart daily={data.daily} title="DMs sent per day" unit="DMs" />}
        <section aria-labelledby="accounts">
          <h2 id="accounts" className="font-semibold">By account</h2>
          <ul className="mt-2 divide-y divide-border border-y border-border">
            {data.accounts.map((a) => (
              <li key={a.username} className="py-3 text-sm">
                <p className="break-all font-medium">@{a.username}</p>
                <p className="text-muted">{show(a.people)} messaged · {show(a.tapped)} tapped · {show(a.followers)} followers{a.followersGained ? ` (${a.followersGained > 0 ? "+" : "−"}${show(Math.abs(a.followersGained))})` : ""}</p>
              </li>
            ))}
          </ul>
        </section>
      </>}
    </div>
  );
}

type Sort = "new" | "views" | "comments" | "leads";
function ReelsTab({ load, refresh, accounts }: { load: Load; refresh: number; accounts: string[] }) {
  const [account, setAccount] = useState(accounts[0] ?? "");
  const [sort, setSort] = useState<Sort>("new");
  const [now] = useState(() => Date.now());
  const { data, error, retry } = useView<Reels>(load, { view: "reels", account }, refresh);
  const reels = data && [...data.reels].sort((a, b) => sort === "new" ? b.postedAt.localeCompare(a.postedAt)
    : sort === "leads" ? b.leads - a.leads : (b.metrics?.[sort] ?? -1) - (a.metrics?.[sort] ?? -1));
  return (
    <div className="space-y-4">
      <Chips label="Account" value={account} onChange={setAccount} options={accounts.map((a) => ({ value: a, label: `@${a}` }))} />
      <Chips label="Sort by" value={sort} onChange={setSort} options={[{ value: "new", label: "Newest" }, { value: "views", label: "Most views" }, { value: "comments", label: "Most comments" }, { value: "leads", label: "Most leads" }]} />
      {error ? <Failed error={error} retry={retry} /> : !reels ? <Loading text="Getting live numbers from Instagram. This can take 10 seconds…" /> : <>
        <p className="text-sm text-muted">{reels.length} latest reels. Usual reel: {show(data.usualViews === null ? null : Math.round(data.usualViews))} views. Updated {time(data.fetchedAt)}.</p>
        {!reels.length && <p className="py-8 text-center text-sm">No reels on this account yet.</p>}
        <ul className="space-y-4">
          {reels.map((r) => {
            const m = r.metrics, ratio = m?.views && data.usualViews ? m.views / data.usualViews : null;
            const young = now - new Date(r.postedAt).getTime() < 2 * 86_400_000;
            const stats: [string, string][] = m ? [["Reach", show(m.reach)], ["Likes", show(m.likes)], ["Comments", show(m.comments)], ["Shares", show(m.shares)], ["Saves", show(m.saves)],
              ["Leads (DMs)", show(r.leads)], ["Tapped", show(r.tapped)], ["Avg watch", m.avgWatchSeconds === null ? "–" : `${m.avgWatchSeconds}s`], ["Skipped", m.skipRatePercent === null ? "–" : `${Math.round(m.skipRatePercent)}%`]] : [];
            return (
              <li key={r.id} className="rounded border border-border p-3">
                <div className="flex gap-3">
                  {/* eslint-disable-next-line @next/next/no-img-element -- short-lived Instagram CDN link */}
                  {r.thumbnailUrl && <img src={r.thumbnailUrl} alt="" loading="lazy" className="h-28 w-16 shrink-0 rounded bg-surface object-cover" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />}
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-muted">{time(r.postedAt)}{r.trial && <span className="ml-2 rounded bg-surface-hover px-2 py-0.5 font-medium text-foreground">Trial</span>}</p>
                    <p className="mt-1 line-clamp-2 break-words text-sm">{r.caption || "No caption"}</p>
                    <p className="mt-1"><strong className="text-2xl font-semibold">{show(m?.views)}</strong> <span className="text-sm text-muted">views</span></p>
                    {ratio !== null && <p className="text-sm">{ratio >= 1.5 ? `▲ ${ratio.toFixed(1)}× your usual` : ratio <= 0.5 && !young ? `▼ ${ratio.toFixed(1)}× your usual` : "About usual"}{young ? " · still growing" : ""}</p>}
                  </div>
                </div>
                {m ? <dl className="mt-3 grid grid-cols-3 gap-x-2 gap-y-3 border-t border-border pt-3">
                  {stats.map(([label, value]) => <div key={label}><dt className="text-xs text-muted">{label}</dt><dd className="font-semibold tabular-nums">{value}</dd></div>)}
                </dl> : <p className="mt-3 text-sm text-muted">Instagram has no numbers for this reel yet.</p>}
                {r.permalink && <a href={r.permalink} target="_blank" rel="noreferrer" className="mt-2 inline-flex min-h-10 items-center text-sm font-medium underline">Open on Instagram</a>}
              </li>
            );
          })}
        </ul>
        <p className="text-xs text-muted">Comments include your own replies. Leads are people who commented and were sent a DM. Skipped is the share who left in the first seconds; lower is better.</p>
      </>}
    </div>
  );
}

const STATUS: Record<string, [string, string]> = {
  SENT: ["✓ Sent", "text-success"], FAILED: ["✕ Failed", "text-error"], PENDING: ["Waiting", "text-muted"], NEEDS_HUMAN: ["Needs you", "text-error"],
};
type Show = "all" | "problems" | "untapped";
function MessagesTab({ load, refresh, accounts, start }: { load: Load; refresh: number; accounts: string[]; start: Show }) {
  const [kind, setKind] = useState<"campaign" | "ai">("campaign");
  const [filter, setFilter] = useState<Show>(start);
  const [account, setAccount] = useState("");
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const query: Record<string, string> = { view: "messages", kind, show: filter, ...(account ? { account } : {}), ...(search ? { search } : {}) };
  const key = JSON.stringify(query);
  const { data, error, retry } = useView<Messages>(load, query, refresh);
  const [more, setMore] = useState<{ of: Messages; rows: Message[]; next: string | null } | null>(null);
  const [moreError, setMoreError] = useState("");
  const [busy, setBusy] = useState(false);
  const extra = more && more.of === data ? more : null;
  const rows: Message[] = data ? [...data.rows, ...(extra?.rows ?? [])] : [];
  const next = extra ? extra.next : data?.next;

  useEffect(() => { const timer = setTimeout(() => setSearch(typed.trim()), 400); return () => clearTimeout(timer); }, [typed]);
  async function loadMore() {
    if (!data || !next) return;
    setBusy(true); setMoreError("");
    try { const page = await load<Messages>({ ...JSON.parse(key), before: next }); setMore({ of: data, rows: [...(extra?.rows ?? []), ...page.rows], next: page.next }); }
    catch (e) { setMoreError(message(e)); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-3">
      <Chips label="Type" value={kind} onChange={(k) => { setKind(k); if (filter === "untapped") setFilter("all"); }} options={[{ value: "campaign", label: "Campaign DMs" }, { value: "ai", label: "AI replies" }]} />
      <Chips label="Show" value={filter} onChange={setFilter} options={[{ value: "all", label: "All" }, { value: "problems", label: "Problems" }, ...(kind === "campaign" ? [{ value: "untapped" as const, label: "Didn't tap" }] : [])]} />
      <div className="grid grid-cols-2 gap-2">
        <input type="search" aria-label="Search username or message" placeholder="Search" value={typed} onChange={(e) => setTyped(e.target.value)} className="min-h-11 min-w-0 rounded border border-border px-3" />
        <select aria-label="Account" value={account} onChange={(e) => setAccount(e.target.value)} className="min-h-11 min-w-0 rounded border border-border bg-background px-2">
          <option value="">All accounts</option>{accounts.map((a) => <option key={a} value={a}>@{a}</option>)}
        </select>
      </div>
      {error ? <Failed error={error} retry={retry} /> : !data ? <Loading text="Loading…" /> : <>
        {!rows.length && <p className="py-8 text-center text-sm">{filter === "problems" ? "✓ No problems found." : "No messages match."}</p>}
        <ul className="divide-y divide-border border-y border-border">
          {rows.map((r) => {
            const [label, tone] = STATUS[r.status] ?? ["Skipped", "text-muted"];
            return (
              <li key={r.id} className="space-y-1 py-3 text-sm">
                <div className="flex items-start justify-between gap-3"><Person name={r.user} /><span className={`shrink-0 font-medium ${tone}`}>{label}</span></div>
                <p className="text-xs text-muted">@{r.account} · {time(r.at)}</p>
                <p className="break-words">“{r.wrote}”</p>
                {r.note && <p className={`break-words ${r.status === "FAILED" || r.status === "NEEDS_HUMAN" ? "text-error" : "text-muted"}`}>{r.note}</p>}
                {r.tapped !== null && <p className="text-muted">{r.tapped ? "✓ Tapped the button" : "Hasn't tapped the button"}</p>}
                {(r.dm || r.publicReply) && <details><summary className="flex min-h-10 cursor-pointer items-center font-medium underline">What we sent</summary>
                  {r.dm && <p className="panel mb-2 whitespace-pre-wrap break-words rounded p-3"><span className="block text-xs text-muted">DM</span>{r.dm}</p>}
                  {r.publicReply && <p className="panel whitespace-pre-wrap break-words rounded p-3"><span className="block text-xs text-muted">Public reply</span>{r.publicReply}</p>}
                </details>}
              </li>
            );
          })}
        </ul>
        {moreError && <p role="alert" className="text-sm text-error">{moreError}</p>}
        {next && <button type="button" disabled={busy} onClick={loadMore} className="min-h-11 w-full rounded border border-border text-sm font-medium disabled:opacity-50">{busy ? "Loading…" : "Show older"}</button>}
      </>}
    </div>
  );
}

type Tab = "views" | "overview" | "reels" | "messages";
const TABS: Record<Tab, string> = { views: "Views", overview: "Overview", reels: "Reels", messages: "DM logs" };
export function PhoneDashboard({ slug, unlocked: initial }: { slug: string; unlocked: boolean }) {
  const [unlocked, setUnlocked] = useState(initial);
  const [tab, setTab] = useState<Tab>("views");
  const [startShow, setStartShow] = useState<Show>("all");
  const [refresh, setRefresh] = useState(0);
  const [pulling, setPulling] = useState(false);
  const [pullError, setPullError] = useState("");
  const [accounts, setAccounts] = useState<string[] | null>(null);

  const load = useCallback(async <T,>(query: Record<string, string>): Promise<T> => {
    const response = await fetch(`/api/phone/${slug}/data?${new URLSearchParams(query)}`);
    const data = await response.json().catch(() => ({ error: "Something went wrong. Try again." }));
    if (response.status === 401) setUnlocked(false);
    if (!response.ok) throw new Error(data.error === "Internal error" ? "Something went wrong. Try again." : data.error);
    if (query.view === "views") setAccounts((data as { allAccounts: string[] }).allAccounts);
    return data as T;
  }, [slug]);

  // Coming back to the page after a while shows current numbers.
  useEffect(() => {
    let left = Date.now();
    const seen = () => { if (document.hidden) left = Date.now(); else if (Date.now() - left > 60_000) setRefresh((n) => n + 1); };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);

  async function pull() {
    setPulling(true); setPullError("");
    try {
      const response = await fetch(`/api/phone/${slug}/refresh`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) setUnlocked(false);
      if (!response.ok) throw new Error("Could not get live numbers. Try again.");
      if (data.failed.length) setPullError(`Instagram gave no new numbers for ${data.failed.map((a: string) => `@${a}`).join(", ")}. Try again in a minute.`);
      setRefresh((n) => n + 1);
    } catch (e) { setPullError(message(e)); }
    finally { setPulling(false); }
  }

  if (!unlocked) return <Pin slug={slug} onUnlock={() => setUnlocked(true)} />;
  const go = (next: Tab, show: Show = "all") => { setStartShow(show); setTab(next); window.scrollTo(0, 0); };
  return (
    <div className="mx-auto max-w-lg px-4 pb-28" style={{ paddingTop: "max(1rem, env(safe-area-inset-top))" }}>
      <header className="mb-3 flex items-center justify-between">
        <h1 className="text-xl font-semibold">{TABS[tab]}</h1>
        <div className="flex gap-4 text-sm">
          <button type="button" disabled={pulling} className="min-h-10 font-medium underline disabled:no-underline disabled:opacity-60" onClick={() => tab === "views" ? void pull() : setRefresh((n) => n + 1)}>{pulling ? "Getting live numbers…" : "Refresh"}</button>
          <button type="button" className="min-h-10 text-muted underline" onClick={() => void fetch(`/api/phone/${slug}/session`, { method: "DELETE" }).finally(() => setUnlocked(false))}>Lock</button>
        </div>
      </header>
      <main>
        {tab === "views" && pullError && <p role="alert" className="mb-3 rounded border border-error p-3 text-sm font-medium text-error">⚠ {pullError}</p>}
        {tab === "views" && <ViewsTab load={load} refresh={refresh} />}
        {tab === "overview" && <OverviewTab load={load} refresh={refresh} openProblems={() => go("messages", "problems")} />}
        {tab === "reels" && accounts && <ReelsTab load={load} refresh={refresh} accounts={accounts} />}
        {tab === "messages" && accounts && <MessagesTab load={load} refresh={refresh} accounts={accounts} start={startShow} />}
      </main>
      <nav aria-label="Reports" className="fixed inset-x-0 bottom-0 border-t border-border bg-background" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div className="mx-auto grid max-w-lg grid-cols-4">
          {(Object.keys(TABS) as Tab[]).map((t) => (
            <button key={t} type="button" disabled={!accounts && (t === "reels" || t === "messages")} aria-current={tab === t ? "page" : undefined} onClick={() => go(t)}
              className={`min-h-14 border-t-2 text-sm ${tab === t ? "border-accent font-semibold" : "border-transparent text-muted"}`}>{TABS[t]}</button>
          ))}
        </div>
      </nav>
    </div>
  );
}
