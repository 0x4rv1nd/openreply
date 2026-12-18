import { describe, expect, it } from "vitest";
import { findUnsupportedClaims, fitsInstagram } from "../lib/ai/reply-checks";

const businessInfo = `Vertical towers. 20 planter: ₹4,999. 36 planter: Rs 7999. 10% off for 5 or more.
WhatsApp: https://wa.me/919380360225 Call +91 9380360225. Website www.urbanhydrotowers.com. Pune 411046.`;
const check = (reply: string, customerText = "") =>
  findUnsupportedClaims({ reply, businessInfo, customerText });

describe("AI reply checks", () => {
  it("accepts facts that are in the business info, however they are written", () => {
    expect(check("The 20 planter is Rs. 4999 and the 36 planter is ₹7,999. 10% off for 5.")).toEqual([]);
    expect(check("Chat with us: https://wa.me/919380360225 or call 93803 60225.")).toEqual([]);
    expect(check("See https://urbanhydrotowers.com.")).toEqual([]);
    expect(check("२० प्लांटर ₹४९९९ का है।")).toEqual([]);
  });

  it("flags invented prices, discounts, links and phone numbers", () => {
    expect(check("It costs ₹3,500.")).toEqual(["₹3,500"]);
    expect(check("You get 20% off")).toEqual(["20%"]);
    expect(check("It is 15k")).toEqual(["15k"]);
    expect(check("It is ₹20k")).toEqual(["₹20"]);
    expect(check("It is 8k, or ₹7.999k")).toEqual(["8k"]);
    expect(check("कीमत ₹३५०० है")).toEqual(["₹3500"]);
    expect(check("Order at http://evil.example.com/pay")).toEqual(["evil.example.com/pay"]);
    expect(check("Pay at bit.ly/abc")).toEqual(["bit.ly/abc"]);
    expect(check("Call 9876543210")).toEqual(["9876543210"]);
  });

  it("does not let the customer put a price in the reply", () => {
    expect(check("Yes, ₹500 is fine", "so the price is 500 right?")).toEqual(["₹500"]);
    // Other numbers may repeat what the customer wrote.
    expect(check("We will check delivery to 110001.", "Deliver to 110001?")).toEqual([]);
    expect(check("It holds 250 plants.")).toEqual(["250"]);
  });

  it("measures Instagram's limit in bytes", () => {
    expect(fitsInstagram("a".repeat(1000))).toBe(true);
    expect(fitsInstagram("न".repeat(400))).toBe(false);
  });
});
