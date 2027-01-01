/** Digits with the country code, or null. Ten digits alone are an Indian mobile. */
export function normalizePhone(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim();
  const digits = text.replace(/\D/g, "").replace(/^00/, "");
  if (/^[6-9]\d{9}$/.test(digits) && !text.startsWith("+")) return `91${digits}`;
  if (/^0[6-9]\d{9}$/.test(digits)) return `91${digits.slice(1)}`;
  return digits.length >= 11 && digits.length <= 15 && !digits.startsWith("0") ? digits : null;
}

/** A phone number written in a message. Ids, PIN codes and links do not count. */
export function phoneIn(text: string): string | null {
  for (const [match] of text.matchAll(/(?<![\d/])\+?\d(?:[ -]?\d){9,14}(?!\d)/g)) {
    const phone = normalizePhone(match);
    // Without "+", only the Indian forms are certain to be a phone number.
    if (phone && (match.startsWith("+") || /^91[6-9]\d{9}$/.test(phone))) return phone;
  }
  return null;
}
