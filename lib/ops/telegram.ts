export interface HumanAlert {
  account: string;
  username: string | null;
  message: string;
  reason: string | null;
  draft?: string;
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

export function isTelegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

export function formatHumanAlert(alert: HumanAlert): string {
  return [
    "🔔 A customer needs your reply",
    "",
    `Account: @${alert.account}`,
    `From: ${alert.username ? `@${alert.username}` : "username not available"}`,
    "",
    `Message: ${clip(alert.message, 1500)}`,
    ...(alert.reason ? ["", `Why: ${clip(alert.reason, 300)}`] : []),
    ...(alert.draft ? ["", `AI draft (not sent): ${clip(alert.draft, 1000)}`] : []),
    ...(alert.username ? ["", `https://www.instagram.com/${alert.username}/`] : []),
  ].join("\n");
}

/**
 * Tells the owner on Telegram that a chat needs a person. Never throws: an
 * alert that fails must not affect the customer's message. The request URL
 * holds the bot token, so errors are logged without it.
 */
export async function sendHumanAlert(alert: HumanAlert): Promise<void> {
  if (!isTelegramConfigured()) return;
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Plain text: customer messages must not be read as formatting.
        body: JSON.stringify({
          chat_id: process.env.TELEGRAM_CHAT_ID,
          text: formatHumanAlert(alert),
          link_preview_options: { is_disabled: true },
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!response.ok) console.error(`[telegram] alert failed: HTTP ${response.status}`);
  } catch (error) {
    console.error(`[telegram] alert failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}
