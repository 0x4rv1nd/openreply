"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";
import type { StaticMessageKey } from "@/lib/i18n";
import type { AiReplyDraft } from "@/lib/ai/reply";

type Mode = "OFF" | "DRAFT" | "AUTO";
type ReplyStatus = "PENDING" | "SENT" | "SKIPPED" | "NEEDS_HUMAN" | "FAILED";

interface AiSettingsData {
  configured: boolean;
  mode: Mode;
  businessInfo: string;
  recent: Array<{
    id: string;
    messageText: string;
    replyText: string | null;
    status: ReplyStatus;
    reason: string | null;
    createdAt: string;
  }>;
}

const MODES: Array<{ value: Mode; label: StaticMessageKey; help: StaticMessageKey }> = [
  { value: "OFF", label: "Off", help: "The AI does nothing." },
  {
    value: "DRAFT",
    label: "Drafts only",
    help: "Adds a Draft with AI button to the Inbox. A person checks and sends every reply.",
  },
  {
    value: "AUTO",
    label: "Reply automatically",
    help: "Also answers new Instagram messages that no campaign matched. It stops when your team writes in the chat, and leaves complaints, payments and unknown facts to you.",
  },
];

const STATUS: Record<ReplyStatus, { label: StaticMessageKey; className: string }> = {
  PENDING: { label: "Pending", className: "bg-warning/10 text-warning" },
  SENT: { label: "Sent", className: "bg-success/10 text-success" },
  SKIPPED: { label: "No reply sent", className: "bg-surface-hover text-muted" },
  NEEDS_HUMAN: { label: "Needs your reply", className: "bg-warning/10 text-warning" },
  FAILED: { label: "Failed", className: "bg-error/10 text-error" },
};

const inputClass =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none";
const secondaryButton =
  "rounded border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-surface-hover disabled:opacity-50";

async function call(path: string, method = "GET", body?: unknown) {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    ...(body
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  const result = await response.json();
  if (!result.success) throw new Error(result.error);
  return result.data;
}

export function AiRepliesSettings({ canManage }: { canManage: boolean }) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<AiSettingsData | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [mode, setMode] = useState<Mode>("DRAFT");
  const [businessInfo, setBusinessInfo] = useState("");
  const [sample, setSample] = useState("");
  const [draft, setDraft] = useState<AiReplyDraft | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const show = useCallback((next: AiSettingsData) => {
    setData(next);
    setMode(next.configured ? next.mode : "DRAFT");
    setBusinessInfo(next.businessInfo);
  }, []);

  useEffect(() => {
    call("/api/ai/settings")
      .then(show)
      .catch(() => setError(t("Could not load AI settings.")));
  }, [show, t]);

  async function run(kind: "save" | "test" | "remove", work: () => Promise<void>) {
    setBusy(kind);
    setError("");
    setSaved(false);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t("Something went wrong. Please try again."));
    } finally {
      setBusy(null);
    }
  }

  const save = () =>
    run("save", async () => {
      await call("/api/ai/settings", "PUT", {
        mode,
        businessInfo,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setApiKey("");
      show(await call("/api/ai/settings"));
      setSaved(true);
    });

  const changed = data
    ? Boolean(apiKey.trim()) || mode !== data.mode || businessInfo.trim() !== data.businessInfo
    : false;

  return (
    <section className="panel rounded p-4 sm:p-6" aria-labelledby="ai-replies-heading">
      <h2 id="ai-replies-heading" className="text-base font-semibold">{t("AI replies")}</h2>
      <p className="mt-1 text-sm text-muted">
        {t("Gemini reads the customer's message and writes an answer from your business information. Messages you draft or answer with AI are sent to Google.")}
      </p>

      {error && <p role="alert" className="mt-4 text-sm text-error">{error}</p>}

      {!canManage ? (
        <p className="mt-4 text-sm text-muted">{t("Ask your workspace owner or admin to set up AI replies.")}</p>
      ) : data && (
        <form
          className="mt-5 space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="space-y-2">
            <label htmlFor="gemini-key" className="block text-sm font-medium">{t("Gemini API key")}</label>
            <input
              id="gemini-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              required={!data.configured}
              placeholder={data.configured ? t("Saved. Enter a new key to replace it.") : ""}
              className={inputClass}
            />
            <p className="text-xs text-muted">
              {t("Stored encrypted and never shown again.")}{" "}
              <a
                href="https://aistudio.google.com/api-keys"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                {t("Get a key from Google AI Studio")}
              </a>
            </p>
          </div>

          <div className="space-y-2">
            <label htmlFor="business-info" className="block text-sm font-medium">{t("Business information")}</label>
            <textarea
              id="business-info"
              value={businessInfo}
              onChange={(e) => setBusinessInfo(e.target.value)}
              rows={8}
              maxLength={10_000}
              placeholder={t("What you sell, sizes, prices, delivery areas, warranty, phone number, website")}
              className={inputClass}
            />
            <p className="text-xs text-muted">
              {t("The AI may only state facts written here. Anything else is passed to your team.")}
            </p>
          </div>

          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">{t("What the AI may do")}</legend>
            {MODES.map((option) => (
              <label key={option.value} className="flex cursor-pointer items-start gap-3">
                <input
                  type="radio"
                  name="ai-mode"
                  value={option.value}
                  checked={mode === option.value}
                  onChange={() => setMode(option.value)}
                  className="mt-1"
                />
                <span>
                  <span className="block text-sm text-foreground">{t(option.label)}</span>
                  <span className="block text-xs text-muted">{t(option.help)}</span>
                </span>
              </label>
            ))}
          </fieldset>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={busy !== null || !changed}
              className="rounded bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {busy === "save" ? t("Saving…") : t("Save AI settings")}
            </button>
            {data.configured && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => {
                  if (!confirm(t("Remove the Gemini key and turn off AI replies? Your business information is deleted too."))) return;
                  void run("remove", async () => {
                    await call("/api/ai/settings", "DELETE");
                    setDraft(null);
                    show(await call("/api/ai/settings"));
                  });
                }}
                className={secondaryButton}
              >
                {t("Remove AI settings")}
              </button>
            )}
            {saved && !changed && <span role="status" className="text-sm text-success">{t("Saved")}</span>}
          </div>
        </form>
      )}

      {data?.configured && (
        <div className="mt-6 space-y-3 border-t border-border pt-5">
          <label htmlFor="ai-sample" className="block text-sm font-medium">{t("Try a customer message")}</label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="ai-sample"
              value={sample}
              maxLength={1000}
              onChange={(e) => setSample(e.target.value)}
              className={inputClass}
            />
            <button
              type="button"
              disabled={busy !== null || !sample.trim()}
              onClick={() =>
                void run("test", async () => {
                  setDraft(null);
                  setDraft(await call("/api/ai/draft", "POST", { sampleMessage: sample }));
                })
              }
              className={`${secondaryButton} shrink-0`}
            >
              {busy === "test" ? t("Writing…") : t("Show the reply")}
            </button>
          </div>
          <p className="text-xs text-muted">{t("Uses your saved information. Nothing is sent to a customer.")}</p>
          {draft && (
            <div className="rounded border border-border bg-surface p-3 text-sm">
              <p className="whitespace-pre-wrap break-words">{draft.reply}</p>
              <p className="mt-2 text-xs text-muted">
                {draft.action === "none"
                  ? t("Automatic mode would send nothing: no reply needed.")
                  : draft.action === "human" || draft.unsupported.length || draft.tooLong
                    ? t("Automatic mode would leave this one to your team.")
                    : t("Automatic mode would send this.")}
              </p>
              {draft.unsupported.length > 0 && (
                <p className="mt-1 text-xs text-warning">
                  {t("Not in your business information: {items}", { items: draft.unsupported.join(", ") })}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {data && data.recent.length > 0 && (
        <div className="mt-6 border-t border-border pt-5">
          <h3 className="text-sm font-medium">{t("Latest messages the AI read")}</h3>
          <ul className="mt-3 divide-y divide-border">
            {data.recent.map((item) => (
              <li key={item.id} className="space-y-1 py-3 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 break-words text-foreground">{item.messageText}</p>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATUS[item.status].className}`}>
                    {t(STATUS[item.status].label)}
                  </span>
                </div>
                {item.replyText && (
                  <p className="whitespace-pre-wrap break-words text-muted">{item.replyText}</p>
                )}
                <p className="text-xs text-muted">
                  {new Date(item.createdAt).toLocaleString(locale)}
                  {item.reason ? ` · ${item.reason}` : ""}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
