// Deterministic checks on AI text. The prompt asks the model not to invent
// facts; these make sure an invented price, link or phone number is never sent
// without a person looking at it.

// Instagram rejects DMs over 1000 bytes of UTF-8. Hindi and Marathi letters
// take 3 bytes each, so this has to count bytes, not characters.
export const MAX_REPLY_BYTES = 1000;

const LINK =
  /(?:https?:\/\/|www\.)[^\s<>"')\]]+|\b(?:[a-z0-9-]+\.)+(?:com|in|me|co|net|org|shop|store|link|ly|io|app|info|biz|site|online)\b(?:\/[^\s<>"')\]]*)?/gi;
const PHONE = /\+?\d[\d\s-]{7,}\d/g;
const NUMBER = /\d+(?:,\d+)*(?:\.\d+)?/g;
const MONEY =
  /(?:₹|\brs\.?|\binr|\$|€|£|\busd|\beur|रु\.?|रुपये|रूपये)\s*(\d+(?:,\d+)*(?:\.\d+)?)|(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:₹|\$|€|£|\/-|rs\b|inr\b|usd\b|rupees?\b|dollars?\b|k\b|lakhs?\b|रु|रुपये|रूपये)/gi;
// Separate from money: "20 planter" must not make "20% off" look true.
const PERCENT = /(\d+(?:\.\d+)?)\s*(?:%|percent\b|per cent\b|प्रतिशत|टक्के)/gi;

function normalizeDigits(text: string) {
  return text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));
}

function links(text: string) {
  return (text.match(LINK) ?? []).map((link) =>
    link
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .replace(/[.,!?;:/।]+$/, "")
  );
}

function phones(text: string) {
  return (text.match(PHONE) ?? [])
    .map((phone) => phone.replace(/\D/g, "").slice(-10))
    .filter((digits) => digits.length >= 8);
}

function numbers(text: string) {
  return (text.match(NUMBER) ?? []).map((n) => Number(n.replace(/,/g, "")));
}

function moneyAmounts(text: string) {
  return [...text.matchAll(MONEY)].map((match) => {
    const amount = Number((match[1] ?? match[2]).replace(/,/g, ""));
    const after = text.slice(match.index + match[0].length);
    const unit = /\d\s*(k|lakhs?)$/i.exec(match[0])?.[1] ?? (match[1] && /^\s*(k|lakhs?)\b/i.exec(after)?.[1]);
    const scale = !unit ? 1 : unit.toLowerCase() === "k" ? 1_000 : 100_000;
    return { text: match[0].trim(), amount: amount * scale };
  });
}

function percents(text: string) {
  return [...text.matchAll(PERCENT)].map((match) => ({
    text: match[0].trim(),
    amount: Number(match[1]),
  }));
}

/** Claims in the reply that the business info does not back up. */
export function findUnsupportedClaims({
  reply,
  businessInfo,
  customerText,
}: {
  reply: string;
  businessInfo: string;
  customerText: string;
}): string[] {
  const text = normalizeDigits(reply);
  const info = normalizeDigits(businessInfo);
  const problems: string[] = [];

  const knownLinks = new Set(links(info));
  for (const link of links(text)) if (!knownLinks.has(link)) problems.push(link);

  // A wa.me link carries the number too, so read digits from the whole text.
  const knownPhones = new Set(phones(info));
  for (const phone of phones(text)) if (!knownPhones.has(phone)) problems.push(phone);

  const knownPercents = new Set(percents(info).map((p) => p.amount));
  for (const percent of percents(text))
    if (!knownPercents.has(percent.amount)) problems.push(percent.text);

  // Prices must come from the business, even when the customer named the figure
  // first ("so it is 500, right?"). Any number counts as known, because people
  // often write prices without a currency sign.
  const knownNumbers = new Set([
    ...numbers(info),
    ...moneyAmounts(info).map((m) => m.amount),
  ]);
  for (const money of moneyAmounts(text))
    if (!knownNumbers.has(money.amount)) problems.push(money.text);

  // Any other large number may also repeat what the customer wrote, such as a
  // PIN code.
  const rest = text.replace(LINK, " ").replace(PHONE, " ").replace(MONEY, " ").replace(PERCENT, " ");
  const customerNumbers = new Set(numbers(normalizeDigits(customerText)));
  for (const value of numbers(rest))
    if (value >= 100 && !knownNumbers.has(value) && !customerNumbers.has(value))
      problems.push(String(value));

  return [...new Set(problems)];
}

// "AED 498", "£168", "C$220". Rupees are left out: they are written in many ways.
const FOREIGN_PRICE = /([A-Z]{0,2}[$€£]|\b(?!INR\b)[A-Z]{3}\b)\s?(\d[\d,]*)/g;
const CURRENCY = /[A-Z]{0,2}[$€£]|\b(?:AED|QAR|OMR|KWD|LKR|MVR|USD|EUR|GBP|CAD|AUD|NZD|SGD|NGN|IDR|MYR|SAR|BHD|ZAR|KES|PHP|THB|RUB)\b/;

/** Foreign prices whose currency and amount are not together on a line of the business info. */
export function wrongCurrencyPrices(reply: string, businessInfo: string): string[] {
  const lines = businessInfo.split("\n").map((line) => ({
    currencies: new Set([...line.matchAll(FOREIGN_PRICE)].map((match) => match[1])),
    amounts: new Set((line.match(/\d[\d,]*/g) ?? []).map((n) => n.replace(/\D/g, ""))),
  }));
  return [...reply.matchAll(FOREIGN_PRICE)]
    .filter(([, currency]) => CURRENCY.test(currency))
    .filter(
      ([, currency, amount]) =>
        !lines.some((line) => line.currencies.has(currency) && line.amounts.has(amount.replace(/\D/g, "")))
    )
    .map(([price]) => price);
}

export function fitsInstagram(text: string) {
  return Buffer.byteLength(text, "utf8") <= MAX_REPLY_BYTES;
}
