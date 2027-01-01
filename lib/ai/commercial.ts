// Farm, business and large-space enquiries go to the commercial team. Used
// when the AI cannot decide (it is off, slow or its draft is rejected).
const COMMERCIAL_WORDS =
  /\b(farms?|farming|commercial|business|startup|project|greenhouse|green house|poly ?house|net ?house|acres?|guntha|hectares?|sq\.? ?ft|sqft|square (?:feet|foot|met(?:er|re)s?)|m2|m²|sq\.? ?m)\b/i;

/** Whether what the customer wrote is a farm or business enquiry. */
export function isCommercialEnquiry(text: string | null | undefined): boolean {
  return COMMERCIAL_WORDS.test(text ?? "");
}
