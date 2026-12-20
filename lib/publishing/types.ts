export type PublishKind = "POST" | "REEL" | "STORY";

export type TrialGraduation = "MANUAL" | "SS_PERFORMANCE";

/** A photo or video, at a public URL Meta can fetch. */
export interface PublishItem {
  kind: "IMAGE" | "VIDEO";
  url: string;
}

export interface PublishResult {
  externalId: string;
  permalink: string | null;
}
