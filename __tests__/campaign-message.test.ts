import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    aiSettings: { findUnique: vi.fn() },
    postTarget: { findFirst: vi.fn() },
  },
  generateJson: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: m.prisma }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (v: string) => v }));
vi.mock("@/lib/ai/gemini", () => ({ generateJson: m.generateJson }));

import {
  buildCampaignSystemPrompt,
  checkCampaignMessage,
  isBareKeyword,
  isCommercialEnquiry,
  isBare,
  linesToCopy,
  priceLines,
  personalizeCampaignMessage,
  scriptHint,
  separateCopiedLines,
  postCaptionFor,
} from "@/lib/ai/campaign-message";

const BUSINESS = "Towers from 6,900 rupees. 28 towers fit in 400 sq ft. WhatsApp https://wa.me/919380360225";
const REVEAL =
  "💬 Chat with us on WhatsApp: https://wa.me/919380360225\n\n📞 Call us on: +91 9380360225\n\n🔗 Click the link in our bio";

const input = {
  account: { username: "verticalhydrofarming", workspaceId: "ws" },
  kind: "reveal" as const,
  template: REVEAL,
  customerName: "kiran_mehta23",
  customerText: "Farm",
  where: "button" as const,
};

describe("checkCampaignMessage", () => {
  it("accepts a personal message that keeps every link and number", () => {
    const draft =
      "Kiran, let us plan your farm together.\nChat with us on WhatsApp: https://wa.me/919380360225\nCall us on +91 9380360225\nThe link in our bio has the shop too. How much space do you have?";
    expect(checkCampaignMessage(draft, input, BUSINESS)).toBeNull();
  });

  it("rejects a message that drops the WhatsApp link or the number", () => {
    expect(checkCampaignMessage("Call us on +91 9380360225", input, BUSINESS)).toMatch(/dropped link/);
    expect(
      checkCampaignMessage("WhatsApp: https://wa.me/919380360225 and our bio link", { ...input, template: "WhatsApp: https://wa.me/919380360225\nCall +91 98765 43210" }, BUSINESS)
    ).toMatch(/dropped number/);
  });

  it("rejects a link, number or price that nobody gave it", () => {
    const keep = "https://wa.me/919380360225 +91 9380360225, link in our bio";
    expect(checkCampaignMessage(`${keep} see https://scam.example.com`, input, BUSINESS)).toMatch(/new link/);
    expect(checkCampaignMessage(`${keep} or call 98450 12345`, input, BUSINESS)).toMatch(/new number/);
    expect(checkCampaignMessage(`${keep} only ₹4,999 today`, input, BUSINESS)).toMatch(/not in business info/);
  });

  it("keeps the team's instructions and notes, and rejects stock phrases", () => {
    const keep = "https://wa.me/919380360225 +91 9380360225";
    expect(checkCampaignMessage(keep, input, BUSINESS)).toBe("dropped the link in bio");
    const noted = { ...input, template: "WhatsApp https://wa.me/919380360225\n(you'll see our name as Urban Hydro Towers)" };
    expect(checkCampaignMessage("WhatsApp https://wa.me/919380360225", noted, BUSINESS)).toBe('dropped "Urban Hydro Towers"');
    expect(checkCampaignMessage(`${keep} Thank you for your interest, see our bio`, input, BUSINESS)).toMatch(/stock phrase/);
  });

  it("allows figures from the post they commented on", () => {
    const opening = { ...input, kind: "opening_dm" as const, template: "Tap below 👇", postCaption: "1,120 plants on 28 towers" };
    expect(checkCampaignMessage("1,120 plants is a lot of salad. Tap below for the details.", opening, BUSINESS)).toBeNull();
  });

  it("keeps prices out of the public reply and the first message", () => {
    const business = "20 planter tower: ₹4,900\n30 planter tower: Rs. 5,900";
    for (const kind of ["opening_dm", "public_reply"] as const) {
      const first = { ...input, kind, template: "Tap below 👇" };
      expect(checkCampaignMessage("Home towers start at ₹4,900. Tap below.", first, business)).toBe("states a price");
      expect(checkCampaignMessage("Towers are priced at 5,900. Tap below.", first, business)).toBe("states a price");
      expect(checkCampaignMessage("The 20 planter tower suits a balcony. Tap below.", first, business)).toBeNull();
    }
  });

  it("keeps public replies short and free of links", () => {
    const reply = { ...input, kind: "public_reply" as const, template: "Thanks! We've sent you a DM 🌱" };
    expect(checkCampaignMessage("Love that you want a farm, Kiran! Sent you a DM.", reply, BUSINESS)).toBeNull();
    expect(checkCampaignMessage("x".repeat(151), reply, BUSINESS)).toBe("too long");
    expect(checkCampaignMessage("DM'd you, or see https://wa.me/919380360225", reply, BUSINESS)).toMatch(/new link/);
  });
});

describe("personalizeCampaignMessage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AI_REPLIES_DISABLED_ACCOUNTS;
    delete process.env.AI_CAMPAIGN_MESSAGES;
    m.prisma.aiSettings.findUnique.mockResolvedValue({ mode: "AUTO", apiKey: "key", businessInfo: BUSINESS });
  });

  it("returns the message the AI wrote when it passes the checks", async () => {
    const written = "Kiran, a farm it is.\nhttps://wa.me/919380360225\n+91 9380360225\nAlso the link in our bio.";
    m.generateJson.mockResolvedValue({ message: written });
    await expect(personalizeCampaignMessage(input)).resolves.toBe(written);
    const call = m.generateJson.mock.calls[0][0];
    expect(call.system).toContain("@verticalhydrofarming");
    expect(call.input).toContain('"what_they_wrote":"Farm"');
    expect(call.input).toContain("team_message_for_everyone");
  });

  it("falls back to the template on a failed check, an error or AI turned off", async () => {
    m.generateJson.mockResolvedValue({ message: "Call us!" });
    await expect(personalizeCampaignMessage(input)).resolves.toBeNull();

    m.generateJson.mockRejectedValue(new Error("Gemini down"));
    await expect(personalizeCampaignMessage(input)).resolves.toBeNull();

    m.prisma.aiSettings.findUnique.mockResolvedValue({ mode: "DRAFT", apiKey: "key", businessInfo: BUSINESS });
    await expect(personalizeCampaignMessage(input)).resolves.toBeNull();
  });

  it("never writes for an account of another business", async () => {
    process.env.AI_REPLIES_DISABLED_ACCOUNTS = "qrpress.in";
    await expect(
      personalizeCampaignMessage({ ...input, account: { username: "qrpress.in", workspaceId: "ws" } })
    ).resolves.toBeNull();
    expect(m.generateJson).not.toHaveBeenCalled();
  });

  it("writes from the account's own business info when it has one", async () => {
    m.generateJson.mockResolvedValue({ message: "no" });
    await personalizeCampaignMessage({
      ...input,
      customerText: "Shop",
      account: { username: "qrpress.in", workspaceId: "ws", aiBusinessInfo: "QR print orders." },
    });
    const call = m.generateJson.mock.calls[0][0];
    expect(call.system).toContain("QR print orders.");
    expect(call.system).not.toContain(BUSINESS);
    expect(call.system).not.toContain("home or farm");
    expect(call.input).toContain("too short to show their language");
  });

  it("can be switched off for every account", async () => {
    process.env.AI_CAMPAIGN_MESSAGES = "off";
    await expect(personalizeCampaignMessage(input)).resolves.toBeNull();
    expect(m.prisma.aiSettings.findUnique).not.toHaveBeenCalled();
  });
});

describe("lines the AI copies as they are", () => {
  it("picks the lines with a link, a number, the bio or a note", () => {
    const template =
      "💬 Chat with us on WhatsApp: https://wa.me/919380360225\n(you'll see our name as Urban Hydro Towers)\n\n📞 Call us on: +91 9380360225\n\n🔗 Click the link in our bio\nThanks!";
    expect(linesToCopy(template)).toEqual([
      "💬 Chat with us on WhatsApp: https://wa.me/919380360225",
      "(you'll see our name as Urban Hydro Towers)",
      "📞 Call us on: +91 9380360225",
      "🔗 Click the link in our bio",
    ]);
  });
});

describe("layout and language", () => {
  it("puts a copied line that ran on after a sentence on its own line", () => {
    const template = "💬 WhatsApp: https://wa.me/919380360225\n🔗 Click the link in our bio";
    expect(
      separateCopiedLines("Rahul, the 40 planter is ₹6,900. 💬 WhatsApp: https://wa.me/919380360225 🔗 Click the link in our bio Which city?", template)
    ).toBe("Rahul, the 40 planter is ₹6,900.\n💬 WhatsApp: https://wa.me/919380360225\n🔗 Click the link in our bio\nWhich city?");
  });

  it("notices Hindi typed in English letters", () => {
    expect(scriptHint("kitne ka hai bhai")).toMatch(/English letters/);
    expect(scriptHint("40 wala kitne ka hai")).toMatch(/English letters/);
    expect(scriptHint("How much for the 40 plant tower?")).toBeNull();
    expect(scriptHint("Farm")).toBeNull();
  });
});

describe("farm and business enquiries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AI_CAMPAIGN_MESSAGES;
    delete process.env.AI_REPLIES_DISABLED_ACCOUNTS;
    m.prisma.aiSettings.findUnique.mockResolvedValue({ mode: "AUTO", apiKey: "key", businessInfo: BUSINESS });
  });
  const COMMERCIAL = "Our commercial team on WhatsApp: +91 7019769933";

  it("recognises farm, business and large-space enquiries", () => {
    for (const text of ["Farm", "price for 500 sq ft?", "I have 100m2 greenhouse", "commercial setup", "2 acres"])
      expect(isCommercialEnquiry(text)).toBe(true);
    for (const text of ["Price", "How much for the 40 plant tower?", "balcony", null])
      expect(isCommercialEnquiry(text)).toBe(false);
  });

  it("lets the AI pick the commercial message and checks it against that one", async () => {
    m.generateJson.mockResolvedValue({ audience: "commercial", message: "For a 500 sq ft farm, our commercial team plans it with you: +91 7019769933 on WhatsApp." });
    const out = await personalizeCampaignMessage({ ...input, customerText: "500 sq ft farm", commercialTemplate: COMMERCIAL });
    expect(out).toContain("7019769933");
    const call = m.generateJson.mock.calls[0][0];
    expect(call.input).toContain("team_message_for_commercial");
    expect(call.system).toContain('"commercial": a farm');
  });

  it("retries once when the first draft breaks a rule", async () => {
    m.generateJson
      .mockResolvedValueOnce({ audience: "commercial", message: "Kindly contact +91 7019769933." })
      .mockResolvedValueOnce({ audience: "commercial", message: "Our commercial team will plan it with you: +91 7019769933" });
    await expect(
      personalizeCampaignMessage({ ...input, commercialTemplate: COMMERCIAL })
    ).resolves.toBe("Our commercial team will plan it with you: +91 7019769933");
    expect(m.generateJson).toHaveBeenCalledTimes(2);
    expect(m.generateJson.mock.calls[1][0].input).toContain("Your last draft was rejected: stock phrase");
  });
});

describe("campaign prompt and post caption", () => {
  it("tells the AI what to write and what never to add", () => {
    const prompt = buildCampaignSystemPrompt("verticalhydrofarming", BUSINESS, "opening_dm");
    expect(prompt).toContain(BUSINESS);
    expect(prompt).toContain("tap the button below");
    expect(prompt).toContain("Never add a link or phone number that is not in the team's message");
  });

  it("reads the caption of a post published through the app", async () => {
    m.prisma.postTarget.findFirst.mockResolvedValue({ post: { caption: "No land? 400 sq ft" } });
    await expect(postCaptionFor("1789")).resolves.toBe("No land? 400 sq ft");
    await expect(postCaptionFor(null)).resolves.toBeNull();
  });
});

describe("messages that list prices", () => {
  const HOME =
    "Hi! 🌱 Here are the home tower prices:\n\n20 plants: ₹4,900\n30 plants: ₹5,900\n40 plants: ₹6,900\n+ delivery in India\n\nNo soil. Each one needs just 2 ft × 2 ft.\n\nPrefer WhatsApp? https://wa.me/919380360225";
  const INFO =
    "20 planter kit: ₹4,900\n30 planter kit: ₹5,900\n40 planter kit: ₹6,900\nOrder: https://verticalhydrofarms.com/india\nUAE: AED 498 / 550 / 616. https://verticalhydrofarms.com/uae\nWhatsApp https://wa.me/919380360225\n2 x 2 feet";
  const dm = { ...input, kind: "dm" as const, template: HOME, where: "comment" as const };
  const WA = "Prefer WhatsApp? https://wa.me/919380360225";
  const PRICES = "20 plants: ₹4,900\n30 plants: ₹5,900\n40 plants: ₹6,900\n+ delivery in India";
  const UAE = `UAE prices, door delivery included:\n20 plants: AED 498\n30 plants: AED 550\n40 plants: AED 616\nhttps://verticalhydrofarms.com/uae\n${WA}`;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AI_CAMPAIGN_MESSAGES;
    delete process.env.AI_REPLIES_DISABLED_ACCOUNTS;
    m.prisma.aiSettings.findUnique.mockResolvedValue({ mode: "AUTO", apiKey: "key", businessInfo: INFO });
  });

  it("tells bare keywords and emoji from real questions", () => {
    const keywords = ["PRICE", "HOW MUCH", "TOWER", "FARM", "टावर"];
    for (const text of ["TOWER", "price", "Price please!!", "pp", "❤️", "👍🏿", "how much?", "tower price", "टावर 🌱"])
      expect(isBareKeyword(text, keywords), text).toBe(true);
    for (const text of ["price in Dubai?", "kitne ka hai bhai", "ಬೆಲೆ ಎಷ್ಟು?", "3", "towering", "price for 1000 sq ft farm", "", null])
      expect(isBareKeyword(text, keywords), String(text)).toBe(false);
  });

  it("copies the price lines and the delivery line", () => {
    expect(priceLines(HOME)).toEqual(PRICES.split("\n"));
    expect(linesToCopy(HOME)).toEqual([...PRICES.split("\n"), WA]);
    expect(priceLines("+ delivery on time\nhttps://wa.me/919380360225")).toEqual([]);
  });

  it("rejects a draft that drops a price or the delivery line", () => {
    expect(checkCampaignMessage(`Namaste!\n${PRICES}\n${WA}`, dm, INFO)).toBeNull();
    expect(checkCampaignMessage(`Hi\n${PRICES.replace("30 plants: ₹5,900\n", "")}\n${WA}`, dm, INFO)).toBe(
      'dropped line "30 plants: ₹5,900"'
    );
    expect(checkCampaignMessage(`Hi\n${PRICES.replace("\n+ delivery in India", "")}\n${WA}`, dm, INFO)).toBe(
      'dropped line "+ delivery in India"'
    );
  });

  it("accepts another country's prices and link, complete and without India's", () => {
    const abroad = { allowInfoLinks: true, customerCountry: "UAE" };
    expect(checkCampaignMessage(UAE, dm, INFO, abroad)).toBeNull();
    expect(checkCampaignMessage(UAE.replace("30 plants: AED 550\n", ""), dm, INFO, abroad)).toBe("dropped the UAE price 550");
    expect(checkCampaignMessage(`20 plants: ₹4,900\n${UAE}`, dm, INFO, abroad)).toMatch(/India prices/);
    // A country without listed prices: the team shares them.
    expect(checkCampaignMessage(`Our team will share the UK prices with you.\n${WA}`, dm, INFO, { ...abroad, customerCountry: "UK" })).toBeNull();
    // Without a named country the India lines stay required.
    expect(checkCampaignMessage(UAE, dm, INFO, { allowInfoLinks: true })).toMatch(/dropped line/);
  });

  it("never gives a country another one's prices or currency", () => {
    const info = `${INFO}\nGermany and Europe: €168 / €190 / €210. https://verticalhydrofarms.com/europe\nFor the UK and any other country, the team shares prices on WhatsApp.`;
    const prices = (sign: string, link = "https://verticalhydrofarms.com/europe\n") =>
      `Prices:\n20 plants: ${sign}168\n30 plants: ${sign}190\n40 plants: ${sign}210\n${link}${WA}`;
    const check = (text: string, customerCountry: string) =>
      checkCampaignMessage(text, dm, info, { allowInfoLinks: true, customerCountry });
    expect(check(prices("€"), "Germany")).toBeNull();
    expect(check(prices("€"), "France")).toBeNull();
    expect(check(prices("£"), "UK")).toMatch(/no listed prices for UK/);
    expect(check(prices("€"), "UK")).toMatch(/no listed prices for UK/);
    expect(check(prices("£"), "France")).toMatch(/wrong currency £/);
    expect(check(prices("€", ""), "UK")).toMatch(/without the order link/);
  });

  it("allows links from the business info only in the details, and no others", () => {
    const text = `Hi\n${PRICES}\nhttps://verticalhydrofarms.com/india\n${WA}`;
    expect(checkCampaignMessage(text, dm, INFO, { allowInfoLinks: true })).toBeNull();
    expect(checkCampaignMessage(text, dm, INFO)).toMatch(/new link/);
    expect(checkCampaignMessage(`${text}\nhttps://evil.example.com`, dm, INFO, { allowInfoLinks: true })).toMatch(/new link evil/);
    expect(
      checkCampaignMessage("Sent! https://verticalhydrofarms.com/india", { ...dm, kind: "public_reply", template: "Sent!" }, INFO, { allowInfoLinks: true })
    ).toMatch(/new link/);
  });

  it("uses the country the AI read from the comment, and ignores India", async () => {
    m.generateJson.mockResolvedValue({ message: UAE, customer_country: "UAE" });
    await expect(personalizeCampaignMessage({ ...dm, customerText: "price in Dubai?" })).resolves.toBe(UAE);
    const call = m.generateJson.mock.calls[0][0];
    expect(call.input).toContain("india_price_lines");
    expect(call.system).toContain("customer_country");
    m.generateJson.mockResolvedValue({ message: UAE, customer_country: "India" });
    await expect(personalizeCampaignMessage({ ...dm, customerText: "price?" })).resolves.toBeNull();
  });

  it("rejects an English draft for a customer who wrote in Kannada", async () => {
    const english = `ಬೆಲೆ ಎಷ್ಟು?\n${PRICES}\nWhich city are you in?\n${WA}`;
    const kannada = `ನಮಸ್ಕಾರ! ಬೆಲೆಗಳು:\n${PRICES}\nನೀವು ಯಾವ ಊರಿನವರು?\n${WA}`;
    m.generateJson
      .mockResolvedValueOnce({ message: english, customer_country: null })
      .mockResolvedValueOnce({ message: kannada, customer_country: null });
    await expect(personalizeCampaignMessage({ ...dm, customerText: "ಬೆಲೆ ಎಷ್ಟು?" })).resolves.toBe(kannada);
    expect(m.generateJson.mock.calls[0][0].input).toContain("Kannada script");
    expect(m.generateJson.mock.calls[1][0].input).toContain("not written in Kannada");
  });

  it("changes nothing for an account with its own business info", async () => {
    m.generateJson.mockResolvedValue({ message: `Hi\n${PRICES}\nhttps://verticalhydrofarms.com/india\n${WA}` });
    await expect(
      personalizeCampaignMessage({ ...dm, account: { ...input.account, aiBusinessInfo: INFO } })
    ).resolves.toBeNull();
    const call = m.generateJson.mock.calls[0][0];
    expect(call.input).not.toContain("india_price_lines");
    expect(call.system).not.toContain("customer_country");
  });
});

describe("a draft with nothing but the contact line", () => {
  const farm = "Hi! Yes, we set up complete tower farms with layout, installation and training.\n\nMessage our farm team here: https://wa.me/917019769933";
  it("is not a message", () => {
    expect(isBare("Message our farm team here: https://wa.me/917019769933", farm)).toBe(true);
    expect(isBare("For 1 acre the team plans the layout with you.\nMessage our farm team here: https://wa.me/917019769933", farm)).toBe(false);
    expect(isBare("WhatsApp: https://wa.me/917019769933", "WhatsApp: https://wa.me/917019769933")).toBe(false);
  });
});
