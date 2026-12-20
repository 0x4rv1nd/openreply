import type { PublishKind, TrialGraduation } from "./types";

export const MAX_CAPTION = 2200;
export const MAX_POST_ITEMS = 10;
export const MAX_SCHEDULE_DAYS = 60;

export interface MediaFacts {
  kind: "IMAGE" | "VIDEO";
  width: number | null;
  height: number | null;
}

export interface PostDraft {
  kind: PublishKind;
  caption: string;
  media: MediaFacts[];
  instagramTargets: number;
  facebookTargets: number;
  youtubeTargets?: number;
  trialGraduation?: TrialGraduation | null;
  scheduledAt: Date;
}

/** Returns why the post cannot be published as asked, or null when it can. */
export function validatePost(draft: PostDraft, now = new Date()): string | null {
  const { kind, caption, media, instagramTargets, facebookTargets } = draft;
  const youtubeTargets = draft.youtubeTargets ?? 0;
  if (instagramTargets + facebookTargets + youtubeTargets === 0)
    return "Choose at least one account to post to.";
  if (caption.length > MAX_CAPTION)
    return `Captions can be up to ${MAX_CAPTION} characters.`;
  if (instagramTargets > 0 && (caption.match(/#[^\s#]+/g)?.length ?? 0) > 30)
    return "Instagram allows up to 30 hashtags.";

  const videos = media.filter((item) => item.kind === "VIDEO").length;
  if (youtubeTargets > 0) {
    if (kind === "STORY") return "YouTube does not take stories. Post the video as a reel or a post.";
    if (media.length !== 1 || videos !== 1)
      return "YouTube needs exactly one video, with no photos.";
  }
  if (draft.trialGraduation) {
    if (kind !== "REEL") return "Only reels can be trial reels.";
    if (instagramTargets === 0) return "Trial reels are an Instagram feature. Choose an Instagram account.";
  }
  if (kind === "REEL" && (media.length !== 1 || videos !== 1))
    return "A reel needs exactly one video.";
  if (kind === "STORY" && media.length !== 1)
    return "A story needs exactly one photo or video.";
  if (kind === "POST") {
    if (media.length > MAX_POST_ITEMS)
      return `A post can have up to ${MAX_POST_ITEMS} photos or videos.`;
    if (instagramTargets > 0 && media.length === 0)
      return "Instagram posts need at least one photo or video.";
    if (media.length === 0 && !caption.trim())
      return "Write something or add a photo.";
    if (facebookTargets > 0 && videos > 0 && media.length > 1)
      return "On Facebook, a post with a video can only have that one video. Post the photos separately.";
    if (instagramTargets > 0) {
      const badShape = media.some(
        (item) =>
          item.kind === "IMAGE" &&
          item.width &&
          item.height &&
          (item.width / item.height < 0.79 || item.width / item.height > 1.92)
      );
      if (badShape)
        return "Instagram feed photos must be between portrait 4:5 and landscape 1.91:1. Crop the photo, or post it as a story.";
    }
  }

  const ms = draft.scheduledAt.getTime() - now.getTime();
  if (Number.isNaN(ms)) return "Choose a valid date and time.";
  if (ms < -5 * 60_000) return "That time has already passed.";
  if (ms > MAX_SCHEDULE_DAYS * 86_400_000)
    return `Posts can be scheduled up to ${MAX_SCHEDULE_DAYS} days ahead.`;
  return null;
}
