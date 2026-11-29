import { describe, expect, test } from "vitest";
import { coverageText } from "../../ui/src/lib/format.ts";

describe("coverageText", () => {
  test("flattens nested coverage objects instead of printing [object Object]", () => {
    const t = coverageText({
      permits: 78020,
      seed_source: "atlas",
      atlas_county_root: "baguqeerahfw4wnjiumsos6e2i3r2lcmaadfuvi54o7qx75xqx2vei42wpmvq",
      without_published_seed: { parcels: 530, permits: 3345 },
      published_property_cids: { matched: 26663, missing: 0, sample: [] },
    });
    expect(t).not.toContain("[object Object]");
    expect(t).toContain("permits 78,020");
    expect(t).toContain("without_published_seed parcels 530");
    expect(t).toContain("published_property_cids matched 26,663");
    expect(t).not.toContain("sample");
    expect(t).not.toContain("baguqeerahfw4wnjiumsos6e2i3r2lcmaadfuvi54o7qx75xqx2vei42wpmvq");
  });
});
