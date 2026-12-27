"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";

type Key = { id: string; name: string; scopes: string[]; expiresAt: string; revokedAt: string | null; instagramAccountIds: string[]; facebookPageIds: string[] };
type Page = { id: string; name: string };
type Account = { id: string; username: string };
const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id];

export default function IntegrationsPage() {
  const { t, locale } = useI18n();
  const [keys, setKeys] = useState<Key[]>([]);
  const [name, setName] = useState("");
  const [days, setDays] = useState(30);
  const [withMessages, setWithMessages] = useState(false);
  const [withInsights, setWithInsights] = useState(true);
  const [withPosts, setWithPosts] = useState(false);
  const [pages, setPages] = useState<Page[]>([]);
  const [selectedPages, setSelectedPages] = useState<string[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [token, setToken] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    const response = await fetch("/api/integrations/keys");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    setKeys(data.keys);
  }

  useEffect(() => { void Promise.resolve().then(load).catch(e => setNotice(e.message)); }, []);
  useEffect(() => {
    fetch("/api/instagram/accounts").then(r => r.json())
      .then(d => { if (d.success) setAccounts(d.data.instagramAccounts); }).catch(() => undefined);
    fetch("/api/posts").then(r => r.json())
      .then(d => { if (d.success) setPages(d.data.facebookPages); }).catch(() => undefined);
  }, []);

  async function create() {
    const names = accounts.filter(a => selected.includes(a.id)).map(a => `@${a.username}`).join(", ");
    const prompt = withMessages
      ? t("Create a read-only key for {accounts}, valid {days} days? Anyone with this key can read their campaigns, DM logs and AI replies, including customers' messages.", { accounts: names, days })
      : t("Create a read-only key for {accounts}, valid {days} days? Anyone with this key can read their campaigns.", { accounts: names, days });
    const pageNames = pages.filter(p => selectedPages.includes(p.id)).map(p => p.name);
    const warning = withPosts
      ? `\n\n${t("It can also publish reels publicly, without asking you, on: {targets}", { targets: [names, ...pageNames].join(", ") })}` : "";
    if (!window.confirm(prompt + warning)) return;
    setBusy(true); setToken(""); setNotice("");
    try {
      const response = await fetch("/api/integrations/keys", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, days, instagramAccountIds: selected, ...(withPosts ? { facebookPageIds: selectedPages } : {}), scopes: [
          "campaigns:read", ...(withMessages ? ["messages:read"] : []), ...(withInsights ? ["insights:read"] : []), ...(withPosts ? ["posts:write"] : [])] }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setToken(data.token);
      await load();
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function revoke(key: Key) {
    if (!window.confirm(t("Revoke this key? Connected clients will lose access immediately."))) return;
    setBusy(true); setNotice("");
    try {
      const response = await fetch(`/api/integrations/keys?id=${encodeURIComponent(key.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error((await response.json()).error);
      setToken("");
      await load();
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function setKeyAccounts(key: Key, instagramAccountIds: string[]) {
    setBusy(true); setNotice("");
    try {
      const response = await fetch(`/api/integrations/keys?id=${encodeURIComponent(key.id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instagramAccountIds }),
      });
      if (!response.ok) throw new Error((await response.json()).error);
      await load();
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  const accountBoxes = (ids: string[], onChange: (ids: string[]) => void) => <fieldset className="space-y-1 text-sm">
    <legend>{t("Instagram accounts this key can read")}</legend>
    {accounts.map(a => <label key={a.id} className="flex items-center gap-2">
      <input type="checkbox" disabled={busy} checked={ids.includes(a.id)} onChange={() => onChange(toggle(ids, a.id))} />@{a.username}</label>)}
  </fieldset>;

  return <div className="mx-auto max-w-4xl space-y-6 p-6">
    <h1 className="text-2xl font-semibold">{t("API & MCP")}</h1>
    <p className="text-muted">{t("Workspace-scoped keys, read-only unless you allow publishing. No key can modify campaigns or send messages. Only admins and owners can manage keys.")}</p>
    {notice && <p role="status">{notice}</p>}
    <section className="space-y-3 rounded border border-border p-4">
      <label className="block">{t("Key name")}<input maxLength={100} disabled={busy} className="w-full rounded border border-border p-2" value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="block">{t("Key lifetime")}<select disabled={busy} value={days} onChange={e => setDays(Number(e.target.value))} className="ml-3 rounded border border-border p-2">
        {[30, 60, 90].map(value => <option key={value} value={value}>{t("{days} days", { days: value })}</option>)}
      </select></label>
      <p className="text-sm text-muted">{t("Applies only to new keys. Existing expiration dates do not change.")}</p>
      {accountBoxes(selected, setSelected)}
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" disabled={busy} checked={withInsights} onChange={e => setWithInsights(e.target.checked)} className="mt-1" />
        <span>{t("Also allow reading reel insights (insights:read).")}</span></label>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" disabled={busy} checked={withMessages} onChange={e => setWithMessages(e.target.checked)} className="mt-1" />
        <span>{t("Also allow reading DM logs and AI replies (messages:read). These include what customers wrote.")}</span></label>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" disabled={busy} checked={withPosts} onChange={e => setWithPosts(e.target.checked)} className="mt-1" />
        <span>{t("Also allow publishing, scheduling and cancelling reels on these accounts (posts:write).")}</span></label>
      {withPosts && pages.length > 0 && <fieldset className="space-y-1 text-sm">
        <legend>{t("Facebook Pages this key can publish to")}</legend>
        {pages.map(p => <label key={p.id} className="flex items-center gap-2">
          <input type="checkbox" disabled={busy} checked={selectedPages.includes(p.id)} onChange={() => setSelectedPages(toggle(selectedPages, p.id))} />{p.name}</label>)}
      </fieldset>}
      <button disabled={busy || !name.trim() || !selected.length} onClick={create} className="rounded bg-accent px-4 py-2 text-white disabled:opacity-50">{t("Create key for {days} days", { days })}</button>
      {token && <div role="status" className="space-y-2">
        <p>{t("Shown once. Store securely; never put keys in URLs, screenshots or GitHub.")}</p>
        <input aria-label={t("New service key")} type="password" readOnly value={token} className="w-full rounded border border-border p-2" />
        <button onClick={() => navigator.clipboard.writeText(token).catch(() => setNotice(t("Could not copy key. Use a secure HTTPS connection.")))}>{t("Copy")}</button>
        <button className="ml-4" onClick={() => setToken("")}>{t("Hide key")}</button>
      </div>}
    </section>
    <section className="space-y-3">{keys.map(key => <div key={key.id} className="rounded border border-border p-4">
      <strong>{key.name}</strong>
      <p className="text-sm">{(key.scopes ?? ["campaigns:read"]).join(", ")} · {t("Expires: {date}", { date: new Date(key.expiresAt).toLocaleDateString(locale) })}</p>
      {!key.revokedAt && (key.instagramAccountIds?.length
        ? accountBoxes(key.instagramAccountIds, ids => void setKeyAccounts(key, ids))
        : <p className="text-sm">{t("All accounts in the workspace")}</p>)}
      {!!key.facebookPageIds?.length && <p className="text-sm">{t("Facebook Pages this key can publish to")}: {pages.filter(p => key.facebookPageIds.includes(p.id)).map(p => p.name).join(", ")}</p>}
      {key.revokedAt ? <span>{t("Revoked")}</span> : <button disabled={busy} onClick={() => revoke(key)} className="text-red-500">{t("Revoke key")}</button>}
    </div>)}</section>
    <section className="space-y-2 text-sm">
      <h2 className="font-semibold">{t("Connection")}</h2>
      <p>MCP: <code>/api/mcp</code> · REST: <code>/api/v1/campaigns</code></p>
      <p>{t("Streamable HTTP with an Authorization: Bearer header. This server does not provide OAuth; use a client that supports custom headers.")}</p>
      <p>{t("Campaign lists are limited to 100. Use get_campaign for complete settings and destination links; clicks are raw requests, not unique recipients.")}</p>
      <p>{t("With messages:read, list_dm_logs and list_ai_replies return up to 100 rows, newest first.")}</p>
    </section>
  </div>;
}
