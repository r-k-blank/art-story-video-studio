import assert from "node:assert/strict";
import { test } from "node:test";
import { enrichBeatsWithRegions, keepRegionIds, regionMatchScore } from "../region-matching.js";

const regions = [
  { id: "region-overview", label: "Whole composition", kind: "environment", anchor_x: .5, anchor_y: .5, confidence: 1, quality_score: 1,
    safe_zoom_vertical: 1, recommended_zoom_vertical: 1, safe_zoom_horizontal: 1, recommended_zoom_horizontal: 1 },
  { id: "palette", label: "Palette", reason: "Small wooden palette", keywords: ["palette"], kind: "object", anchor_x: .2, anchor_y: .7,
    confidence: .55, quality_score: .5, safe_zoom_vertical: 2.4, recommended_zoom_vertical: 2.1, safe_zoom_horizontal: 3, recommended_zoom_horizontal: 2.6 },
  { id: "painter", label: "Woman holding a palette and brushes", reason: "Seated painter with her palette", keywords: ["woman", "palette", "brushes"], kind: "object",
    anchor_x: .6, anchor_y: .4, confidence: .95, quality_score: .9, safe_zoom_vertical: 1.5, recommended_zoom_vertical: 1.3, safe_zoom_horizontal: 1.8, recommended_zoom_horizontal: 1.6 },
];

test("an evidence-linked region chosen by the story is never replaced by a lexical guess", () => {
  // The larger, more confident region mentions the same word, so ranking alone picks it.
  assert.ok(regionMatchScore("Palette", regions[2]) > regionMatchScore("Palette", regions[1]));
  const [beat] = enrichBeatsWithRegions([{ start_seconds: 0, end_seconds: 4, focus_label: "Palette", region_id: "palette", x: .5, y: .5, zoom: 1.8,
    narrative_role: "hook", evidence_claim_ids: ["claim-1"] }], regions, "vertical");
  assert.equal(beat.region_id, "palette");
  assert.equal(beat.x, .2); assert.equal(beat.y, .7); assert.equal(beat.zoom, 2.1);
  assert.equal(beat.region_confidence, .55); assert.deepEqual(beat.evidence_claim_ids, ["claim-1"]);
  assert.equal(enrichBeatsWithRegions([{ focus_label: "Palette", region_id: "palette" }], regions, "horizontal")[0].zoom, 2.6);
});

test("beats without a known region keep the narration-based ranking", () => {
  for (const beat of [{ focus_label: "Palette" }, { focus_label: "Palette", region_id: "not-in-this-analysis" }]) {
    const [result] = enrichBeatsWithRegions([beat], regions, "vertical");
    assert.equal(result.region_id, "painter"); assert.equal(result.x, .6);
  }
  // No usable words: the most reliable region wins on confidence and framing quality.
  assert.equal(enrichBeatsWithRegions([{ focus_label: "" }], regions, "vertical")[0].region_id, "painter");
  assert.deepEqual(enrichBeatsWithRegions([{ focus_label: "Palette" }], [], "vertical"), [{ focus_label: "Palette" }]);
});

test("zoom never exceeds the safe crop for the chosen region", () => {
  const tight = [{ ...regions[1], recommended_zoom_vertical: 4, safe_zoom_vertical: 2.4 }];
  assert.equal(enrichBeatsWithRegions([{ focus_label: "Palette", region_id: "palette" }], tight, "vertical")[0].zoom, 2.4);
});

test("subject words such as drawing or ritual stay matchable on other paintings", () => {
  const sketch = [{ id: "sketchbook", label: "Girl drawing in a sketchbook", kind: "object", anchor_x: .4, anchor_y: .6, confidence: .5, quality_score: .5 },
    { id: "window", label: "Bright window", kind: "object", anchor_x: .8, anchor_y: .2, confidence: .9, quality_score: .9 }];
  assert.ok(regionMatchScore("She keeps drawing while the others talk.", sketch[0]) > regionMatchScore("She keeps drawing while the others talk.", sketch[1]));
  assert.equal(enrichBeatsWithRegions([{ focus_label: "Drawing" }], sketch, "vertical")[0].region_id, "sketchbook");
});

test("the words name a region only through two subject words or a unique label word", async () => {
  const { namedRegion, boxShareInside, meaningfulTokens } = await import("../region-matching.js");
  assert.deepEqual([...meaningfulTokens("children sit at the tables")], ["child", "sit", "table"]);
  assert.deepEqual([...meaningfulTokens("These small turns gather attention")], ["turn", "gather", "attention"], "descriptive words name nothing");
  // Found with Caravaggio's David (5 December 2026): "his" lost its "s" and matched a reason's "his clothing" as "hi".
  assert.deepEqual([...meaningfulTokens("offering his own head, as its owner has")], ["offer", "head", "owner"], "stop words are dropped as written");
  assert.equal(regionMatchScore("his own head", { label: "Standing figure", reason: "Frames his clothing" }), 0);
  const scene = [
    { id: "region-overview", label: "Full composition", keywords: ["painting"], confidence: 1, quality_score: 1, x: 0, y: 0, width: 1, height: 1 },
    { id: "man", label: "Man in dark coat and brown cloak", keywords: ["man", "dark coat"], kind: "object", confidence: .66, quality_score: .85, x: .155, y: .238, width: .177, height: .54 },
    { id: "pair", label: "Entering man and woman turning toward him", keywords: ["man entering", "woman turning", "doorway"], kind: "relation", confidence: .66, quality_score: .85, x: .155, y: .238, width: .644, height: .54 },
    { id: "child-table", label: "Child in pale blouse at table", keywords: ["child", "pale blouse", "leaning over table"], kind: "face", confidence: .75, quality_score: .89, x: .82, y: .439, width: .127, height: .123 },
    { id: "picture", label: "Small askew picture on right wall", keywords: ["small picture", "askew frame"], confidence: .74, quality_score: .88, x: .911, y: .236, width: .043, height: .069 },
    { id: "hand", label: "Man's hand holding a cap", keywords: ["hand", "cap"], kind: "object", confidence: .62, quality_score: .83, x: .225, y: .406, width: .053, height: .079 },
  ];
  assert.equal(namedRegion("and children sit at a table across the room", scene, "pair")?.id, "child-table");
  assert.equal(namedRegion("one hand holds a cap near his waist", scene, "pair")?.id, "hand", "a label word no other region uses is enough");
  assert.equal(namedRegion("these small turns gather the family", scene, "region-overview"), null, "the verb turns is not the subject woman turning");
  assert.equal(namedRegion("the man is home", scene, "region-overview"), null, "a word shared by several regions names none");
  assert.equal(namedRegion("children at the table", scene, "child-table"), null, "the current region is never a new target");
  // Found with The Fairy Feller's Master-Stroke (3 December 2026): one word names a region only as written in its label.
  const fairies = [
    { id: "region-overview", label: "Full composition", confidence: 1, quality_score: 1, x: 0, y: 0, width: 1, height: 1 },
    { id: "horn", label: "Upper-left horn and gathered figures", keywords: ["brass-colored horn", "small figures", "upper left"], kind: "object", confidence: .7, quality_score: .8 },
    { id: "seeds", label: "Oversized seed heads at upper left", keywords: ["round seed heads", "stalks", "blue background"], kind: "environment", confidence: .7, quality_score: .8 },
    { id: "nut", label: "Nut beside the axe", keywords: ["round nut", "axe target"], kind: "object", confidence: .7, quality_score: .8 },
    { id: "nuts", label: "Scattered nuts at the woodcutter's feet", keywords: ["nuts", "ground"], kind: "object", confidence: .7, quality_score: .8 },
  ];
  assert.equal(namedRegion("Its head steward asked him for a fairy painting.", fairies, "horn"), null, "head steward is not the seed heads");
  assert.equal(namedRegion("the seed heads hang over them", fairies, "horn")?.id, "seeds", "two subject words still name it");
  assert.equal(namedRegion("he will split the nut", fairies, "horn")?.id, "nut", "the singular names the single nut");
  assert.equal(boxShareInside(scene[3], scene[2]), 0);
  assert.equal(boxShareInside({ anchor_x: .5, anchor_y: .4 }, scene[2]), 1);
  assert.equal(boxShareInside(scene[3], { anchor_x: .5 }), 0, "an origin without a box cannot vouch for visibility");
});

test("refreshed regions keep the ids the story already uses", () => {
  // Found with The Garden of Earthly Delights (10 December 2026): a refresh renumbered the regions by
  // confidence, so the story's region ids named other regions or none and the narrative camera fell back.
  const previous = [{ id: "region-overview", label: "Full composition" }, { id: "region-1", label: "Harp" }, { id: "region-2", label: "Sheet music" }, { id: "region-3", label: "Owl" }];
  const fresh = {
    regions: [{ id: "region-1", label: "Sheet music" }, { id: "region-2", label: "Tree-Man" }, { id: "region-3", label: "Harp" }, { id: "region-overview", label: "Full composition" }],
    focal_points: [{ label: "Sheet music", region_id: "region-1" }, { label: "Tree-Man", region_id: "region-2" }],
    first_frame: { version: 1, regions: { "region-1": { score: 9 }, "region-2": { score: 5 }, "region-3": { score: 7 } } },
  };
  const kept = keepRegionIds(previous, fresh);
  assert.deepEqual(kept.regions.map(r => `${r.id}=${r.label}`), ["region-2=Sheet music", "region-4=Tree-Man", "region-1=Harp", "region-overview=Full composition"],
    "known labels keep their ids; a new region takes an id no earlier region used");
  assert.deepEqual(kept.focal_points.map(p => p.region_id), ["region-2", "region-4"]);
  assert.deepEqual(kept.first_frame.regions, { "region-2": { score: 9 }, "region-4": { score: 5 }, "region-1": { score: 7 } });
  assert.deepEqual(keepRegionIds([], fresh), fresh, "without earlier regions nothing changes");
  const twins = keepRegionIds([{ id: "region-1", label: "Hand" }, { id: "region-2", label: "Hand" }], { regions: [{ id: "region-1", label: "Hand" }, { id: "region-2", label: "Hand" }] });
  assert.deepEqual(twins.regions.map(r => r.id), ["region-1", "region-2"], "an ambiguous label keeps the engine's ids");
});

test("label warnings mirror the engine's path terms and the words that survive the stop list", async () => {
  const { regionLabelWarnings, PATH_ENDPOINT_TERMS } = await import("../region-matching.ts");
  assert.deepEqual([...PATH_ENDPOINT_TERMS], ["point of contact", "wand", "staff", "brush", "pointer", "rod", "spear"]);
  const warnings = regionLabelWarnings({ focal_regions: [
    { label: "What was lost" }, { label: "Saint with a staff" }, { label: "Saint with a staff", action_point_x: .1, action_point_y: .2 },
    { label: "The prodigal son kneels" }, { label: "Embroidered collar", reason: "gold thread" }, { label: "Hand", reason: "holds the brush" } ] });
  assert.ok(warnings.some(w => w.startsWith('"What was lost": "was"')));
  assert.equal(warnings.filter(w => w.includes('"staff"')).length, 1, "an action point disables the path search");
  assert.ok(warnings.some(w => w.includes('"Hand": "brush"')), "the reason counts too");
  assert.ok(warnings.some(w => w.includes('2 regions share the label "saint with a staff"')));
  // The engine matches substrings, so "prodigal" moves the anchor as "rod" would: the warning says so.
  assert.ok(warnings.some(w => w.includes('"The prodigal son kneels": "rod"')));
  assert.ok(!warnings.some(w => w.includes("Embroidered")));
});
