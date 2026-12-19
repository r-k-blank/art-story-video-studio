import assert from "node:assert/strict";
import { test } from "node:test";
import { alignNarrativeCamera, challengeSearchFraming, CHALLENGE_MIN_SEARCH_SECONDS, DETAIL_COVERS_SUBJECT, passageCuts } from "../narrative-camera.js";
import { fullViewShare } from "../camera-director.js";
import { boxShareInside } from "../region-matching.js";

const regions = [
  { id: "region-overview", label: "Full composition", anchor_x: .5, anchor_y: .5, safe_zoom_vertical: 1, recommended_zoom_vertical: 1 },
  { id: "doorway", label: "Man in the doorway", anchor_x: .2, anchor_y: .45, safe_zoom_vertical: 2.6, recommended_zoom_vertical: 1.8 },
  { id: "children", label: "Children at the table", anchor_x: .78, anchor_y: .6, safe_zoom_vertical: 1.6, recommended_zoom_vertical: 1.5 },
];
/** Words spoken every 0.4 s, so a 20-word passage lasts 8 s. */
function timeline(passages: { role: string; region_id: string; text: string }[]) {
  const words: any[] = []; let time = .2;
  for (const passage of passages) for (const word of passage.text.split(" ")) { words.push({ word, start: time, end: time + .3 }); time += .4; }
  return { beats: passages.map(({ role, region_id, text }) => ({ role, region_id, excerpt: text, claim_ids: ["claim-1"] })), words, duration: time + .6 };
}
const story = timeline([
  { role: "hook", region_id: "doorway", text: "Nobody in this room expected the man in the doorway." },
  { role: "reward", region_id: "children", text: "Look at the children first. The boy has already turned, and the girl beside him is about to follow his gaze toward the door." },
  { role: "payoff", region_id: "doorway", text: "He has come home from exile, and the room has not yet decided how to receive him. Look at the doorway again." },
]);

test("short passages keep one shot; long ones are split at sentence ends with at least the pacing minimum", () => {
  // The reward passage is words 10–33; word 34 opens the payoff.
  const passage = story.words.slice(10, 34), start = passage[0].start, end = story.words[34].start;
  const cuts = passageCuts(passage, start, end, { target: 2.9, min: 1.8, max: 4.4 });
  assert.ok(cuts.length >= 1 && cuts.length <= 2);
  assert.ok(cuts.some(time => time === passage.find((_, index) => passage[index - 1]?.word === "first.")?.start), "the sentence end is preferred");
  for (const [index, time] of cuts.entries()) assert.ok(time - (cuts[index - 1] ?? start) >= 1.8 && end - time >= 1.8);
  assert.deepEqual(passageCuts(passage.slice(0, 5), start, passage[5].start, { target: 2.9, min: 1.8, max: 4.4 }), []);
});

test("every passage keeps its region on screen while a long passage gets extra, gentler shots", () => {
  const shots = alignNarrativeCamera(story.beats, story.words, regions, story.duration, "vertical", "detailed");
  assert.equal(shots[0].start_seconds, 0); assert.equal(shots.at(-1).end_seconds, story.duration);
  for (let index = 1; index < shots.length; index++) assert.equal(shots[index - 1].end_seconds, shots[index].start_seconds);
  // The hook opens framed on its subject, then the long reward passage stays on the children.
  assert.equal(shots[0].edit_instruction, "slow_push"); assert.equal(shots[0].region_id, "doorway");
  const reward = shots.filter(shot => shot.narrative_role === "reward");
  assert.ok(reward.length >= 2, "a long passage is not one ten-second drift");
  assert.ok(reward.every(shot => shot.region_id === "children" && shot.zoom <= 1.6 && shot.transition === "continuous"));
  assert.notEqual(reward[1].edit_instruction, reward[0].edit_instruction, "the second shot moves differently");
  assert.ok(shots.every(shot => shot.zoom >= 1 && Number.isFinite(shot.x) && Number.isFinite(shot.y)));
});

test("the ending answers on its evidence, then opens out to the whole painting", () => {
  const shots = alignNarrativeCamera(story.beats, story.words, regions, story.duration, "vertical", "detailed");
  const payoff = shots.filter(shot => shot.narrative_role === "payoff");
  assert.equal(payoff[0].region_id, "doorway");
  assert.equal(payoff.at(-1).region_id, "region-overview"); assert.equal(payoff.at(-1).edit_instruction, "slow_pullback"); assert.equal(payoff.at(-1).zoom, 1);
  assert.ok(payoff.at(-1).payoff_hold_seconds > 0);
  // A short ending simply holds its evidence.
  const brief = timeline([{ role: "hook", region_id: "doorway", text: "Nobody expected the man in the doorway." },
    { role: "payoff", region_id: "children", text: "The children see him first." }]);
  const ending = alignNarrativeCamera(brief.beats, brief.words, regions, brief.duration, "vertical", "detailed").at(-1);
  assert.equal(ending.edit_instruction, "hold"); assert.equal(ending.region_id, "children");
});

test("inside a long passage, words that name another subject outside the frame take the camera there", () => {
  const scene = [
    { id: "region-overview", label: "Full composition", anchor_x: .5, anchor_y: .5, x: 0, y: 0, width: 1, height: 1, safe_zoom_vertical: 1, recommended_zoom_vertical: 1 },
    { id: "pair", label: "Entering man and woman turning toward him", keywords: ["man entering", "woman turning"], kind: "relation", anchor_x: .57, anchor_y: .367,
      x: .155, y: .238, width: .644, height: .54, safe_zoom_vertical: 1, recommended_zoom_vertical: 1 },
    { id: "child-table", label: "Child in pale blouse at table", keywords: ["child", "pale blouse", "table"], kind: "face", anchor_x: .884, anchor_y: .492,
      x: .82, y: .439, width: .127, height: .123, safe_zoom_vertical: 1.745, recommended_zoom_vertical: 1.745 },
  ];
  const passage = timeline([
    { role: "hook", region_id: "pair", text: "Nobody in this room expected him." },
    { role: "detail", region_id: "pair", text: "Beside the armchair a woman turns to face him, while a child looks up. The open door holds two more figures behind him, and children sit at a table across the room." },
    { role: "payoff", region_id: "pair", text: "Every gaze now lands on him." },
  ]);
  const shots = alignNarrativeCamera(passage.beats, passage.words, scene, passage.duration, "vertical", "detailed");
  const detail = shots.filter(shot => shot.narrative_role === "detail");
  assert.equal(detail[0].region_id, "pair", "the evidence region opens the passage");
  const travel = detail.find(shot => shot.subject_source === "spoken words");
  assert.ok(travel, "the children sentence travels to the children");
  assert.equal(travel.region_id, "child-table"); assert.equal(travel.from_region_id, "pair"); assert.equal(travel.edit_instruction, "continuous_reframe");
  assert.equal(travel.zoom, 1.745); assert.match(travel.narration_excerpt, /children/);
  assert.ok(shots.every((shot, index) => !index || shot.start_seconds === shots[index - 1].end_seconds));
  // A subject the passage's region already frames is not a journey.
  const inside = alignNarrativeCamera(passage.beats, passage.words, scene.map(region => region.id === "child-table" ? { ...region, x: .6, y: .4 } : region), passage.duration, "vertical", "detailed");
  assert.ok(inside.every(shot => shot.subject_source !== "spoken words"));
  // Nor is a wider subject that the current detail belongs to: "the man" stays close on the man.
  const man = { id: "man", label: "Man in dark coat", keywords: ["man", "dark coat"], kind: "object", anchor_x: .253, anchor_y: .472, x: .155, y: .238, width: .177, height: .54, safe_zoom_vertical: 1.6, recommended_zoom_vertical: 1.5 };
  const pairWithAttention = { ...scene[1], keywords: ["man entering", "woman turning", "mutual attention"] };
  const closer = timeline([
    { role: "hook", region_id: "man", text: "Nobody in this room expected the man in the doorway." },
    { role: "payoff", region_id: "man", text: "These small turns gather the family's attention on the man who has just entered. Every gaze lands on him, and the room holds its breath for a moment longer." },
  ]);
  const held = alignNarrativeCamera(closer.beats, closer.words, [scene[0], pairWithAttention, man], closer.duration, "vertical", "detailed");
  assert.ok(held.every(shot => shot.subject_source !== "spoken words"), "attention on the man does not pull out to the pair");
  // The man is a principal part of the pair: his box covers 27% of it.
  assert.ok(boxShareInside(pairWithAttention, man) >= DETAIL_COVERS_SUBJECT);
});

test("a small detail opens out to the subject the words name when its close view does not show it", () => {
  // Found with Caravaggio's David with the Head of Goliath (5 December 2026): the turn's
  // evidence is the hand gripping the hair, and "offering his own head" stayed on the hand.
  const regions = [
    { id: "region-overview", label: "Full composition", anchor_x: .5, anchor_y: .5, x: 0, y: 0, width: 1, height: 1, safe_zoom_vertical: 1, recommended_zoom_vertical: 1 },
    { id: "hand", label: "Young man's extended right hand gripping hair", keywords: ["right hand", "grip", "hair"], kind: "object", confidence: .686, quality_score: .859,
      x: .744, y: .432, width: .126, height: .093, anchor_x: .801, anchor_y: .472, safe_zoom_vertical: 3.2, recommended_zoom_vertical: 2.35 },
    { id: "figure", label: "Young man, head to upper legs", keywords: ["young man", "bare chest", "white drape", "brown garment"], kind: "object", confidence: .7, quality_score: .85,
      x: .018, y: .169, width: .854, height: .831, anchor_x: .515, anchor_y: .489, safe_zoom_vertical: 1, recommended_zoom_vertical: 1 },
    { id: "holding", label: "Young man holds the severed head by its hair", keywords: ["gripping hair", "severed head", "hand", "contact"], kind: "action", confidence: .616, quality_score: .827,
      x: .744, y: .432, width: .256, height: .568, anchor_x: .805, anchor_y: .486, safe_zoom_vertical: 1.545, recommended_zoom_vertical: 1.322 },
    { id: "face", label: "Severed man's face", keywords: ["face", "open mouth", "moustache", "eyes"], kind: "face", confidence: .649, quality_score: .842,
      x: .721, y: .655, width: .244, height: .224, anchor_x: .839, anchor_y: .748, safe_zoom_vertical: 2.504, recommended_zoom_vertical: 2.234 },
  ];
  const story = timeline([
    { role: "hook", region_id: "face", text: "The severed head in this painting is the painter's own face." },
    { role: "turn", region_id: "hand", text: "The painting may have been sent to Cardinal Scipione Borghese, the pope's nephew, who could grant pardons. A man sentenced to beheading, offering his own head." },
    { role: "payoff", region_id: "face", text: "He died of a fever on the way. Look again at Goliath's face." },
  ]);
  const fullView = fullViewShare({ width: 5922, height: 7329 }, "vertical")!;
  const turn = alignNarrativeCamera(story.beats, story.words, regions, story.duration, "vertical", "detailed", fullView).filter(shot => shot.narrative_role === "turn");
  assert.equal(turn[0].region_id, "hand"); assert.equal(turn[0].transition, "hard_cut", "the turn still cuts to its evidence");
  const opening = turn.at(-1);
  assert.match(opening.narration_excerpt, /offering his own head/);
  assert.equal(opening.subject_source, "spoken words"); assert.equal(opening.from_region_id, "hand"); assert.equal(opening.edit_instruction, "continuous_reframe");
  assert.ok(opening.zoom < turn[0].zoom, "the camera opens out");
  // The head the words name is on screen at the end of the shot.
  const width = fullView.width / opening.zoom, height = fullView.height / opening.zoom;
  const view = { x: Math.max(0, Math.min(1 - width, opening.x - width / 2)), y: Math.max(0, Math.min(1 - height, opening.y - height / 2)), width, height };
  assert.ok(boxShareInside(regions[4], view) >= .5, "Goliath's face is in the frame");
});

test("the camera leaves for a named subject when the clause naming it begins, not when the piece does", () => {
  // Found with Washington Crossing the Delaware (11 December 2026): the camera crossed Washington's
  // boots on "a man of African descent" on its way to "a farmer with a bandaged head".
  const scene = [
    { id: "region-overview", label: "Full composition", keywords: ["painting", "composition"], kind: "composition", x: 0, y: 0, width: 1, height: 1, anchor_x: .5, anchor_y: .5, safe_zoom_vertical: 1, recommended_zoom_vertical: 1 },
    { id: "rowers", label: "Rowers in a Scottish bonnet and a dark hat", keywords: ["bonnet", "rowers", "oar"], kind: "figure",
      x: .1499, y: .519886, width: .11992, height: .139849, anchor_x: .205, anchor_y: .58, safe_zoom_vertical: 2.636, recommended_zoom_vertical: 2.1 },
    { id: "farmer", label: "Farmer with a bandaged head", keywords: ["bandaged", "farmer", "hat"], kind: "figure",
      x: .714857, y: .489992, width: .069953, height: .08994, anchor_x: .75, anchor_y: .54, safe_zoom_vertical: 3.2, recommended_zoom_vertical: 2.35 },
  ];
  const fullView = fullViewShare({ width: 6004, height: 3847 }, "vertical")!;
  // The voice's real word times, 14.42 s earlier: the passage's second piece opens on "a man".
  const spoken: [string, number, number][] = [["Look", .2, .5], ["at", .6, .9], ["the", 1, 1.3], ["boat.", 1.4, 1.7],
    ["The", 16.42, 16.52], ["rowers", 16.52, 16.8], ["stand", 16.8, 17.1], ["for", 17.1, 17.3], ["all", 17.3, 17.58], ["the", 17.58, 17.7],
    ["colonies:", 17.7, 18.06], ["one", 18.52, 18.72], ["in", 18.72, 18.84], ["a", 18.84, 18.96], ["Scottish", 18.96, 19.18], ["bonnet,", 19.18, 19.72],
    ["a", 19.96, 20.06], ["man", 20.06, 20.22], ["of", 20.22, 20.34], ["African", 20.34, 20.7], ["descent,", 20.7, 21.04], ["a", 21.38, 21.5],
    ["farmer", 21.5, 21.78], ["with", 21.78, 22], ["a", 22, 22.16], ["bandaged", 22.16, 22.52], ["head.", 22.52, 22.78],
    ["They", 23.16, 23.4], ["row", 23.5, 23.8], ["together.", 23.9, 24.5]];
  const leutze = {
    beats: [{ role: "hook", region_id: "rowers", excerpt: "Look at the boat." },
      { role: "detail", region_id: "rowers", excerpt: "The rowers stand for all the colonies: one in a Scottish bonnet, a man of African descent, a farmer with a bandaged head." },
      { role: "payoff", region_id: "rowers", excerpt: "They row together." }].map(beat => ({ ...beat, claim_ids: ["claim-1"] })),
    words: spoken.map(([word, start, end]) => ({ word, start: start > 2 ? Math.round((start - 14.42) * 100) / 100 : start, end: end > 2 ? Math.round((end - 14.42) * 100) / 100 : end })),
    duration: 10.6,
  };
  const shots = alignNarrativeCamera(leutze.beats, leutze.words, scene, leutze.duration, "vertical", "detailed", fullView);
  const travel = shots.findIndex(shot => shot.subject_source === "spoken words");
  assert.ok(travel > 0, "the farmer is reached");
  assert.equal(shots[travel].region_id, "farmer"); assert.equal(shots[travel].from_region_id, "rowers");
  assert.equal(shots[travel].narration_excerpt, "a farmer with a bandaged head.");
  const farmer = leutze.words.findIndex((word, index) => word.word === "farmer" && leutze.words[index - 1].word === "a");
  assert.equal(shots[travel].start_seconds, leutze.words[farmer - 1].start, "the journey starts on 'a farmer'");
  assert.equal(shots[travel - 1].region_id, "rowers"); assert.match(shots[travel - 1].narration_excerpt, /African descent,$/);
  assert.ok(shots[travel - 1].end_seconds - shots[travel - 1].start_seconds >= 1.2 && shots[travel].transition === "continuous");
  assert.ok(shots.every((shot, index) => !index || shot.start_seconds === shots[index - 1].end_seconds));
  // When the naming clause opens the piece, the journey starts with it, as before.
  const direct = timeline([
    { role: "hook", region_id: "rowers", text: "Look at the boat." },
    { role: "detail", region_id: "rowers", text: "The rowers stand for all the colonies in this crossing. A farmer with a bandaged head rows at the back." },
    { role: "payoff", region_id: "rowers", text: "They row together." },
  ]);
  const plain = alignNarrativeCamera(direct.beats, direct.words, scene, direct.duration, "vertical", "detailed", fullView);
  const journey = plain.find(shot => shot.subject_source === "spoken words");
  assert.equal(journey?.region_id, "farmer"); assert.match(journey.narration_excerpt, /^A farmer/);
});

test("the turn cuts to its evidence when it changes the subject, and flows when it stays", () => {
  const turned = timeline([
    { role: "hook", region_id: "doorway", text: "Nobody in this room expected the man in the doorway." },
    { role: "reward", region_id: "doorway", text: "He still wears his travelling coat." },
    { role: "turn", region_id: "children", text: "But the children have already understood who he is." },
    { role: "payoff", region_id: "doorway", text: "He has come home, and the room must decide how to receive him." },
  ]);
  const shots = alignNarrativeCamera(turned.beats, turned.words, regions, turned.duration, "vertical", "calm");
  const turn = shots.find(shot => shot.narrative_role === "turn");
  assert.equal(turn.transition, "hard_cut"); assert.equal(turn.edit_instruction, "slow_push"); assert.equal(turn.region_id, "children");
  assert.ok(shots.filter(shot => shot.narrative_role !== "turn").every(shot => shot.transition === "continuous"));
  const same = timeline([
    { role: "hook", region_id: "doorway", text: "Nobody in this room expected the man in the doorway." },
    { role: "turn", region_id: "doorway", text: "He has been away for years." },
    { role: "payoff", region_id: "children", text: "The children see him first." },
  ]);
  assert.ok(alignNarrativeCamera(same.beats, same.words, regions, same.duration, "vertical", "calm").every(shot => shot.transition === "continuous"));
});

test("the chosen pacing changes how often the camera moves", () => {
  const count = (pacing: string) => alignNarrativeCamera(story.beats, story.words, regions, story.duration, "vertical", pacing).length;
  assert.ok(count("detailed") > count("calm"));
  assert.equal(count("unknown"), count("detailed"), "an unknown pacing uses the default");
});

test("a Spot it challenge holds a search frame with the target off centre, then the next passage gives the answer", () => {
  // The Census at Bethlehem: Mary on the donkey, lower right of centre, in an 11952 x 8282 painting.
  const share = fullViewShare({ width: 11952, height: 8282 }, "vertical")!;
  const mary = { id: "mary", label: "Mary on the donkey", x: .56, y: .71, width: .13, height: .21, anchor_x: .632, anchor_y: .76,
    safe_zoom_vertical: 2.34, recommended_zoom_vertical: 2.34 };
  // A quarter of the frame towards the centre, held back so the target stays 10% of the frame inside.
  assert.deepEqual(challengeSearchFraming(mary, share), { x: .5341, y: .5, zoom: 1 });
  // At the painting's edge the frame stops at the edge, half its width from it.
  assert.deepEqual(challengeSearchFraming({ ...mary, x: .02, width: .06 }, share), { x: .1949, y: .5, zoom: 1 });
  // A target wider than the frame is centred on itself; without the format's view, the anchor is used.
  assert.deepEqual(challengeSearchFraming({ ...mary, x: .1, width: .5 }, share), { x: .35, y: .5, zoom: 1 });
  assert.deepEqual(challengeSearchFraming(mary, null), { x: .632, y: .76, zoom: 1 });
  assert.equal(CHALLENGE_MIN_SEARCH_SECONDS, 2);

  const scene = [regions[0], mary];
  const told = timeline([
    { role: "hook", region_id: "mary", text: "Mary and Joseph are somewhere in this crowd. Find them." },
    { role: "reward", region_id: "mary", text: "Look at the bottom right. She rides the donkey, wrapped in blue, and nobody turns." },
    { role: "payoff", region_id: "mary", text: "She is the reason for the whole story, and the crowd walks past her." },
  ]);
  const shots = alignNarrativeCamera(told.beats, told.words, scene, told.duration, "vertical", "detailed", share, { challenge: true });
  const [search, answer] = shots;
  assert.equal(search.challenge, "search"); assert.equal(search.narrative_role, "hook");
  assert.deepEqual([search.start_seconds, search.zoom, search.x, search.edit_instruction], [0, 1, .5341, "ambient_drift"]);
  assert.equal(search.end_seconds, told.words[10].start, "the search lasts the whole hook");
  assert.equal(answer.narrative_role, "reward"); assert.equal(answer.region_id, "mary");
  assert.ok(answer.zoom > 2 && answer.x === .632, "the answer moves in on the target");
  assert.equal(shots.filter(shot => shot.challenge).length, 1);
  // Without the challenge, or with a hook too short to search, the hook opens on its subject as before.
  const plain = alignNarrativeCamera(told.beats, told.words, scene, told.duration, "vertical", "detailed", share);
  assert.ok(plain[0].zoom > 2 && !plain[0].challenge);
  const quick = timeline([{ role: "hook", region_id: "mary", text: "Find Mary." }, ...told.beats.slice(1).map(beat => ({ role: beat.role, region_id: beat.region_id, text: beat.excerpt }))]);
  assert.ok(!alignNarrativeCamera(quick.beats, quick.words, scene, quick.duration, "vertical", "detailed", share, { challenge: true })[0].challenge);
});
