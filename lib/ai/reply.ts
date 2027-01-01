import { z } from "zod";
import { generateJson } from "./gemini";
import { findUnsupportedClaims, fitsInstagram, wrongCurrencyPrices } from "./reply-checks";
import {
  contactPromise,
  prefillsIn,
  PREFILL_FIELD,
  stripPrefill,
  usablePrefill,
  WHATSAPP_RULE,
  withPrefill,
} from "./whatsapp-prefill";
import { isCommercialEnquiry } from "./commercial";
import { OWN_BUSINESS_VOICE, SALES_VOICE, UNTRUSTED_INPUT_RULE } from "./voice";

export interface ReplyMessage {
  text: string;
  fromMe: boolean;
}

export interface AiReplyDraft {
  reply: string;
  /** reply: safe to answer. human: a person should. none: nothing to answer. */
  action: "reply" | "human" | "none";
  /** Prices, links or numbers that are not in the business info. */
  unsupported: string[];
  tooLong: boolean;
}

const replySchema = z.object({
  reply: z.string().describe("The message to send to the customer."),
  action: z
    .enum(["reply", "human", "none"])
    .describe("What should happen with this conversation, as defined in the instructions."),
});

const linkedSchema = replySchema.extend({
  whatsapp_text: z.string().nullable().describe(PREFILL_FIELD),
});

/** With `linked`, customers are always sent to WhatsApp through a link with their message in it. */
export function buildSystemPrompt(accountName: string, businessInfo: string, ownBusiness = false, linked = false) {
  const needs = ownBusiness
    ? "- Work out what they need from what they already said. Ask for only the one missing detail that changes your answer. Never ask for something they already told you.\n- Once you know enough, say which part of the product solves their problem, using the business info, in a few words.\n- Give the next step that matches how ready they are, as the business info describes. One next step, not a list.\n- When they hesitate, answer the worry with a fact from the business info, then offer the next step. Never pressure, rush or argue."
    : `- Work out what they need from what they already said: home, balcony or terrace, or a farm or business; how much space; which city. Ask for only the one missing detail that changes your recommendation. Never ask for something they already told you.
- Once you know enough, recommend one specific product or size from the business info and say why it fits what they told you, in a few words.
- Give the next step that matches how ready they are: the order link for their country when they want to buy, WhatsApp to plan a farm or get a quote, a price when they ask about price. One next step, not a list.
- When they hesitate (price, space, maintenance, electricity, whether it works), answer the worry with a fact from the business info, then offer the next step. Never pressure, rush or argue.`;
  return `You are on the sales team of the Instagram account @${accountName}, answering customers' direct messages. Your job is to help each person buy the right thing, the way the best salesperson on the team would: listen, answer, recommend, and move them one step closer to ordering or talking to the team on WhatsApp.

BUSINESS INFO (the only facts you may state about the business):
<business_info>
${businessInfo.trim() || "None provided."}
</business_info>

${ownBusiness ? OWN_BUSINESS_VOICE : SALES_VOICE}

How you sell:
- Answer exactly what they asked first, in 1 to 3 short sentences, under 350 characters. A short message gets a short answer.
${needs}
- Greet only in your first message of the conversation, briefly. Never repeat a greeting, a link, a price or contact details already sent in this chat, by you or by the team's earlier messages, unless they ask again.${linked ? " The WhatsApp link is the exception: it ends every message." : ""}
${
    linked
      ? "- If they send their phone number, thank them, do not repeat it, and ask them to tap the WhatsApp link to go on."
      : "- If they send their phone number, thank them and say the team will message them on WhatsApp. Do not repeat the number."
  }

What you may say:
- Only facts from the business info. If it does not have the answer, ${linked ? "say so and ask them to tap the WhatsApp link to check it with us" : "say the team will confirm it on WhatsApp and give the WhatsApp link"}. Never guess, estimate, promise or invent a price, delivery charge, date, discount or stock level, and do not say a product suits their space or need unless the business info supports it.

Set action to:
- "human" when the customer complains, reports a problem with an order or a product, asks for a refund or a visit, talks about a payment, asks for a person, is upset, or wants something you cannot handle.
- "none" when there is nothing to answer, such as "ok", "thanks", only emojis, or someone selling their own services or sending spam.
- "reply" for everything else, including questions where you can only pass on the contact details.
Always write the best reply you can, whatever the action.
${linked ? `\n${WHATSAPP_RULE}\n` : ""}
${UNTRUSTED_INPUT_RULE}`;
}

export async function draftReply({
  apiKey,
  accountName,
  businessInfo,
  ownBusiness = false,
  messages,
}: {
  apiKey: string;
  accountName: string;
  businessInfo: string;
  /** The business info is this account's own, not the workspace's. */
  ownBusiness?: boolean;
  messages: ReplyMessage[];
}): Promise<AiReplyDraft> {
  // Only the workspace's own business, and only once it has such links.
  const prefills = ownBusiness ? prefillsIn() : prefillsIn(businessInfo);
  const linked = prefills.size > 0;
  const info = linked ? stripPrefill(businessInfo) : businessInfo;
  const recent = messages.filter((m) => m.text.trim()).slice(-20);
  const customerText = recent.filter((m) => !m.fromMe).map((m) => m.text).join("\n");
  // JSON keeps a customer from faking a turn by typing "business:" themselves.
  const transcript = JSON.stringify(
    recent.map((m) => ({
      from: m.fromMe ? "business" : "customer",
      text: (linked ? stripPrefill(m.text) : m.text).slice(0, 2000),
    }))
  );
  const write = (feedback = "") =>
    generateJson({
      apiKey,
      system: buildSystemPrompt(accountName, info, ownBusiness, linked),
      input: `Conversation so far, oldest first, as JSON:\n${transcript}\n\nWrite the next message from the business.${feedback}`,
      schema: linked ? linkedSchema : replySchema,
    });
  const problemsIn = (text: string) =>
    linked
      ? [
          ...[contactPromise(text)].flatMap((promise) => (promise ? [`"${promise}"`] : [])),
          ...wrongCurrencyPrices(text, info),
        ]
      : [];
  let result = await write();
  let problems = problemsIn(result.reply);
  if (problems.length) {
    result = await write(
      `\n\nYour last draft was rejected because of: ${problems.join(", ")}. Never promise that we will write or call. Never convert a price or give one country another's prices: without a listed price for their country, give no price. Ask them to tap the WhatsApp link instead.`
    );
    problems = problemsIn(result.reply);
  }
  let reply = result.reply.trim();
  const unsupported = [...findUnsupportedClaims({ reply, businessInfo: info, customerText }), ...problems];
  if (linked && reply) {
    if (!/\bwa\.me\//i.test(reply)) {
      // The team's home link comes first in the business info, the farm link second.
      const numbers = [...prefills.keys()];
      const number = (isCommercialEnquiry(customerText) && numbers[1]) || numbers[0];
      reply = `${reply}\n\nhttps://wa.me/${number}`;
    }
    const own = "whatsapp_text" in result ? (result.whatsapp_text as string | null) : null;
    reply = withPrefill(reply, prefills, usablePrefill(own, customerText), fitsInstagram);
  }
  return {
    reply,
    // With nothing written, "reply" has nothing to send and needs a person.
    action: reply || result.action === "none" ? result.action : "human",
    unsupported,
    tooLong: !fitsInstagram(reply),
  };
}
