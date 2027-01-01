// WhatsApp links that open with a message already written for the customer.
//
// The team turns this on by writing a link with a starting text in a campaign
// message or the business info: https://wa.me/919380360225?text=Hi... The AI
// only ever sees the bare link. Once its message has passed every check, the
// starting text goes back on, in the customer's own words where we know them.

const WA_LINK = /(?:https?:\/\/)?\bwa\.me\/(\d+)(?:\?[^\s<>"')\]]*)?/gi;
const MAX_TEXT = 160;

/** Starting texts by WhatsApp number. */
export type Prefills = Map<string, string>;

/** The links as they are without a starting text. */
export function stripPrefill(text: string): string {
  return text.replace(WA_LINK, (link) => link.replace(/\?.*$/, ""));
}

/** The starting texts the team wrote; earlier sources win. */
export function prefillsIn(...sources: (string | null | undefined)[]): Prefills {
  const found: Prefills = new Map();
  for (const source of sources)
    for (const [link, number] of (source ?? "").matchAll(WA_LINK)) {
      const query = link.split("?")[1];
      const text = query && new URLSearchParams(query).get("text")?.trim();
      if (text && !found.has(number)) found.set(number, text);
    }
  return found;
}

// encodeURIComponent leaves these, and they can end a link early in a chat.
const encode = (text: string) =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The AI's starting text when it is safe to use, else null. */
export function usablePrefill(
  raw: string | null | undefined,
  customerText: string
): string | null {
  const text = (raw ?? "").replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  if (text.length < 10 || text.length > MAX_TEXT) return null;
  if (/https?:|www\.|wa\.me|₹|\brs\b|\d[\d\s-]{7,}\d/i.test(text)) return null;
  // Their words must not be given sizes or areas they never mentioned.
  const known = new Set(customerText.replace(/(\d),(?=\d)/g, "$1").match(/\d+/g) ?? []);
  if ((text.replace(/(\d),(?=\d)/g, "$1").match(/\d+/g) ?? []).some((n) => !known.has(n))) return null;
  return text;
}

/** Puts the starting text on each WhatsApp link, the longest version that fits. */
export function withPrefill(
  message: string,
  prefills: Prefills,
  personal: string | null,
  fits: (text: string) => boolean
): string {
  if (!prefills.size) return message;
  const bare = stripPrefill(message);
  const fill = (own: string | null) =>
    bare.replace(WA_LINK, (link, number: string) => {
      const text = prefills.has(number) ? own ?? prefills.get(number) : null;
      return text ? `${link}?text=${encode(text)}` : link;
    });
  return [personal && fill(personal), fill(null)].find((text) => text && fits(text)) || bare;
}

/** How the AI describes the starting text it writes. */
export const PREFILL_FIELD =
  "The message this customer would send us on WhatsApp, in their voice, in English: what they want and what they told us (size, place, area in sq ft, city or country), for example \"Hi, I want a 40 plant tower for my balcony in Pune\". Under 120 characters. Only what they said: never a size they did not name, never several sizes; no phone number, price or link. Null when they said nothing specific.";

// "our team will contact you", "we'll message you on WhatsApp", "will get back to you".
const PROMISE = new RegExp(
  [
    String.raw`\b(?:we|team|someone|executive)(?:\s+(?:members?|here))?\s*(?:will|'ll|’ll|shall|can|is going to)\s+(?:\w+\s+){0,3}?(?:contact|call|message|text|whatsapp|reach|ping|connect with|get back|get in touch|follow up|share|send|confirm)\b`,
    // "Which number can our team reach you on?"
    String.raw`\b(?:can|will|should|may)\s+(?:we|(?:our|the)\s+(?:\w+\s+)?team)\s+(?:contact|call|message|text|whatsapp|reach|ping)\b`,
    String.raw`\bget back to you\b`,
  ].join("|"),
  "i"
);

/** The words that promise the team will write or call, or null. */
export function contactPromise(text: string): string | null {
  return text.match(PROMISE)?.[0] ?? null;
}

export const WHATSAPP_RULE = `WhatsApp and mobile number (this overrides anything else):
- The customer writes to us, we do not promise to write to them. Never say or hint that we or the team will contact, call, message, reach, share, send or confirm anything later, in any language.
- Always ask them to tap the WhatsApp link to talk to us. Say their message is already written there and they only press send. Put the link alone on the last line: the home link, or the commercial link for a farm or business.
- When you ask for their mobile number, only ask for it. Never say why as a promise.`;
