/**
 * Instagram usernames the AI must never write for, from
 * AI_REPLIES_DISABLED_ACCOUNTS (comma-separated). Business information is shared
 * by the whole workspace, so an account for a different business is listed here.
 */
export function aiDisabledUsernames(): string[] {
  return (process.env.AI_REPLIES_DISABLED_ACCOUNTS ?? "")
    .split(",")
    .map((name) => name.trim().replace(/^@/, "").toLowerCase())
    .filter(Boolean);
}

export function isAiDisabledFor(username: string): boolean {
  return aiDisabledUsernames().includes(username.toLowerCase());
}
