import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import {
  foldDiacritics,
  normalizeArabicScript,
  stripSpecialCharacters,
} from "@/lib/utils/keyword-matcher";
import { isCommercialEnquiry } from "./commercial";
import { isAiDisabledFor } from "./disabled-accounts";
import { generateJson } from "./gemini";
import { findUnsupportedClaims, fitsInstagram } from "./reply-checks";
import { OWN_BUSINESS_VOICE, SALES_VOICE, UNTRUSTED_INPUT_RULE } from "./voice";
import {
  contactPromise,
  prefillsIn,
  PREFILL_FIELD,
  stripPrefill,
  usablePrefill,
  WHATSAPP_RULE,
  withPrefill,
} from "./whatsapp-prefill";

export { isCommercialEnquiry };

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

const customerCountry = z
  .string()
  .nullable()
  .describe(
    "The country other than India that the customer names, spelled as in the business info (UK, USA, UAE), or null."
  );

const routedSchema = z.object({
  audience: z
    .enum(["home", "commercial"])
    .describe("Which of the team's two messages fits this customer, as defined in the instructions."),
  message: z.string().describe("The message to send, ready to post."),
});


const cleanWords = (text: string) =>
  foldDiacritics(stripSpecialCharacters(normalizeArabicScript(text))).toLowerCase();

// Short for "price please", and the politeness people add to a keyword.
const BARE_EXTRAS = ["pp", "please", "pls", "plz"];

/**
 * Whether a comment or message is nothing but campaign keywords or emoji
 * ("TOWER", "price please", "\u2764"). There is nothing personal to answer, so the
 * team's message goes out word for word.
 */
export function isBareKeyword(text: string | null | undefined, keywords: string[]): boolean {
  if (!text?.trim()) return false;
  let rest = ` ${cleanWords(text)} `;
  const known = [...keywords, ...BARE_EXTRAS]
    .map(cleanWords)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  // Single spaces around every word, so a keyword only matches whole words.
  for (const word of known) while (rest.includes(` ${word} `)) rest = rest.replace(` ${word} `, " ");
  return !rest.trim();
}

const ROUTING_RULE = `The team has two messages. Pick the audience:
- "commercial": a farm, a business or commercial setup, a greenhouse or polyhouse, a project, or a space of about 300 sq ft (28 square metres) or more.
- "home": a home, flat, balcony or terrace, a single kit, or anything unclear.
Then write the message from the team message for that audience, and copy that audience's lines_to_copy_exactly.`;

// Only when the team's message lists prices: those are the India prices.
const PRICE_LAYOUT_RULE = `The team's message is already written for sales, so keep its parts, order and layout: short lines, each price on its own line, blank lines between the parts. This overrides the rules against lists.
- Start with one short line that answers what they asked. Never repeat their question back.
- The line with the WhatsApp link always stays, exactly as written, for every customer and every country.
- Write everything except the copied lines in the customer's language and script. A question in Kannada gets Kannada around the copied lines, not the team's English.
- Keep the team's questions instead of adding another one, but leave out what the customer already told you: do not ask for a city, space or size they gave.
- The prices in it are for India. Set customer_country to the country the customer clearly names when it is not India (Dubai means UAE); otherwise null. Their language alone does not name a country.
- When customer_country is set, leave out the lines in india_price_lines and the line for customers outside India. Prices listed for one country or region are never another's: the UK is not part of the Europe prices. If the business info has that country's own prices, write them the same way, one line each ("20 plants: AED 498"), say door delivery is included, and give that country's order link on its own line. If it does not, give no prices and no order link, and ask them to tap the WhatsApp link for the price.
- When the team's message asks for the customer's mobile number, your message must ask for their city and mobile number too, in the customer's language, unless they already gave them. Never leave that question out to be shorter.`;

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
  ownBusiness = false,
  listsPrices = false,
  linked = false
) {
  return `You write Instagram messages for @${accountName}, one customer at a time, on behalf of the sales team.

BUSINESS INFO (the only facts you may state about the business):
<business_info>
${businessInfo.trim()}
</business_info>

${ownBusiness ? OWN_BUSINESS_VOICE : SALES_VOICE}

What to write now:
${GOALS[kind]}
${routed ? `\n${ROUTING_RULE}\n` : ""}${listsPrices ? `\n${PRICE_LAYOUT_RULE}\n` : ""}${linked ? `\n${WHATSAPP_RULE}\n` : ""}
Rules for facts:
- State only facts from the business info or the team's message. Never invent a price, delivery charge, date, discount, stock level or promise.
- Never add a link or phone number that is not in the team's message${listsPrices ? ", except the order link of the customer's country from the business info" : ""}.
- Write the message itself: no quotes around it, no notes to the team.

${UNTRUSTED_INPUT_RULE}`;
}

const isDeliveryLine = (line: string) => /^\+\s*delivery\b/i.test(line);

/** The lines of a team message that state a price, or "+ delivery" beside it. */
export function priceLines(template: string): string[] {
  const lines = template.split("\n").map((line) => line.trim());
  const prices = lines.filter((line) => pricesIn(line).length > 0);
  return prices.length ? lines.filter((line) => prices.includes(line) || isDeliveryLine(line)) : [];
}

/**
 * The lines of a team message that carry a link, a number, a price or an instruction
 * the customer needs ("Click the link in our bio", "(you'll see our name as
 * ...)"): the AI copies them as they are and writes the rest.
 */
export function linesToCopy(template: string): string[] {
  const prices = priceLines(template);
  return template
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        prices.includes(line) ||
        urlsIn(line).length > 0 ||
        phonesIn(line).length > 0 ||
        /\bbio\b/i.test(line) ||
        /^\(.*\)$/.test(line)
    );
}

/** Whether a draft is only the copied lines, without the team's message around them. */
export function isBare(draft: string, template: string): boolean {
  const copied = linesToCopy(template);
  const ownWords = (text: string) => copied.reduce((rest, line) => rest.replace(line, ""), text).match(/\p{L}/gu)?.length ?? 0;
  return ownWords(template) >= 60 && ownWords(draft) < 20;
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

const INDIAN_SCRIPTS: [name: string, letters: RegExp][] = [
  ["Kannada", /\p{Script=Kannada}/u],
  ["Hindi or Marathi (Devanagari)", /\p{Script=Devanagari}/u],
  ["Telugu", /\p{Script=Telugu}/u],
  ["Tamil", /\p{Script=Tamil}/u],
  ["Malayalam", /\p{Script=Malayalam}/u],
  ["Gujarati", /\p{Script=Gujarati}/u],
  ["Bengali", /\p{Script=Bengali}/u],
];

/** The Indian script a customer wrote in, or null for English letters. */
export function indianScript(text: string | null | undefined) {
  return INDIAN_SCRIPTS.find(([, letters]) => letters.test(text ?? "")) ?? null;
}

/** One keyword such as "Shop" says nothing about their language; the team's message does. */
export function shortTextHint(text: string | null | undefined): string | null {
  const words = (text ?? "").match(/\p{L}+/gu) ?? [];
  return words.length <= 2 && words.every((word) => /^\p{Script=Latin}+$/u.test(word))
    ? "What they wrote is too short to show their language: write in the same language and script mix as the team's message."
    : null;
}

/** The business info's line for the country whose order link the draft gives. */
function countryLinesIn(text: string, template: string, businessInfo: string): string[] {
  const ours = new Set(urlsIn(template));
  const given = new Set(urlsIn(text).filter((url) => !ours.has(url)));
  return businessInfo.split("\n").filter((line) => urlsIn(line).some((url) => given.has(url)));
}

// "AED 498", "€168", "C$220".
const FOREIGN_PRICE = /([A-Z]{0,2}[$€£]|\b[A-Z]{3}\b)\s?\d/g;

/** Why the prices given to a customer abroad are not that country's own, or null. */
function wrongCountryPrices(
  text: string,
  country: string,
  template: string,
  businessInfo: string
): string | null {
  const used = countryLinesIn(text, template, businessInfo);
  const currencies = [...text.matchAll(FOREIGN_PRICE)].map((match) => match[1]);
  if (!used.length)
    return currencies.length ? `gives prices without the order link for ${country}` : null;
  // Where the business info names the country, only that line counts: it may
  // say that the team quotes this country by hand.
  const name = country.toLowerCase();
  const naming = businessInfo
    .split("\n")
    .filter((line) => ` ${line.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `.includes(` ${name} `));
  if (naming.length && !used.some((line) => naming.includes(line)))
    return `has no listed prices for ${country}; ask them to tap the WhatsApp link for the price`;
  const wrong = currencies.find((currency) => !used.some((line) => line.includes(currency)));
  if (wrong) return `wrong currency ${wrong} for ${country}`;
  const said = new Set((text.match(/\d[\d,.]*/g) ?? []).map(digits));
  for (const line of used) {
    const missing = (line.replace(URL_IN_TEXT, "").match(/\d[\d,]*/g) ?? []).find((n) => !said.has(digits(n)));
    if (missing) return `dropped the ${country} price ${missing}`;
  }
  return null;
}

/** Why an AI draft cannot be sent, or null when it is fine. */
export function checkCampaignMessage(
  draft: string,
  input: Pick<CampaignMessageInput, "kind" | "template" | "customerText" | "postCaption">,
  businessInfo: string,
  {
    allowInfoLinks = false,
    customerCountry = null,
  }: {
    /** Links in the business info may be used too, such as a country's order link. */
    allowInfoLinks?: boolean;
    /** The country other than India the customer named, when they did. */
    customerCountry?: string | null;
  } = {}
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
  if (kind === "dm" || kind === "reveal") {
    const prices = priceLines(template);
    const lines = new Set(text.split("\n").map((line) => line.trim()));
    if (prices.length && customerCountry) {
      // The India prices would be wrong for them.
      if (prices.some((line) => lines.has(line)) || pricesIn(text).length)
        return `gives India prices to a customer in ${customerCountry}`;
      const wrong = wrongCountryPrices(text, customerCountry, template, businessInfo);
      if (wrong) return wrong;
    } else {
      const dropped = prices.find((line) => !lines.has(line));
      if (dropped) return `dropped line "${dropped}"`;
    }
  }
  // The price belongs in the details, not in a public reply or first message.
  if ((kind === "public_reply" || kind === "opening_dm") && statesPrice(text, businessInfo))
    return "states a price";
  if (STOCK_PHRASES.test(text)) return `stock phrase "${text.match(STOCK_PHRASES)?.[0]}"`;
  // No link or number the team did not write.
  const allowedUrls = new Set(urlsIn(template));
  if (allowInfoLinks && (kind === "dm" || kind === "reveal"))
    for (const url of urlsIn(businessInfo)) allowedUrls.add(url);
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
  original: CampaignMessageInput
): Promise<string | null> {
  let input = original;
  try {
    if (!input.template.trim()) return null;
    const settings = await aiSettingsFor(input.account);
    if (!settings) return null;
    // Links with a starting text: the AI works with the bare link.
    const prefills =
      (input.kind === "dm" || input.kind === "reveal") && !input.account.aiBusinessInfo?.trim()
        ? prefillsIn(input.template, input.commercialTemplate)
        : prefillsIn();
    const linked = prefills.size > 0;
    if (linked) {
      for (const [number, text] of prefillsIn(settings.businessInfo))
        if (!prefills.has(number)) prefills.set(number, text);
      settings.businessInfo = stripPrefill(settings.businessInfo);
      input = {
        ...input,
        template: stripPrefill(input.template),
        commercialTemplate: input.commercialTemplate && stripPrefill(input.commercialTemplate),
      };
    }

    const routed = Boolean(input.commercialTemplate?.trim()) && (input.kind === "dm" || input.kind === "reveal");
    const ownBusiness = Boolean(input.account.aiBusinessInfo?.trim());
    // Another business's account keeps its own messages and links as they are.
    const listsPrices =
      !ownBusiness &&
      (input.kind === "dm" || input.kind === "reveal") &&
      priceLines(input.template).length > 0;
    const script = indianScript(input.customerText);
    const facts = JSON.stringify({
      customer_name_or_handle: input.customerName ?? null,
      where_they_wrote: input.where,
      what_they_wrote: (input.customerText ?? "").slice(0, 1000) || null,
      post_they_commented_on: (input.postCaption ?? "").slice(0, 600) || null,
      language:
        (listsPrices && script
          ? `They wrote in ${script[0]} script: translate every line that is not copied into that language, including the questions. Use short sentences.`
          : null) ??
        scriptHint(input.customerText) ?? (ownBusiness ? shortTextHint(input.customerText) : null),
      button_label: input.buttonLabel ?? null,
      ...(listsPrices ? { india_price_lines: priceLines(input.template) } : {}),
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
    const system = buildCampaignSystemPrompt(input.account.username, settings.businessInfo, input.kind, routed, ownBusiness, listsPrices, linked);
    const apiKey = decryptToken(settings.apiKey);
    const baseSchema = routed ? routedSchema : messageSchema;
    const withCountry = listsPrices ? baseSchema.extend({ customer_country: customerCountry }) : baseSchema;
    const schema = linked
      ? withCountry.extend({ whatsapp_text: z.string().nullable().describe(PREFILL_FIELD) })
      : withCountry;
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
          schema,
        }),
        left
      );
      const template =
        routed && "audience" in result && result.audience === "commercial"
          ? (input.commercialTemplate as string)
          : input.template;
      const named =
        "customer_country" in result && typeof result.customer_country === "string"
          ? result.customer_country.trim()
          : "";
      const abroad = named && !/^(?:india|bharat|null|none|unknown)$/i.test(named) ? named : null;
      const message = separateCopiedLines(result.message.trim().replace(/^"|"$/g, ""), template);
      // Repeating their question back does not make it a message in their language.
      const ownWords = message.replaceAll((input.customerText ?? "").trim(), "");
      const promise = linked ? contactPromise(message) : null;
      const problem = promise
        ? `says "${promise}"; never promise that we will write or call, ask them to tap the WhatsApp link`
        : listsPrices && script && !script[1].test(ownWords)
          ? `not written in ${script[0]}, the script the customer used`
          : !ownBusiness && (input.kind === "dm" || input.kind === "reveal") && isBare(message, template)
            ? "it is only the contact line; write the team's message around it"
            : checkCampaignMessage(message, { ...input, template }, settings.businessInfo, {
                allowInfoLinks: !ownBusiness,
                customerCountry: abroad,
              });
      if (!problem) {
        const own =
          "whatsapp_text" in result && typeof result.whatsapp_text === "string" ? result.whatsapp_text : null;
        return withPrefill(
          message,
          prefills,
          usablePrefill(own, input.customerText ?? "", settings.businessInfo),
          fitsInstagram
        );
      }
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
