import { z } from "zod";
import { generateJson } from "./gemini";
import type { ReplyMessage } from "./reply";
import { UNTRUSTED_INPUT_RULE } from "./voice";

const verdictSchema = z.object({
  status: z
    .enum(["undecided", "ordered", "declined", "complaint", "commercial", "gave_contact", "needs_person", "answered"])
    .describe("Where this customer stands, as defined in the instructions."),
});

export type FollowUpVerdict = z.infer<typeof verdictSchema>["status"];

const SYSTEM = `You read an Instagram chat between a business that sells hydroponic plant towers and one customer. A few hours have passed since the customer last wrote. Decide where the customer stands, so the team knows whether a friendly reminder asking for their size and city makes sense.

Pick the first one that fits:
- "complaint": they are unhappy, distrust the business, or report a problem.
- "ordered": they ordered, paid, or already own the product.
- "declined": they said no, not now, too expensive and left it there, or asked not to be messaged.
- "gave_contact": they gave a phone number or email, or said they will call or have moved to WhatsApp.
- "needs_person": they asked for a call, a visit or a person, or the business said the team will get back to them about something.
- "commercial": they want a farm or a business setup, or a space of about 300 sq ft or more. When the business asked where they would keep the tower and listed "3. Farm or business", the answer "3" means this.
- "answered": they already told both the size they want (20, 30 or 40 plants) and their city.
- "undecided": a home customer who showed interest and went quiet.

${UNTRUSTED_INPUT_RULE}`;

/** Where the customer stands, judged from the whole conversation. */
export async function judgeFollowUp({
  apiKey,
  messages,
}: {
  apiKey: string;
  messages: ReplyMessage[];
}): Promise<FollowUpVerdict> {
  const transcript = JSON.stringify(
    messages
      .filter((m) => m.text.trim())
      .slice(-20)
      .map((m) => ({ from: m.fromMe ? "business" : "customer", text: m.text.slice(0, 2000) }))
  );
  const result = await generateJson({
    apiKey,
    system: SYSTEM,
    input: `Conversation, oldest first, as JSON:\n${transcript}`,
    schema: verdictSchema,
  });
  return result.status;
}
