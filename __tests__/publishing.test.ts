import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishToFacebook } from "../lib/publishing/facebook";
import { instagramContainerParams, publishToInstagram } from "../lib/publishing/instagram";
import { describePublishError, finalStatus } from "../lib/publishing/scheduler";
import { validatePost } from "../lib/publishing/validate";
import { publishToYouTube, youtubeMetadata } from "../lib/publishing/youtube";
import { PermissionError, TokenExpiredError } from "../lib/meta/client";

vi.mock("../lib/db/client", () => ({ prisma: {} }));

const image = (n: number) => ({ kind: "IMAGE" as const, url: `https://x.test/api/media/m${n}.jpg` });
const video = (n: number) => ({ kind: "VIDEO" as const, url: `https://x.test/api/media/m${n}.mp4` });

type Reply = { body: unknown; status?: number };

function fakeFetch(replies: Reply[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected call ${url}`);
    return {
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      url,
      json: async () => reply.body,
    } as Response;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const form = (init?: RequestInit) => Object.fromEntries(new URLSearchParams(String(init?.body)));

describe("instagramContainerParams", () => {
  it("posts a single photo with its caption", () => {
    expect(instagramContainerParams("POST", [image(1)], "Hi")).toEqual({
      container: { image_url: image(1).url, caption: "Hi" },
    });
  });

  it("publishes a single feed video as a reel shared to the feed", () => {
    expect(instagramContainerParams("POST", [video(1)], "Hi").container).toEqual({
      media_type: "REELS",
      video_url: video(1).url,
      caption: "Hi",
      share_to_feed: "true",
    });
  });

  it("builds a carousel from several items", () => {
    const { children, container } = instagramContainerParams("POST", [image(1), video(2)], "Hi");
    expect(children).toEqual([
      { image_url: image(1).url, is_carousel_item: "true" },
      { media_type: "VIDEO", video_url: video(2).url, is_carousel_item: "true" },
    ]);
    expect(container).toEqual({ media_type: "CAROUSEL", caption: "Hi" });
  });

  it("marks a trial reel and keeps it off the feed", () => {
    expect(instagramContainerParams("REEL", [video(1)], "Hi", "MANUAL").container).toEqual({
      media_type: "REELS",
      video_url: video(1).url,
      caption: "Hi",
      trial_params: JSON.stringify({ graduation_strategy: "MANUAL" }),
    });
  });

  it("makes stories without a caption", () => {
    expect(instagramContainerParams("STORY", [image(1)], "ignored").container).toEqual({
      media_type: "STORIES",
      image_url: image(1).url,
    });
  });
});

describe("publishToInstagram", () => {
  const target = { auth: "IG_TOKEN", instagramId: "17841" };

  it("creates the container, waits for it, publishes and reads the link", async () => {
    const { impl, calls } = fakeFetch([
      { body: { id: "c1" } },
      { body: { status_code: "IN_PROGRESS" } },
      { body: { status_code: "FINISHED" } },
      { body: { id: "media1" } },
      { body: { permalink: "https://www.instagram.com/p/abc/" } },
    ]);
    const result = await publishToInstagram(target, "POST", [image(1)], "Hello", {
      fetchImpl: impl,
      sleep: async () => {},
    });

    expect(result).toEqual({ externalId: "media1", permalink: "https://www.instagram.com/p/abc/" });
    expect(calls[0].url).toBe("https://graph.instagram.com/v25.0/17841/media");
    expect(form(calls[0].init)).toEqual({ image_url: image(1).url, caption: "Hello" });
    expect(calls[3].url).toBe("https://graph.instagram.com/v25.0/17841/media_publish");
    expect(form(calls[3].init)).toEqual({ creation_id: "c1" });
    for (const call of calls) {
      expect(call.url).not.toContain("IG_TOKEN");
      expect((call.init?.headers as Record<string, string>).Authorization).toBe("Bearer IG_TOKEN");
    }
  });

  it("uses graph.facebook.com for Unified login tokens", async () => {
    const { impl, calls } = fakeFetch([
      { body: { id: "c1" } },
      { body: { status_code: "FINISHED" } },
      { body: { id: "m1" } },
      { body: {} },
    ]);
    await publishToInstagram(
      { auth: { accessToken: "T", unifiedLogin: true }, instagramId: "1" },
      "STORY",
      [video(1)],
      "",
      { fetchImpl: impl, sleep: async () => {} }
    );
    expect(calls[0].url).toBe("https://graph.facebook.com/v25.0/1/media");
  });

  it("creates every carousel item before the carousel", async () => {
    const { impl, calls } = fakeFetch([
      { body: { id: "child1" } },
      { body: { id: "child2" } },
      { body: { status_code: "FINISHED" } },
      { body: { status_code: "FINISHED" } },
      { body: { id: "carousel" } },
      { body: { status_code: "FINISHED" } },
      { body: { id: "m1" } },
      { body: { permalink: "p" } },
    ]);
    await publishToInstagram(target, "POST", [image(1), image(2)], "Two", {
      fetchImpl: impl,
      sleep: async () => {},
    });
    expect(form(calls[4].init)).toEqual({
      media_type: "CAROUSEL",
      caption: "Two",
      children: "child1,child2",
    });
    expect(form(calls[6].init)).toEqual({ creation_id: "carousel" });
  });

  it("stops when Instagram cannot process the media", async () => {
    const { impl } = fakeFetch([
      { body: { id: "c1" } },
      { body: { status_code: "ERROR", status: "Error: unsupported format" } },
    ]);
    await expect(
      publishToInstagram(target, "REEL", [video(1)], "x", { fetchImpl: impl, sleep: async () => {} })
    ).rejects.toThrow(/could not process the media \(ERROR: Error: unsupported format\)/);
  });

  it("gives up waiting after the timeout", async () => {
    const replies: Reply[] = [{ body: { id: "c1" } }];
    for (let i = 0; i < 10; i++) replies.push({ body: { status_code: "IN_PROGRESS" } });
    const { impl } = fakeFetch(replies);
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    await expect(
      publishToInstagram(target, "REEL", [video(1)], "x", {
        fetchImpl: impl,
        timeoutMs: 60_000,
        sleep: async (ms) => {
          clock += ms;
        },
      })
    ).rejects.toThrow(/took too long/);
    vi.restoreAllMocks();
  });
});

describe("publishToFacebook", () => {
  const page = { pageId: "555", accessToken: "PAGE_TOKEN" };
  const base = "https://graph.facebook.com/v25.0/555";

  it("posts one photo with its caption", async () => {
    const { impl, calls } = fakeFetch([
      { body: { id: "photo1", post_id: "555_1" } },
      { body: { permalink_url: "https://www.facebook.com/555/posts/1" } },
    ]);
    const result = await publishToFacebook(page, "POST", [image(1)], "Hello", impl);
    expect(calls[0].url).toBe(`${base}/photos`);
    expect(form(calls[0].init)).toEqual({ url: image(1).url, caption: "Hello" });
    expect(result).toEqual({ externalId: "555_1", permalink: "https://www.facebook.com/555/posts/1" });
  });

  it("attaches several photos to one feed post", async () => {
    const { impl, calls } = fakeFetch([
      { body: { id: "p1" } },
      { body: { id: "p2" } },
      { body: { id: "555_9" } },
      { body: { permalink_url: "/555/posts/9" } },
    ]);
    const result = await publishToFacebook(page, "POST", [image(1), image(2)], "Two", impl);
    expect(form(calls[0].init)).toEqual({ url: image(1).url, published: "false" });
    expect(calls[2].url).toBe(`${base}/feed`);
    expect(form(calls[2].init)).toEqual({
      message: "Two",
      "attached_media[0]": '{"media_fbid":"p1"}',
      "attached_media[1]": '{"media_fbid":"p2"}',
    });
    expect(result.permalink).toBe("https://www.facebook.com/555/posts/9");
  });

  it("uploads a reel by URL in three steps", async () => {
    const { impl, calls } = fakeFetch([
      { body: { video_id: "v1", upload_url: "https://rupload.facebook.com/video-upload/v25.0/v1" } },
      { body: { success: true } },
      { body: { success: true } },
    ]);
    const result = await publishToFacebook(page, "REEL", [video(1)], "Watch", impl);
    expect(form(calls[0].init)).toEqual({ upload_phase: "start" });
    expect(calls[1].url).toBe("https://rupload.facebook.com/video-upload/v25.0/v1");
    expect(calls[1].init?.headers).toEqual({ Authorization: "OAuth PAGE_TOKEN", file_url: video(1).url });
    expect(form(calls[2].init)).toEqual({
      upload_phase: "finish",
      video_id: "v1",
      video_state: "PUBLISHED",
      description: "Watch",
    });
    expect(result).toEqual({ externalId: "v1", permalink: "https://www.facebook.com/reel/v1" });
  });

  it("posts text without media to the feed", async () => {
    const { impl, calls } = fakeFetch([{ body: { id: "555_3" } }, { body: {} }]);
    await publishToFacebook(page, "POST", [], "Just text", impl);
    expect(calls[0].url).toBe(`${base}/feed`);
    expect(form(calls[0].init)).toEqual({ message: "Just text" });
  });

  it("posts a photo story from an unpublished photo", async () => {
    const { impl, calls } = fakeFetch([{ body: { id: "p1" } }, { body: { post_id: "s1" } }]);
    const result = await publishToFacebook(page, "STORY", [image(1)], "", impl);
    expect(calls[1].url).toBe(`${base}/photo_stories`);
    expect(form(calls[1].init)).toEqual({ photo_id: "p1" });
    expect(result.externalId).toBe("s1");
  });
});

describe("validatePost", () => {
  const now = new Date("2026-12-18T10:00:00Z");
  const base = {
    kind: "POST" as const,
    caption: "Hi",
    media: [{ kind: "IMAGE" as const, width: 1080, height: 1080 }],
    instagramTargets: 1,
    facebookTargets: 0,
    scheduledAt: now,
  };

  it("accepts a normal post", () => {
    expect(validatePost(base, now)).toBeNull();
  });

  it("needs an account", () => {
    expect(validatePost({ ...base, instagramTargets: 0 }, now)).toMatch(/at least one account/);
  });

  it("needs media for Instagram but not for a Facebook text post", () => {
    expect(validatePost({ ...base, media: [] }, now)).toMatch(/at least one photo/);
    expect(
      validatePost({ ...base, media: [], instagramTargets: 0, facebookTargets: 1 }, now)
    ).toBeNull();
  });

  it("rejects photos Instagram would refuse", () => {
    const tall = { kind: "IMAGE" as const, width: 1080, height: 1920 };
    expect(validatePost({ ...base, media: [tall] }, now)).toMatch(/4:5/);
    expect(validatePost({ ...base, kind: "STORY", media: [tall] }, now)).toBeNull();
  });

  it("requires one video for a reel", () => {
    expect(validatePost({ ...base, kind: "REEL" }, now)).toMatch(/exactly one video/);
  });

  it("refuses a Facebook post mixing a video with photos", () => {
    expect(
      validatePost(
        {
          ...base,
          media: [...base.media, { kind: "VIDEO", width: null, height: null }],
          facebookTargets: 1,
        },
        now
      )
    ).toMatch(/only have that one video/);
  });

  it("limits hashtags and the schedule window", () => {
    expect(validatePost({ ...base, caption: "#a ".repeat(31) }, now)).toMatch(/30 hashtags/);
    expect(validatePost({ ...base, scheduledAt: new Date("2026-12-18T09:00:00Z") }, now)).toMatch(/already passed/);
    expect(validatePost({ ...base, scheduledAt: new Date("2027-03-01T00:00:00Z") }, now)).toMatch(/60 days/);
  });
});

describe("validatePost for trial reels and YouTube", () => {
  const now = new Date("2026-12-18T10:00:00Z");
  const reel = {
    kind: "REEL" as const,
    caption: "Hi",
    media: [{ kind: "VIDEO" as const, width: null, height: null }],
    instagramTargets: 1,
    facebookTargets: 0,
    scheduledAt: now,
    trialGraduation: "MANUAL" as const,
  };

  it("accepts a trial reel on Instagram only", () => {
    expect(validatePost(reel, now)).toBeNull();
    expect(validatePost({ ...reel, kind: "POST" }, now)).toMatch(/Only reels/);
    expect(validatePost({ ...reel, instagramTargets: 0, facebookTargets: 1 }, now)).toMatch(/Instagram feature/);
  });

  it("needs exactly one video for YouTube", () => {
    const youtube = { ...reel, trialGraduation: null, instagramTargets: 0, youtubeTargets: 1 };
    expect(validatePost(youtube, now)).toBeNull();
    const photo = { kind: "IMAGE" as const, width: 1080, height: 1080 };
    expect(validatePost({ ...youtube, kind: "POST", media: [photo] }, now)).toMatch(/exactly one video/);
  });
});

describe("publishToYouTube", () => {
  beforeEach(() => {
    vi.stubEnv("YOUTUBE_CLIENT_ID", "client");
    vi.stubEnv("YOUTUBE_CLIENT_SECRET", "secret");
    return () => vi.unstubAllEnvs();
  });
  const file = { path: "/unused", mimeType: "video/mp4", size: 3 };
  const reply = (body: unknown, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers });

  it("starts an upload, sends the file and returns the watch link", async () => {
    const replies = [
      reply({ access_token: "at" }),
      reply({}, 200, { location: "https://upload.test/session" }),
      reply({ id: "vid1" }),
    ];
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      return replies.shift()!;
    }) as unknown as typeof fetch;
    const result = await publishToYouTube({ refreshToken: "rt" }, file, "Title\nText", {
      fetchImpl,
      fileBody: () => "abc",
    });
    expect(result).toEqual({ externalId: "vid1", permalink: "https://www.youtube.com/watch?v=vid1" });
    expect(urls[2]).toBe("https://upload.test/session");
  });

  it("explains the upload limit", async () => {
    const replies = [
      reply({ access_token: "at" }),
      reply({ error: { errors: [{ reason: "quotaExceeded" }] } }, 403),
    ];
    const fetchImpl = (async () => replies.shift()!) as unknown as typeof fetch;
    await expect(
      publishToYouTube({ refreshToken: "rt" }, file, "Hi", { fetchImpl, fileBody: () => "abc" })
    ).rejects.toThrow(/upload limit/);
  });

  it("takes the title from the first line, without angle brackets", () => {
    const { snippet } = youtubeMetadata("Grow <mint>\nMore text");
    expect(snippet.title).toBe("Grow mint");
    expect(youtubeMetadata("word ".repeat(40)).snippet.title.length).toBeLessThanOrEqual(100);
  });
});

describe("post outcome", () => {
  it("is published only when every account worked", () => {
    expect(finalStatus(["PUBLISHED", "PUBLISHED"])).toBe("PUBLISHED");
    expect(finalStatus(["PUBLISHED", "FAILED"])).toBe("PARTIAL");
    expect(finalStatus(["FAILED"])).toBe("FAILED");
    expect(finalStatus([])).toBe("FAILED");
  });

  it("explains missing permissions and expired logins", () => {
    expect(describePublishError(new PermissionError("x", undefined, undefined, 10), "INSTAGRAM")).toMatch(
      /Reconnect the account in Settings/
    );
    expect(describePublishError(new TokenExpiredError("x"), "FACEBOOK")).toMatch(/Facebook login expired/);
    expect(describePublishError(new Error("a".repeat(900)), "FACEBOOK")).toHaveLength(500);
  });
});
