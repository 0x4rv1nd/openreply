import { beforeEach, describe, expect, it, vi } from "vitest";

const generateJson = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/gemini", () => ({ generateJson }));

import { buildSystemPrompt, draftReply } from "@/lib/ai/reply";
import { fitsInstagram, wrongCurrencyPrices } from "@/lib/ai/reply-checks";
import { contactPromise, prefillsIn, stripPrefill, usablePrefill, withPrefill } from "@/lib/ai/whatsapp-prefill";

const HOME = "https://wa.me/919380360225";
const FARM = "https://wa.me/917019769933";
const INFO = `20 planter kit: ₹4,900\nWhatsApp: ${HOME}?text=Hi%2C%20I%20want%20a%20tower\nFarms: ${FARM}?text=Hi%2C%20I%20want%20a%20farm`;
const textOf = (message: string) => new URL(message.match(/https:\/\/wa\.me\S+/)![0]).searchParams.get("text");

describe("WhatsApp links with a starting text", () => {
  it("reads the team's texts and hides them from the AI", () => {
    expect([...prefillsIn(INFO)]).toEqual([
      ["919380360225", "Hi, I want a tower"],
      ["917019769933", "Hi, I want a farm"],
    ]);
    expect(stripPrefill(INFO)).toContain(`WhatsApp: ${HOME}\n`);
    expect(prefillsIn(`Plain ${HOME}`, null).size).toBe(0);
  });

  it("uses the personal text, then the team's, then the bare link when it is too long", () => {
    const prefills = prefillsIn(INFO);
    const own = "Hi, I want a 40 plant tower (balcony) in Pune";
    expect(textOf(withPrefill(`Tap:\n${HOME}`, prefills, own, () => true))).toBe(own);
    expect(textOf(withPrefill(`Tap:\n${HOME}`, prefills, own, (t) => t.length < 70))).toBe("Hi, I want a tower");
    expect(withPrefill(`Tap:\n${HOME}`, prefills, own, () => false)).toBe(`Tap:\n${HOME}`);
    expect(withPrefill(`Tap:\n${HOME}`, prefillsIn(), own, () => true)).toBe(`Tap:\n${HOME}`);
  });

  it("refuses a personal text with a number, price, link or size they never gave", () => {
    expect(usablePrefill("Hi, I want a farm of 1,000 sq ft in Pune", "1000 sq ft Pune")).toBeTruthy();
    expect(usablePrefill("Hi, I want a farm of 2000 sq ft", "1000 sq ft Pune")).toBeNull();
    expect(usablePrefill("Hi, my number is 98765 43210", "98765 43210")).toBeNull();
    expect(usablePrefill("Hi, I want the ₹4900 tower", "4900")).toBeNull();
    expect(usablePrefill("See https://evil.example now", "")).toBeNull();
    expect(usablePrefill(null, "")).toBeNull();
  });

  it("notices promises to contact the customer, and nothing else", () => {
    for (const text of [
      "Our team will contact you on WhatsApp",
      "We'll message you soon",
      "Which mobile number can our team reach you on?",
      "The team will confirm the delivery",
      "Someone will get back to you",
    ])
      expect(contactPromise(text), text).toBeTruthy();
    for (const text of [
      "Tap the link to message us on WhatsApp",
      "We train you on everything, and we have a warehouse in Bangalore",
      "Send us your city and mobile number",
      "Our team can help you choose a size",
    ])
      expect(contactPromise(text), text).toBeNull();
  });
});

describe("AI replies with a starting text", () => {
  const draft = (text: string, businessInfo = INFO, ownBusiness = false) =>
    draftReply({ apiKey: "k", accountName: "towers", businessInfo, ownBusiness, messages: [{ text, fromMe: false }] });

  beforeEach(() => generateJson.mockReset());

  it("puts the customer's own words on the link", async () => {
    generateJson.mockResolvedValue({ reply: `Good size for a balcony.\n${HOME}`, action: "reply", whatsapp_text: "Hi, I want a 40 plant tower in Pune" });
    const result = await draft("40 plants, Pune");
    expect(textOf(result.reply)).toBe("Hi, I want a 40 plant tower in Pune");
    expect(result.unsupported).toEqual([]);
    expect(fitsInstagram(result.reply)).toBe(true);
    expect(generateJson.mock.calls[0][0].system).not.toContain("?text=");
  });

  it("adds the link when the AI left it out: the farm one for a farm", async () => {
    generateJson.mockResolvedValue({ reply: "Which city is it in?", action: "reply", whatsapp_text: null });
    expect((await draft("I want to start a farm")).reply).toContain(`${FARM}?text=`);
    expect((await draft("for my balcony")).reply).toContain(`${HOME}?text=`);
  });

  it("writes again after a promise, and keeps a second one from being sent", async () => {
    generateJson
      .mockResolvedValueOnce({ reply: "Our team will call you.", action: "reply", whatsapp_text: null })
      .mockResolvedValueOnce({ reply: "Tap the link to talk to us.", action: "reply", whatsapp_text: null });
    expect((await draft("call me")).unsupported).toEqual([]);
    expect(generateJson).toHaveBeenCalledTimes(2);
    generateJson.mockResolvedValue({ reply: "Our team will call you.", action: "reply", whatsapp_text: null });
    expect((await draft("call me")).unsupported).toHaveLength(1);
  });

  it("never sends a listed price under another currency", async () => {
    const info = `${INFO}\nEurope: €168 / €190 / €210\nUAE: AED 498 / 550 / 616\nCanada: C$220 / C$245`;
    expect(wrongCurrencyPrices("€168, AED 550, AED 616 and C$245", info)).toEqual([]);
    expect(wrongCurrencyPrices("£168 or $220 or AED 168", info)).toEqual(["£168", "$220", "AED 168"]);
    expect(wrongCurrencyPrices("PIN 587125, TDS 800, ₹4,900", info)).toEqual([]);
    generateJson.mockResolvedValue({ reply: "It is £168.", action: "reply", whatsapp_text: null });
    expect((await draft("price for uk?", info)).unsupported).toContain("£168");
    expect(generateJson).toHaveBeenCalledTimes(2);
  });

  it("changes nothing for another business or plain links", async () => {
    generateJson.mockResolvedValue({ reply: "Our team will message you.", action: "reply" });
    expect((await draft("hi", INFO, true)).reply).toBe("Our team will message you.");
    expect((await draft("hi", stripPrefill(INFO))).reply).toBe("Our team will message you.");
    expect(generateJson).toHaveBeenCalledTimes(2);
    expect(buildSystemPrompt("a", "b", true)).toContain("say the team will message them on WhatsApp");
  });
});
