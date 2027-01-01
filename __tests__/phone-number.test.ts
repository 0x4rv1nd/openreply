import { describe, expect, it } from "vitest";
import { normalizePhone, phoneIn } from "@/lib/phone-number";

describe("phone numbers", () => {
  it("writes a number one way", () => {
    for (const raw of ["98450 12345", "+91 98450-12345", "09845012345", "919845012345", "0091 9845012345"])
      expect(normalizePhone(raw), raw).toBe("919845012345");
    for (const raw of ["12345", "", null, "411001"]) expect(normalizePhone(raw)).toBeNull();
  });

  it("finds a number in a sentence but not in ids, PIN codes or links", () => {
    expect(phoneIn("call me 98450 12345 pls")).toBe("919845012345");
    expect(phoneIn("2 Pune 411001 9845012345")).toBe("919845012345");
    expect(phoneIn("Dubai +971 50 123 4567")).toBe("971501234567");
    for (const text of ["PIN 411001", "order 17841411532331712", "https://wa.me/919380360225", "20 30 40 plants"])
      expect(phoneIn(text), text).toBeNull();
  });
});
