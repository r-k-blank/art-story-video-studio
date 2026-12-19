import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { classifyCsv, durationBand, exportDate, matchLedger, parseCsv, readExport, readFeedMetrics, report, saveSnapshot, setFeedMetrics, titleKey, videoRow } from "../tools/studio/lib/analytics.mjs";

const fixture = path.join(import.meta.dirname, "fixtures", "youtube-export");

test("CSV parsing handles quotes, doubled quotes, commas inside fields, CRLF and the BOM", () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\n\n'), [["a", "b"], ["x, y", 'say "hi"']]);
  assert.equal(exportDate("Dec 7, 2026"), "2026-12-07");
  assert.equal(exportDate("Sept 30, 2026"), "2026-09-30");
  assert.equal(exportDate("7 дек. 2026 г."), null, "an unknown format is not guessed");
});

test("files are recognised by their headers, whatever the Studio language names them", () => {
  assert.equal(classifyCsv(["Date", "Views"]), "totals");
  assert.equal(classifyCsv(["Date", "Content", "Video title", "Video publish time", "Duration", "Views"]), "chart");
  assert.equal(classifyCsv(["Something", "Else"]), null);
  const snapshot = readExport(fixture);
  assert.deepEqual(snapshot.window, { from: "2026-12-01", through: "2026-12-15" });
  assert.equal(snapshot.videos.length, 3, "the Total row is not a video");
  assert.deepEqual(Object.keys(snapshot.source.sha256).sort(), ["chart", "table", "totals"]);
});

test("derived values are computed and marked; an empty subscriber cell stays null", () => {
  const [first, second] = readExport(fixture).videos;
  assert.equal(first.youtube_video_id, "AAAAAAAAAA1");
  assert.deepEqual(first.derived, { avg_view_s: 20, viewed_pct: 50, subs_per_1k: 4 });
  assert.equal(second.youtube_video_id, "-BBBBBBBBB2", "the padded id is trimmed");
  assert.equal(second.subscribers, null);
  assert.equal(second.derived.subs_per_1k, null);
  assert.equal(videoRow({ Content: "Total", Views: "5" }), null);
});

test("snapshots are dated by the export window and never overwritten by a different export", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "analytics-"));
  const snapshot = readExport(fixture);
  const first = saveSnapshot(home, snapshot);
  assert.equal(path.basename(first.file), "2026-12-15.json");
  assert.equal(saveSnapshot(home, snapshot).saved, false, "the same export is not saved twice");
  const other = saveSnapshot(home, { ...snapshot, source: { ...snapshot.source, sha256: { table: "different" } } });
  assert.equal(path.basename(other.file), "2026-12-15-2.json");
});

const entry = (slug: string, extra: any) => ({ slug, date: "2026-12-01", kind: "short", title: slug, paintings: [], format: null, series: null, youtube_video_id: null, ...extra });

test("videos match the ledger by id, then by exact title without hashtags; duplicates match nothing", () => {
  assert.equal(titleKey("Look at the mirror #art #painting"), "look at the mirror");
  const videos = readExport(fixture).videos;
  const matched = matchLedger(videos, [entry("a", { youtube_video_id: "AAAAAAAAAA1", format: "spot_it" }), entry("b", { title: "Look at the Mirror" }),
    entry("c1", { title: 'He said "no"' }), entry("c2", { title: "He said no" })]);
  assert.deepEqual(matched.map(item => [item.entry?.slug ?? null, item.matched_by]), [["a", "id"], ["b", "title"], [null, null]]);
});

test("the report compares only videos old enough and marks small groups as not comparable", () => {
  const snapshot = readExport(fixture);
  const result = report(snapshot, [entry("a", { youtube_video_id: "AAAAAAAAAA1", format: "spot_it" })], { by: "format" });
  assert.equal(result.compared, 2, "the 14 Dec video is one day old at the end of the window");
  assert.equal(result.excluded.too_recent, 1);
  assert.deepEqual(result.rows.map(row => [row.group, row.n, row.median_viewed_pct, row.insufficient]),
    [["spot_it", 1, 50, true], ["(not in ledger)", 1, 30, true]]);
  assert.match(result.note, /No group is declared a winner/);
  assert.throws(() => report(snapshot, [], { by: "colour" }), /Group by one of/);
});

test("duration bands and hand-read feed metrics are reported beside the derived values", () => {
  assert.deepEqual([12, 30, 31, 40, 45, 51, null].map(durationBand), ["<=30 s", "<=30 s", "31-40 s", "31-40 s", "41-50 s", "51+ s", "(unknown)"]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
  try {
    assert.deepEqual(readFeedMetrics(home), {});
    assert.throws(() => setFeedMetrics(home, "short", ["viewed_vs_swiped=70"]), /11-character/);
    assert.throws(() => setFeedMetrics(home, "AAAAAAAAAA1", ["viewed_vs_swiped=140"]), /0 to 100/);
    assert.throws(() => setFeedMetrics(home, "AAAAAAAAAA1", ["likes=3"]), /Unknown feed metric/);
    assert.deepEqual(setFeedMetrics(home, "AAAAAAAAAA1", ["viewed_vs_swiped=71%"], "2026-12-20"), { viewed_vs_swiped: 71, read_on: "2026-12-20" });
    assert.deepEqual(setFeedMetrics(home, "AAAAAAAAAA1", ["engaged_views=900"], "2026-12-21"), { viewed_vs_swiped: 71, engaged_views: 900, read_on: "2026-12-21" });
    const snapshot = readExport(fixture);
    const result = report(snapshot, [], { by: "duration", feed: readFeedMetrics(home) });
    for (const row of result.rows) {
      assert.ok(row.median_watched_s === null || row.median_watched_s > 0);
      assert.ok(row.feed_n <= row.n);
    }
    const all = report(snapshot, [], { by: "month", minAgeDays: 0, feed: readFeedMetrics(home) });
    const video = all.rows.flatMap(row => row.videos).find(item => item.id === "AAAAAAAAAA1");
    if (video) assert.equal(video.viewed_vs_swiped, 71);
    assert.match(result.note, /read by hand/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
