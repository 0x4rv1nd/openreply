"use client";

/**
 * Posts
 *
 * Schedule photos, videos, reels and stories to Instagram accounts, Facebook
 * Pages and YouTube channels. The worker publishes them at the chosen time.
 */

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useI18n } from "@/lib/i18n/provider";
import type { StaticMessageKey } from "@/lib/i18n";

type Kind = "POST" | "REEL" | "STORY";
type PostStatus = "SCHEDULED" | "PUBLISHING" | "PUBLISHED" | "PARTIAL" | "FAILED";
type TargetStatus = "PENDING" | "PUBLISHED" | "FAILED";
type Platform = "INSTAGRAM" | "FACEBOOK" | "YOUTUBE";
type TrialGraduation = "MANUAL" | "SS_PERFORMANCE";

interface PostsData {
  canManage: boolean;
  facebookAvailable: boolean;
  instagramAccounts: Array<{ id: string; username: string }>;
  facebookPages: Array<{ id: string; name: string }>;
  youtubeAvailable: boolean;
  youtubeChannels: Array<{ id: string; title: string }>;
  posts: Array<{
    id: string;
    kind: Kind;
    caption: string;
    trialGraduation: TrialGraduation | null;
    status: PostStatus;
    scheduledAt: string;
    media: Array<{ id: string; kind: "IMAGE" | "VIDEO"; url: string }>;
    targets: Array<{
      id: string;
      platform: Platform;
      name: string | null;
      status: TargetStatus;
      permalink: string | null;
      error: string | null;
    }>;
  }>;
}

interface Upload {
  key: string;
  name: string;
  kind: "IMAGE" | "VIDEO";
  preview: string;
  progress: number;
  id?: string;
  error?: string;
}

const KINDS: Array<{ value: Kind; label: StaticMessageKey; help: StaticMessageKey }> = [
  { value: "POST", label: "Post", help: "One photo or video, or up to 10 for a carousel." },
  { value: "REEL", label: "Reel", help: "One vertical video, 3 seconds to 15 minutes." },
  { value: "STORY", label: "Story", help: "One photo or a video up to 60 seconds. Stories have no caption." },
];

const POST_STATUS: Record<PostStatus, { label: StaticMessageKey; className: string }> = {
  SCHEDULED: { label: "Scheduled", className: "bg-accent/10 text-accent" },
  PUBLISHING: { label: "Publishing", className: "bg-warning/10 text-warning" },
  PUBLISHED: { label: "Published", className: "bg-success/10 text-success" },
  PARTIAL: { label: "Partly published", className: "bg-warning/10 text-warning" },
  FAILED: { label: "Failed", className: "bg-error/10 text-error" },
};

const TARGET_STATUS: Record<TargetStatus, StaticMessageKey> = {
  PENDING: "Waiting",
  PUBLISHED: "Published",
  FAILED: "Failed",
};

const FACEBOOK_NOTICES: Record<string, StaticMessageKey> = {
  denied: "Facebook connection was cancelled.",
  invalid: "Facebook connection failed. Try again.",
  error: "Facebook connection failed. Try again.",
  forbidden: "Only workspace owners and admins can connect Pages.",
  none: "No Pages found. Make sure you manage the Page and allowed OpenReply to use it.",
  misconfigured: "The Facebook app settings are missing on the server.",
};

const YOUTUBE_NOTICES: Record<string, StaticMessageKey> = {
  denied: "YouTube connection was cancelled.",
  invalid: "YouTube connection failed. Try again.",
  error: "YouTube connection failed. Try again.",
  forbidden: "Only workspace owners and admins can connect channels.",
  none: "No YouTube channel found for that Google account. Create a channel first, or pick the brand account that owns it.",
  scope: "Allow OpenReply to upload videos, then connect again.",
  misconfigured: "The Google app settings for YouTube are missing on the server.",
};

const PLATFORM_LABEL: Record<Platform, StaticMessageKey> = {
  INSTAGRAM: "Instagram",
  FACEBOOK: "Facebook",
  YOUTUBE: "YouTube",
};

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const VIDEO_TYPES = ["video/mp4", "video/quicktime"];

const inputClass =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none";
const secondaryButton =
  "rounded border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-surface-hover disabled:opacity-50";

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    ...(body
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(result?.error ?? "Request failed");
  return result.data as T;
}

function uploadFile(file: File, onProgress: (percent: number) => void) {
  return new Promise<{ id: string }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/posts/media?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader("Content-Type", file.type);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      let result: { success?: boolean; data?: { id: string }; error?: string } | null = null;
      try {
        result = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status < 300 && result?.success && result.data) resolve(result.data);
      else reject(new Error(result?.error ?? "Upload failed"));
    };
    xhr.onerror = () => reject(new Error("Upload failed"));
    xhr.send(file);
  });
}

/** "2026-12-18T10:30" in the browser's time zone, for a datetime-local input. */
function localInputValue(date: Date) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ConnectionNotice() {
  const { t } = useI18n();
  const params = useSearchParams();
  const count = params.get("count") ?? "0";
  const facebook = params.get("facebook");
  const youtube = params.get("youtube");
  if (facebook === "connected" || youtube === "connected")
    return (
      <p role="status" className="text-sm text-success">
        {facebook
          ? t("Facebook Pages connected: {count}", { count })
          : t("YouTube channels connected: {count}", { count })}
      </p>
    );
  const notice = facebook ? FACEBOOK_NOTICES[facebook] : youtube ? YOUTUBE_NOTICES[youtube] : undefined;
  return notice ? <p role="alert" className="text-sm text-error">{t(notice)}</p> : null;
}

export default function PostsPage() {
  const { t } = useI18n();
  const [data, setData] = useState<PostsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind>("POST");
  const [caption, setCaption] = useState("");
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [instagramIds, setInstagramIds] = useState<string[]>([]);
  const [facebookIds, setFacebookIds] = useState<string[]>([]);
  const [youtubeIds, setYoutubeIds] = useState<string[]>([]);
  const [trial, setTrial] = useState<TrialGraduation | null>(null);
  const [when, setWhen] = useState<"now" | "later">("now");
  const [scheduledLocal, setScheduledLocal] = useState(() =>
    localInputValue(new Date(Date.now() + 60 * 60_000))
  );
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setData(await call<PostsData>("/api/posts"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(first);
  }, [load]);

  // Refresh while something is waiting to go out.
  const pending = data?.posts.some((p) => p.status === "SCHEDULED" || p.status === "PUBLISHING");
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, [pending, load]);

  const maxFiles = kind === "POST" ? 10 : 1;
  const accept =
    kind === "REEL" ? VIDEO_TYPES.join(",") : [...IMAGE_TYPES, ...VIDEO_TYPES].join(",");

  function update(key: string, change: Partial<Upload>) {
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...change } : u)));
  }

  function addFiles(files: FileList | null) {
    if (!files) return;
    setNotice(null);
    const room = maxFiles - uploads.length;
    for (const file of Array.from(files).slice(0, Math.max(room, 0))) {
      const isVideo = VIDEO_TYPES.includes(file.type);
      if (!isVideo && !IMAGE_TYPES.includes(file.type)) {
        setNotice(t("Use a JPEG, PNG or WebP photo, or an MP4 or MOV video."));
        continue;
      }
      const upload: Upload = {
        key: `${file.name}-${file.size}-${Math.random()}`,
        name: file.name,
        kind: isVideo ? "VIDEO" : "IMAGE",
        preview: URL.createObjectURL(file),
        progress: 0,
      };
      setUploads((list) => [...list, upload]);
      uploadFile(file, (progress) => update(upload.key, { progress }))
        .then(({ id }) => update(upload.key, { id, progress: 100 }))
        .catch((e: Error) => update(upload.key, { error: e.message }));
    }
    if (fileInput.current) fileInput.current.value = "";
  }

  function removeUpload(upload: Upload) {
    URL.revokeObjectURL(upload.preview);
    setUploads((list) => list.filter((u) => u.key !== upload.key));
    if (upload.id) void call(`/api/posts/media/${upload.id}`, "DELETE").catch(() => undefined);
  }

  function changeKind(next: Kind) {
    setKind(next);
    for (const upload of uploads.slice(next === "POST" ? 10 : 1)) removeUpload(upload);
  }

  const uploading = uploads.some((u) => !u.id && !u.error);
  const failedUpload = uploads.some((u) => u.error);
  const targets = instagramIds.length + facebookIds.length + youtubeIds.length;
  const trialPossible = kind === "REEL" && instagramIds.length > 0;

  async function submit() {
    setSubmitting(true);
    setNotice(null);
    try {
      await call("/api/posts", "POST", {
        kind,
        caption: kind === "STORY" ? "" : caption,
        mediaIds: uploads.map((u) => u.id),
        instagramAccountIds: instagramIds,
        facebookPageIds: facebookIds,
        youtubeChannelIds: youtubeIds,
        trialGraduation: trialPossible ? trial : null,
        scheduledAt: when === "later" ? new Date(scheduledLocal).toISOString() : null,
      });
      uploads.forEach((u) => URL.revokeObjectURL(u.preview));
      setUploads([]);
      setCaption("");
      setNotice(when === "now" ? t("Publishing now. This page updates when it is done.") : t("Scheduled."));
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function removePost(id: string, status: PostStatus) {
    const question =
      status === "SCHEDULED"
        ? t("Cancel this scheduled post?")
        : t("Remove this post from the list? It stays where it was published.");
    if (!confirm(question)) return;
    try {
      await call(`/api/posts/${id}`, "DELETE");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function disconnectPage(id: string) {
    if (!confirm(t("Disconnect this Facebook Page? Scheduled posts to it will fail."))) return;
    try {
      await call(`/api/facebook/pages/${id}`, "DELETE");
      setFacebookIds((ids) => ids.filter((x) => x !== id));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function disconnectChannel(id: string) {
    if (!confirm(t("Disconnect this YouTube channel? Scheduled posts to it will fail."))) return;
    try {
      await call(`/api/youtube/channels/${id}`, "DELETE");
      setYoutubeIds((ids) => ids.filter((x) => x !== id));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const toggle = (list: string[], id: string) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  return (
    <div className="space-y-6">
      <Suspense fallback={null}>
        <ConnectionNotice />
      </Suspense>
      {error && <p role="alert" className="text-sm text-error">{error}</p>}

      {data && !data.canManage && (
        <p className="text-sm text-muted">{t("Ask your workspace owner or admin to create posts.")}</p>
      )}

      {data?.canManage && (
        <section className="panel rounded p-4 sm:p-6" aria-labelledby="new-post-heading">
          <h2 id="new-post-heading" className="text-base font-semibold">{t("New post")}</h2>
          <p className="mt-1 text-sm text-muted">
            {t("Publish now or at a set time to your Instagram accounts, Facebook Pages and YouTube channels.")}
          </p>

          <form
            className="mt-5 space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{t("Type")}</legend>
              <div className="flex flex-wrap gap-2">
                {KINDS.map((option) => (
                  <label
                    key={option.value}
                    className={`cursor-pointer rounded-lg border px-3 py-1.5 text-sm ${
                      kind === option.value
                        ? "border-accent/40 bg-accent/10 text-accent"
                        : "border-border text-muted hover:text-foreground"
                    }`}
                  >
                    <input
                      type="radio"
                      name="post-kind"
                      value={option.value}
                      checked={kind === option.value}
                      onChange={() => changeKind(option.value)}
                      className="sr-only"
                    />
                    {t(option.label)}
                  </label>
                ))}
              </div>
              <p className="text-xs text-muted">{t(KINDS.find((k) => k.value === kind)!.help)}</p>
            </fieldset>

            <div className="space-y-2">
              <span className="block text-sm font-medium">{t("Photos and videos")}</span>
              <div className="flex flex-wrap gap-3">
                {uploads.map((upload) => (
                  <div key={upload.key} className="relative h-28 w-24 overflow-hidden rounded border border-border bg-surface">
                    {upload.kind === "VIDEO" ? (
                      <video src={upload.preview} muted playsInline className="h-full w-full object-cover" />
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={upload.preview} alt={upload.name} className="h-full w-full object-cover" />
                    )}
                    <div className="absolute inset-x-0 bottom-0 bg-black/60 px-1 py-0.5 text-[10px] text-white">
                      {upload.error ? t("Failed") : upload.id ? t("Ready") : `${upload.progress}%`}
                    </div>
                    <button
                      type="button"
                      onClick={() => removeUpload(upload)}
                      aria-label={t("Remove")}
                      className="absolute right-1 top-1 rounded bg-black/60 px-1.5 text-xs text-white"
                    >
                      ×
                    </button>
                  </div>
                ))}
                {uploads.length < maxFiles && (
                  <button
                    type="button"
                    onClick={() => fileInput.current?.click()}
                    className="flex h-28 w-24 items-center justify-center rounded border border-dashed border-border text-xs text-muted hover:text-foreground"
                  >
                    {t("+ Add")}
                  </button>
                )}
              </div>
              <input
                ref={fileInput}
                type="file"
                accept={accept}
                multiple={maxFiles > 1}
                onChange={(e) => addFiles(e.target.files)}
                className="hidden"
              />
              {uploads.filter((u) => u.error).map((u) => (
                <p key={u.key} role="alert" className="text-xs text-error">{u.name}: {u.error}</p>
              ))}
              <p className="text-xs text-muted">
                {t("Photos are converted to JPEG. Instagram feed photos must be between portrait 4:5 and landscape 1.91:1. Videos: MP4 or MOV, up to 300 MB.")}
              </p>
            </div>

            {kind !== "STORY" && (
              <div className="space-y-2">
                <label htmlFor="post-caption" className="block text-sm font-medium">{t("Caption")}</label>
                <textarea
                  id="post-caption"
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  rows={5}
                  maxLength={2200}
                  className={inputClass}
                />
                <p className="text-xs text-muted">{caption.length} / 2200</p>
              </div>
            )}

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{t("Post to")}</legend>
              {data.instagramAccounts.map((account) => (
                <label key={account.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={instagramIds.includes(account.id)}
                    onChange={() => setInstagramIds((ids) => toggle(ids, account.id))}
                  />
                  {t("Instagram")} · @{account.username}
                </label>
              ))}
              {data.facebookPages.map((page) => (
                <div key={page.id} className="flex items-center gap-2 text-sm">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={facebookIds.includes(page.id)}
                      onChange={() => setFacebookIds((ids) => toggle(ids, page.id))}
                    />
                    {t("Facebook")} · {page.name}
                  </label>
                  <button
                    type="button"
                    onClick={() => void disconnectPage(page.id)}
                    className="text-xs text-muted underline underline-offset-4 hover:text-foreground"
                  >
                    {t("Disconnect")}
                  </button>
                </div>
              ))}
              {data.youtubeChannels.map((channel) => (
                <div key={channel.id} className="flex items-center gap-2 text-sm">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={youtubeIds.includes(channel.id)}
                      onChange={() => setYoutubeIds((ids) => toggle(ids, channel.id))}
                    />
                    {t("YouTube")} · {channel.title}
                  </label>
                  <button
                    type="button"
                    onClick={() => void disconnectChannel(channel.id)}
                    className="text-xs text-muted underline underline-offset-4 hover:text-foreground"
                  >
                    {t("Disconnect")}
                  </button>
                </div>
              ))}
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {data.facebookAvailable && (
                  <a href="/api/facebook/connect" className="inline-block text-sm text-accent underline underline-offset-4">
                    {data.facebookPages.length ? t("Connect another Facebook Page") : t("Connect a Facebook Page")}
                  </a>
                )}
                {data.youtubeAvailable && (
                  <a href="/api/youtube/connect" className="inline-block text-sm text-accent underline underline-offset-4">
                    {data.youtubeChannels.length ? t("Connect another YouTube channel") : t("Connect a YouTube channel")}
                  </a>
                )}
              </div>
              <p className="text-xs text-muted">
                {t("Facebook only allows posting to Pages, not to personal profiles. If Instagram refuses to publish, reconnect the account in Settings to allow content publishing.")}
              </p>
              {data.youtubeChannels.length > 0 && (
                <p className="text-xs text-muted">
                  {t("YouTube takes one video per post, published as public. The caption's first line is the title. Vertical videos up to 3 minutes appear as Shorts.")}
                </p>
              )}
            </fieldset>

            {trialPossible && (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">{t("Trial reel")}</legend>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={trial !== null}
                    onChange={(e) => setTrial(e.target.checked ? "MANUAL" : null)}
                  />
                  <span>
                    {t("Post to Instagram as a trial reel")}
                    <span className="block text-xs text-muted">
                      {t("Instagram shows it to people who don't follow you first. It doesn't appear on your profile or to followers until it is shared with them.")}
                    </span>
                  </span>
                </label>
                {trial !== null && (
                  <div className="space-y-1 pl-6">
                    <label className="flex items-center gap-2 text-sm">
                      <input type="radio" name="trial" checked={trial === "MANUAL"} onChange={() => setTrial("MANUAL")} />
                      {t("I'll share it with followers myself in the Instagram app")}
                    </label>
                    <label className="flex items-center gap-2 text-sm">
                      <input type="radio" name="trial" checked={trial === "SS_PERFORMANCE"} onChange={() => setTrial("SS_PERFORMANCE")} />
                      {t("Share it with followers automatically if it performs well")}
                    </label>
                  </div>
                )}
              </fieldset>
            )}

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{t("When")}</legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="when" checked={when === "now"} onChange={() => setWhen("now")} />
                {t("Publish now")}
              </label>
              <label className="flex flex-wrap items-center gap-2 text-sm">
                <input type="radio" name="when" checked={when === "later"} onChange={() => setWhen("later")} />
                {t("Schedule for")}
                <input
                  type="datetime-local"
                  value={scheduledLocal}
                  onChange={(e) => {
                    setScheduledLocal(e.target.value);
                    setWhen("later");
                  }}
                  className={`${inputClass} w-auto`}
                />
              </label>
            </fieldset>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={submitting || uploading || failedUpload || targets === 0}
                className="rounded bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {submitting
                  ? t("Saving…")
                  : when === "now"
                    ? t("Publish now")
                    : t("Schedule post")}
              </button>
              {uploading && <span className="text-sm text-muted">{t("Uploading…")}</span>}
              {failedUpload && <span className="text-sm text-error">{t("Remove the failed upload first.")}</span>}
              {notice && <span role="status" className="text-sm">{notice}</span>}
            </div>
          </form>
        </section>
      )}

      <section className="panel rounded p-4 sm:p-6" aria-labelledby="posts-heading">
        <h2 id="posts-heading" className="text-base font-semibold">{t("Scheduled and recent posts")}</h2>
        {data && data.posts.length === 0 && (
          <p className="mt-3 text-sm text-muted">{t("No posts yet.")}</p>
        )}
        <ul className="mt-4 divide-y divide-border">
          {data?.posts.map((post) => (
            <li key={post.id} className="flex flex-col gap-3 py-4 sm:flex-row">
              <div className="flex shrink-0 gap-1">
                {post.media.slice(0, 3).map((item) =>
                  item.kind === "VIDEO" ? (
                    <video key={item.id} src={item.url} muted playsInline preload="metadata" className="h-16 w-14 rounded object-cover" />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img key={item.id} src={item.url} alt="" className="h-16 w-14 rounded object-cover" />
                  )
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{new Date(post.scheduledAt).toLocaleString()}</span>
                  <span className="text-muted">{t(KINDS.find((k) => k.value === post.kind)!.label)}</span>
                  {post.trialGraduation && (
                    <span className="rounded bg-accent/10 px-2 py-0.5 text-xs text-accent">{t("Trial reel")}</span>
                  )}
                  <span className={`rounded px-2 py-0.5 text-xs ${POST_STATUS[post.status].className}`}>
                    {t(POST_STATUS[post.status].label)}
                  </span>
                </div>
                {post.caption && <p className="line-clamp-2 whitespace-pre-wrap break-words text-sm text-muted">{post.caption}</p>}
                <ul className="space-y-0.5 text-xs">
                  {post.targets.map((target) => (
                    <li key={target.id}>
                      <span className="text-foreground">
                        {t(PLATFORM_LABEL[target.platform])} · {target.name ?? t("Disconnected")}
                      </span>
                      {" — "}
                      <span className={target.status === "FAILED" ? "text-error" : target.status === "PUBLISHED" ? "text-success" : "text-muted"}>
                        {t(TARGET_STATUS[target.status])}
                      </span>
                      {target.permalink && (
                        <>
                          {" · "}
                          <a href={target.permalink} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
                            {t("View")}
                          </a>
                        </>
                      )}
                      {target.error && <span className="block text-error">{target.error}</span>}
                    </li>
                  ))}
                </ul>
              </div>
              {data.canManage && post.status !== "PUBLISHING" && (
                <div className="shrink-0">
                  <button type="button" onClick={() => void removePost(post.id, post.status)} className={secondaryButton}>
                    {post.status === "SCHEDULED" ? t("Cancel") : t("Remove")}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
