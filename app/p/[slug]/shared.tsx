"use client";

import { useEffect, useState } from "react";

export type Load = <T>(query: Record<string, string>) => Promise<T>;

const number = new Intl.NumberFormat("en-IN");
export const show = (value: number | null | undefined) => (value == null ? "–" : number.format(value));
export const time = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
export const day = (date: string, long = false) => new Date(`${date}T12:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short", ...(long ? { weekday: "short" } : {}) });
export const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "–");
export const message = (error: unknown) => (error instanceof TypeError ? "No connection. Check your internet and try again." : (error as Error).message);

export function Chips<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void }) {
  return (
    <div role="group" aria-label={label} className="-mx-4 flex gap-2 overflow-x-auto px-4 py-1">
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}
          className={`min-h-10 shrink-0 rounded-full border px-4 text-sm ${o.value === value ? "border-foreground bg-foreground text-white" : "border-border bg-background"}`}>{o.label}</button>
      ))}
    </div>
  );
}

export const Failed = ({ error, retry }: { error: string; retry: () => void }) => (
  <div role="alert" className="panel rounded p-4 text-sm"><p>{error}</p><button type="button" onClick={retry} className="mt-2 min-h-10 font-medium underline">Try again</button></div>
);
export const Loading = ({ text }: { text: string }) => <p role="status" className="py-10 text-center text-sm text-muted">{text}</p>;
export const Person = ({ name }: { name: string | null }) => name
  ? <a href={`https://www.instagram.com/${encodeURIComponent(name)}/`} target="_blank" rel="noreferrer" className="break-all font-semibold underline decoration-border-hover underline-offset-2">@{name}</a>
  : <span className="font-semibold">Name not available</span>;

/** Loads a view, reloads on refresh, and ignores answers that arrive too late. */
export function useView<T>(load: Load, query: Record<string, string>, refresh: number) {
  const key = JSON.stringify(query);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key: "" });
  const [retries, setRetries] = useState(0);
  useEffect(() => {
    let current = true;
    load<T>(JSON.parse(key)).then((data) => current && setState({ key, data }), (e) => current && setState({ key, error: message(e) }));
    return () => { current = false; };
  }, [load, key, refresh, retries]);
  const fresh = state.key === key;
  return { data: fresh ? state.data : undefined, error: fresh ? state.error : undefined, retry: () => { setState({ key: "" }); setRetries((n) => n + 1); } };
}

export function DailyChart({ daily, title, unit }: { daily: { date: string; count: number }[]; title: string; unit: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  const top = Math.max(...daily.map((d) => d.count), 1);
  const active = daily.find((d) => d.date === picked) ?? daily[daily.length - 1];
  return (
    <section aria-labelledby="daily">
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="daily" className="font-semibold">{title}</h2>
        <p aria-live="polite" className="text-sm"><strong className="tabular-nums">{show(active.count)}</strong> <span className="text-muted">{day(active.date, true)}</span></p>
      </div>
      <div className="mt-3 flex h-32 items-stretch border-b border-border">
        {daily.map((d) => (
          <button key={d.date} type="button" aria-label={`${day(d.date, true)}: ${show(d.count)} ${unit}`} aria-pressed={d === active}
            onClick={() => setPicked(d.date)} onPointerEnter={() => setPicked(d.date)} onFocus={() => setPicked(d.date)} className="flex min-w-0 flex-1 items-end justify-center px-px">
            <span className="w-full max-w-6 rounded-t bg-accent-hover" style={{ height: `${(d.count / top) * 100}%`, opacity: d === active ? 1 : 0.55 }} />
          </button>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-xs text-muted"><span>{day(daily[0].date)}</span><span>{day(daily[daily.length - 1].date)}</span></div>
    </section>
  );
}
