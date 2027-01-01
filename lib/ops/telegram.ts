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

export interface NumberAlert {
  account: string;
  username: string | null;
  phone: string;
  message: string;
}

export function formatNumberAlert(alert: NumberAlert): string {
  return [
    "📱 A customer sent their mobile number",
    "",
    `Number: +${alert.phone}`,
    `WhatsApp: https://wa.me/${alert.phone}`,
    "",
    `Account: @${alert.account}`,
    `From: ${alert.username ? `@${alert.username}` : "username not available"}`,
    "",
    `Message: ${clip(alert.message, 1500)}`,
  ].join("\n");
}

/** Gives the owner a customer's number, so the team can write to them. */
export const sendNumberAlert = (alert: NumberAlert) => sendTelegram(formatNumberAlert(alert));

/** Tells the owner on Telegram that a chat needs a person. */
export const sendHumanAlert = (alert: HumanAlert) => sendTelegram(formatHumanAlert(alert));

/**
 * Sends the owner a message. Never throws: an
 * alert that fails must not affect the customer's message. The request URL
 * holds the bot token, so errors are logged without it.
 */
async function sendTelegram(text: string): Promise<void> {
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
          text,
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
