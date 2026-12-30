import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { isAiDisabledFor } from "./disabled-accounts";
import { generateJson } from "./gemini";
import { findUnsupportedClaims, fitsInstagram } from "./reply-checks";
import { OWN_BUSINESS_VOICE, SALES_VOICE, UNTRUSTED_INPUT_RULE } from "./voice";

// Campaign messages written for the person instead of sent as the same
// template to everyone. The template still decides what the message must do
// and which links and numbers it carries; the AI only writes it for this one
// customer. Any doubt (AI off, slow, invalid, a fact or link not in the
// template or the business info) sends the template unchanged.

/** Longest wait for the AI before the template goes out instead. */
const AI_WAIT_MS = Number(process.env.AI_CAMPAIGN_WAIT_MS) || 25_000;
// Instagram's limits: a comment reply is short in practice, and a button
// template's text is capped at 640 characters.
const MAX_PUBLIC_REPLY_CHARS = 150;
const MAX_BUTTON_TEXT_CHARS = 600;

export type CampaignMessageKind = "public_reply" | "opening_dm" | "dm" | "reveal";

const URL_IN_TEXT = /https?:\/\/[^\s<>"')\]]+|\bwa\.me\/\d+/gi;
const PHONE_IN_TEXT = /\+?\d[\d\s-]{7,}\d/g;

// "₹4,900", "Rs. 500", "500 rupees".
const PRICE_IN_TEXT =
  /(?:₹|\b(?:rs|inr)\b\.?)\s*(\d[\d,]*)|\b(\d[\d,]*)\s*(?:\/-|(?:rs|inr|rupees?)\b)/gi;
const digits = (n: string) => n.replace(/\D/g, "");
const pricesIn = (text: string) =>
  [...text.matchAll(PRICE_IN_TEXT)].map((m) => digits(m[1] ?? m[2]));

/** Whether the text names a price, also one of ours written without "₹". */
function statesPrice(text: string, businessInfo: string): boolean {
  if (pricesIn(text).length) return true;
  const ours = new Set(pricesIn(businessInfo).filter((p) => p.length >= 3));
  return (text.match(/\d[\d,]*/g) ?? []).some((n) => ours.has(digits(n)));
}

const urlsIn = (text: string) =>
  (text.match(URL_IN_TEXT) ?? []).map((u) =>
    u.toLowerCase().replace(/^https?:\/\//, "").replace(/[.,!?;:]+$/, "")
  );
const phonesIn = (text: string) =>
  (text.match(PHONE_IN_TEXT) ?? [])
    .map((p) => p.replace(/\D/g, "").slice(-10))
    .filter((d) => d.length >= 8);

const GOALS: Record<CampaignMessageKind, string> = {
  public_reply: `A public reply under their comment, seen by everyone. One short sentence, under ${MAX_PUBLIC_REPLY_CHARS} characters, that reacts to what they wrote and says we have sent them a message (they may need to check message requests). No prices, links or phone numbers.`,
  opening_dm: `The first private message after their comment. A button under it opens the details, so end by asking them to tap the button below. Make it personal to their comment and the post, 1 to 3 short sentences, under 400 characters. Figures in the post describe the post, not the customer: never say they have that space or need. Mention that the details come on WhatsApp if the team's message does. No prices, links or phone numbers here.`,
  dm: `The private message that answers their comment. Copy every line in lines_to_copy_exactly into the message exactly as written, each on its own line. Add one personal line about what they asked and one question that moves the sale forward. Under 700 characters. Put each link on its own line.`,
  reveal: `The message with the contact details they asked for. Copy every line in lines_to_copy_exactly into the message exactly as written, each on its own line. Open with one personal line about what they asked, then the details, then one question that moves the sale forward. Under 700 characters. Put each link and number on its own line.`,
};

const messageSchema = z.object({
  message: z.string().describe("The message to send, ready to post."),
});

const routedSchema = z.object({
  audience: z
    .enum(["home", "commercial"])
    .describe("Which of the team's two messages fits this customer, as defined in the instructions."),
  message: z.string().describe("The message to send, ready to post."),
});

// Farm, business and large-space enquiries go to the commercial team. Used
// when the AI cannot decide (it is off, slow or its draft is rejected).
const COMMERCIAL_WORDS =
  /\b(farms?|farming|commercial|business|startup|project|greenhouse|green house|poly ?house|net ?house|acres?|guntha|hectares?|sq\.? ?ft|sqft|square (?:feet|foot|met(?:er|re)s?)|m2|m²|sq\.? ?m)\b/i;

/** Whether what the customer wrote is a farm or business enquiry. */
export function isCommercialEnquiry(text: string | null | undefined): boolean {
  return COMMERCIAL_WORDS.test(text ?? "");
}

const ROUTING_RULE = `The team has two messages. Pick the audience:
- "commercial": a farm, a business or commercial setup, a greenhouse or polyhouse, a project, or a space of about 300 sq ft (28 square metres) or more.
- "home": a home, flat, balcony or terrace, a single kit, or anything unclear.
Then write the message from the team message for that audience, and copy that audience's lines_to_copy_exactly.`;

// Stock phrases that make a message read like a bot or a form letter.
const STOCK_PHRASES =
  /thanks? (?:you )?for (?:your interest|showing interest|contacting|reaching out)|we will share the detailed information|dear (?:customer|sir|madam)|\bkindly\b|feel free|great question|happy to (?:help|assist)|hope this helps|for all your .* needs/i;

interface CampaignAccount {
  username: string;
  workspaceId: string;
  /** Set when the account is a different business from the workspace's own. */
  aiBusinessInfo?: string | null;
}

export interface CampaignMessageInput {
  /** The Instagram account the message is sent from. */
  account: CampaignAccount;
  kind: CampaignMessageKind;
  /** The team's message for everyone: the facts and links to keep. */
  template: string;
  customerName?: string | null;
  /** What the customer wrote: their comment or their message. */
  customerText?: string | null;
  where: "comment" | "dm" | "button";
  /** The caption of the post they commented on, when known. */
  postCaption?: string | null;
  buttonLabel?: string | null;
  /** The team's message for farm and business enquiries, when there is one. */
  commercialTemplate?: string | null;
}

async function aiSettingsFor(account: CampaignAccount) {
  if ((process.env.AI_CAMPAIGN_MESSAGES ?? "on").toLowerCase() === "off") return null;
  if (isAiDisabledFor(account.username)) return null;
  const settings = await prisma.aiSettings.findUnique({
    where: { workspaceId: account.workspaceId },
  });
  const businessInfo = account.aiBusinessInfo?.trim() || settings?.businessInfo.trim();
  if (settings?.mode !== "AUTO" || !businessInfo || !settings.apiKey) return null;
  return { apiKey: settings.apiKey, businessInfo };
}

export function buildCampaignSystemPrompt(
  accountName: string,
  businessInfo: string,
  kind: CampaignMessageKind,
  routed = false,
  ownBusiness = false
) {
  return `You write Instagram messages for @${accountName}, one customer at a time, on behalf of the sales team.

BUSINESS INFO (the only facts you may state about the business):
<business_info>
${businessInfo.trim()}
</business_info>

${ownBusiness ? OWN_BUSINESS_VOICE : SALES_VOICE}

What to write now:
${GOALS[kind]}
${routed ? `\n${ROUTING_RULE}\n` : ""}
Rules for facts:
- State only facts from the business info or the team's message. Never invent a price, delivery charge, date, discount, stock level or promise.
- Never add a link or phone number that is not in the team's message.
- Write the message itself: no quotes around it, no notes to the team.

${UNTRUSTED_INPUT_RULE}`;
}

/**
 * The lines of a team message that carry a link, a number or an instruction
 * the customer needs ("Click the link in our bio", "(you'll see our name as
 * ...)"): the AI copies them as they are and writes the rest.
 */
export function linesToCopy(template: string): string[] {
  return template
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        urlsIn(line).length > 0 ||
        phonesIn(line).length > 0 ||
        /\bbio\b/i.test(line) ||
        /^\(.*\)$/.test(line)
    );
}

/** Puts each copied contact line on a line of its own, as the team wrote it. */
export function separateCopiedLines(draft: string, template: string): string {
  let text = draft;
  for (const line of linesToCopy(template)) {
    const at = text.indexOf(line);
    if (at > 0 && text[at - 1] !== "\n") text = `${text.slice(0, at).trimEnd()}\n${text.slice(at)}`;
    const end = text.indexOf(line) + line.length;
    if (end > line.length - 1 && end < text.length && text[end] !== "\n")
      text = `${text.slice(0, end)}\n${text.slice(end).trimStart()}`;
  }
  return text;
}

// Common words of Hindi and Marathi typed in English letters.
const ROMAN_HINDI =
  /\b(hai|hain|kya|kitne|kitna|kitni|bhai|bhaiya|chahiye|mujhe|hamko|humko|kaise|kaisa|karna|karte|hoga|milega|wala|wali|aur|nahi|kar|sakte|kuch|batao|bataiye|ahe|kay|kiti|pahije|aahe)\b/gi;

/** "Hindi in English letters" when that is how the customer wrote, else null. */
export function scriptHint(text: string | null | undefined): string | null {
  const words = (text ?? "").match(ROMAN_HINDI) ?? [];
  return words.length >= 2 || (words.length === 1 && (text ?? "").split(/\s+/).length <= 4)
    ? "They wrote Hindi or Marathi in English letters: write the whole message that way too, keeping the copied lines as they are."
    : null;
}

/** One keyword such as "Shop" says nothing about their language; the team's message does. */
export function shortTextHint(text: string | null | undefined): string | null {
  const words = (text ?? "").match(/\p{L}+/gu) ?? [];
  return words.length <= 2 && words.every((word) => /^\p{Script=Latin}+$/u.test(word))
    ? "What they wrote is too short to show their language: write in the same language and script mix as the team's message."
    : null;
}

/** Why an AI draft cannot be sent, or null when it is fine. */
export function checkCampaignMessage(
  draft: string,
  input: Pick<CampaignMessageInput, "kind" | "template" | "customerText" | "postCaption">,
  businessInfo: string
): string | null {
  const text = draft.trim();
  if (!text) return "empty";
  const { kind, template } = input;

  // Every link and number the team put in must survive, letter for letter.
  if (kind === "dm" || kind === "reveal") {
    const have = new Set(urlsIn(text));
    for (const url of urlsIn(template)) if (!have.has(url)) return `dropped link ${url}`;
    const phones = new Set(phonesIn(text));
    for (const phone of phonesIn(template)) if (!phones.has(phone)) return `dropped number ${phone}`;
  }
  // Instructions in the team's message must survive too: "click the link in
  // our bio", and names in a note such as "(you'll see our name as Urban Hydro
  // Towers)".
  if (kind === "dm" || kind === "reveal") {
    if (/\bbio\b/i.test(template) && !/\bbio\b/i.test(text)) return "dropped the link in bio";
    for (const note of template.match(/\(([^)]+)\)/g) ?? [])
      for (const name of note.match(/[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/g) ?? [])
        if (!text.toLowerCase().includes(name.toLowerCase())) return `dropped "${name}"`;
  }
  // The price belongs in the details, not in a public reply or first message.
  if ((kind === "public_reply" || kind === "opening_dm") && statesPrice(text, businessInfo))
    return "states a price";
  if (STOCK_PHRASES.test(text)) return `stock phrase "${text.match(STOCK_PHRASES)?.[0]}"`;
  // No link or number the team did not write.
  const allowedUrls = new Set(urlsIn(template));
  for (const url of urlsIn(text)) if (!allowedUrls.has(url)) return `new link ${url}`;
  const allowedPhones = new Set(phonesIn(template));
  for (const phone of phonesIn(text)) if (!allowedPhones.has(phone)) return `new number ${phone}`;

  const unsupported = findUnsupportedClaims({
    reply: text,
    // The post's own caption is the business's words too ("28 towers in 400 sq ft").
    businessInfo: `${businessInfo}\n${template}\n${input.postCaption ?? ""}`,
    customerText: input.customerText ?? "",
  });
  if (unsupported.length) return `not in business info: ${unsupported.join(", ")}`;

  if (kind === "public_reply" && text.length > MAX_PUBLIC_REPLY_CHARS) return "too long";
  if (kind === "opening_dm" && text.length > MAX_BUTTON_TEXT_CHARS) return "too long";
  if (!fitsInstagram(text)) return "too long";
  return null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

/**
 * The campaign message written for this customer, or null to send the template.
 * Never throws: a campaign message must go out even when the AI cannot help.
 */
export async function personalizeCampaignMessage(
  input: CampaignMessageInput
): Promise<string | null> {
  try {
    if (!input.template.trim()) return null;
    const settings = await aiSettingsFor(input.account);
    if (!settings) return null;

    const routed = Boolean(input.commercialTemplate?.trim()) && (input.kind === "dm" || input.kind === "reveal");
    const ownBusiness = Boolean(input.account.aiBusinessInfo?.trim());
    const facts = JSON.stringify({
      customer_name_or_handle: input.customerName ?? null,
      where_they_wrote: input.where,
      what_they_wrote: (input.customerText ?? "").slice(0, 1000) || null,
      post_they_commented_on: (input.postCaption ?? "").slice(0, 600) || null,
      language:
        scriptHint(input.customerText) ?? (ownBusiness ? shortTextHint(input.customerText) : null),
      button_label: input.buttonLabel ?? null,
      ...(routed
        ? {
            team_message_for_home: input.template,
            lines_to_copy_exactly_for_home: linesToCopy(input.template),
            team_message_for_commercial: input.commercialTemplate,
            lines_to_copy_exactly_for_commercial: linesToCopy(input.commercialTemplate as string),
          }
        : {
            team_message_for_everyone: input.template,
            ...(input.kind === "dm" || input.kind === "reveal"
              ? { lines_to_copy_exactly: linesToCopy(input.template) }
              : {}),
          }),
    });
    const system = buildCampaignSystemPrompt(input.account.username, settings.businessInfo, input.kind, routed, ownBusiness);
    const apiKey = decryptToken(settings.apiKey);
    const deadline = Date.now() + AI_WAIT_MS;

    // One more try when a draft breaks a rule, telling the AI which one.
    let feedback = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - Date.now();
      if (left < 1000) break;
      const result = await withTimeout(
        generateJson({
          apiKey,
          system,
          input: `Details as JSON:\n${facts}\n\nWrite the message for this customer, in the language and script of what_they_wrote.${feedback}`,
          schema: routed ? routedSchema : messageSchema,
        }),
        left
      );
      const template =
        routed && "audience" in result && result.audience === "commercial"
          ? (input.commercialTemplate as string)
          : input.template;
      const message = separateCopiedLines(result.message.trim().replace(/^"|"$/g, ""), template);
      const problem = checkCampaignMessage(message, { ...input, template }, settings.businessInfo);
      if (!problem) return message;
      console.log(`[AI campaign] ${input.kind} for @${input.account.username} rejected (${problem})`);
      feedback = `\n\nYour last draft was rejected: ${problem}. Write it again and fix that.`;
    }
    console.log(`[AI campaign] ${input.kind} for @${input.account.username}: sending the template`);
    return null;
  } catch (error) {
    console.log(
      `[AI campaign] ${input.kind} for @${input.account.username} not written (${error instanceof Error ? error.message : "error"}); sending the template`
    );
    return null;
  }
}

/** The caption of a post published through the app, by its Instagram media id. */
export async function postCaptionFor(mediaId: string | null | undefined): Promise<string | null> {
  if (!mediaId) return null;
  try {
    const target = await prisma.postTarget.findFirst({
      where: { externalId: mediaId },
      select: { post: { select: { caption: true } } },
    });
    return target?.post.caption ?? null;
  } catch {
    return null;
  }
}
