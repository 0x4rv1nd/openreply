"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";

export function PhoneDashboardSettings() {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/phone/settings").then((r) => r.json()).then((d) => setUrl(d.url ?? null)).catch(() => undefined);
  }, []);

  async function send(method: "PUT" | "DELETE") {
    setBusy(true); setNotice("");
    try {
      const response = await fetch("/api/phone/settings", {
        method, headers: { "Content-Type": "application/json" }, ...(method === "PUT" ? { body: JSON.stringify({ pin }) } : {}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (method === "PUT" && url) setNotice(t("PIN saved. Phones that were signed in need the new PIN."));
      setUrl(data.url); setPin("");
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <section className="panel rounded p-4 sm:p-6 space-y-4">
      <div>
        <h2 className="text-base font-semibold">{t("Phone dashboard")}</h2>
        <p className="mt-1 text-sm text-muted">{t("See reel performance and DM logs on your phone with a private link and a 6-digit PIN. It can only view, not change or send anything.")}</p>
      </div>
      {url && (
        <label className="block text-sm">{t("Private link")}
          <span className="mt-1 flex gap-2">
            <input readOnly value={url} onFocus={(e) => e.target.select()} className="min-w-0 flex-1 rounded border border-border bg-background p-2 text-sm" />
            <button type="button" className="rounded border border-border px-3 text-sm"
              onClick={() => navigator.clipboard.writeText(url).then(() => setNotice(t("Link copied."))).catch(() => undefined)}>{t("Copy")}</button>
          </span>
        </label>
      )}
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void send("PUT"); }}>
        <label className="text-sm">{url ? t("New 6-digit PIN") : t("Choose a 6-digit PIN")}
          <input inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} disabled={busy}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} className="mt-1 block w-36 rounded border border-border bg-background p-2 text-sm tabular-nums" />
        </label>
        <button disabled={busy || pin.length !== 6} className="rounded bg-accent px-4 py-2 text-sm text-white disabled:opacity-50">{url ? t("Change PIN") : t("Turn on")}</button>
      </form>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      <p className="text-xs text-muted">{t("Anyone with both the link and the PIN can read customers' names and messages.")}</p>
      {url && <button type="button" disabled={busy} className="text-sm text-error"
        onClick={() => { if (window.confirm(t("Turn off the phone dashboard? The link stops working for good."))) void send("DELETE"); }}>{t("Turn off phone dashboard")}</button>}
    </section>
  );
}
