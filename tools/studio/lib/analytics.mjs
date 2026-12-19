// YouTube Studio "Content" export → dated snapshots → per-format report.
// The export folder holds three CSV files whose names follow the Studio language
// (Russian here: "Данные из таблицы.csv", "Диаграмма.csv", "Итоговые данные.csv");
// they are recognised by their headers, never by name.
// Derived values (average view duration, percentage viewed, subscribers per 1,000
// views) are computed from the exported totals and marked as derived.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MIN_AGE_DAYS = 7;
export const MIN_GROUP_SIZE = 4;
export const SHORT_MAX_SECONDS = 180;

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes, BOM. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const source = String(text).replace(/^﻿/, "");
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter(cells => cells.some(cell => cell.trim()));
}

const TABLE = ["Content", "Video title", "Video publish time", "Duration", "Views", "Watch time (hours)"];
const CHART = ["Date", "Content", "Views"];
const TOTALS = ["Date", "Views"];

export function classifyCsv(header) {
  const has = names => names.every(name => header.includes(name));
  if (has(TABLE)) return "table";
  if (has(CHART)) return "chart";
  if (has(TOTALS) && header.length === 2) return "totals";
  return null;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** "Dec 7, 2026" → "2026-12-07"; an ISO date passes through. */
export function exportDate(text) {
  const value = String(text || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const match = value.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})$/);
  if (!match || !MONTHS[match[1].toLowerCase()]) return null;
  return `${match[3]}-${String(MONTHS[match[1].toLowerCase()]).padStart(2, "0")}-${match[2].padStart(2, "0")}`;
}

const number = value => { const text = String(value ?? "").trim(); if (!text) return null; const parsed = Number(text); return Number.isFinite(parsed) ? parsed : null; };
const round = (value, digits = 1) => value === null || !Number.isFinite(value) ? null : Math.round(value * 10 ** digits) / 10 ** digits;

/** One video row with its derived values; the "Total" row is not a video. */
export function videoRow(record) {
  const id = String(record["Content"] || "").trim(); // the export pads ids that start with "-"
  if (!id || id === "Total") return null;
  const views = number(record["Views"]), duration = number(record["Duration"]), hours = number(record["Watch time (hours)"]);
  const avd = views && hours !== null ? hours * 3600 / views : null;
  const subscribers = number(record["Subscribers"]);
  return { youtube_video_id: id, title: String(record["Video title"] || "").trim(), published: exportDate(record["Video publish time"]),
    duration_s: duration, views, watch_hours: hours, subscribers, impressions: number(record["Thumbnail impressions"]),
    ctr_pct: number(record["Thumbnail click-through rate (%)"]),
    derived: { avg_view_s: round(avd), viewed_pct: avd !== null && duration ? round(avd / duration * 100) : null,
      subs_per_1k: views && subscribers !== null ? round(subscribers / views * 1000, 2) : null } };
}

/** Reads an export folder (or the three files) into one snapshot object. */
export function readExport(folder) {
  const files = fs.statSync(folder).isDirectory() ? fs.readdirSync(folder).filter(name => name.toLowerCase().endsWith(".csv")).map(name => path.join(folder, name)) : [folder];
  const found = {}, hashes = {};
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const rows = parseCsv(text);
    const kind = rows.length ? classifyCsv(rows[0]) : null;
    if (!kind) continue;
    if (found[kind]) throw new Error(`Two ${kind} files in ${folder}: ${path.basename(found[kind].file)} and ${path.basename(file)}.`);
    found[kind] = { file, header: rows[0], rows: rows.slice(1) };
    hashes[kind] = crypto.createHash("sha256").update(text).digest("hex");
  }
  if (!found.table) throw new Error(`No YouTube Studio content table in ${folder} (expected columns: ${TABLE.join(", ")}).`);
  const records = found.table.rows.map(cells => Object.fromEntries(found.table.header.map((name, index) => [name, cells[index] ?? ""])));
  const videos = records.map(videoRow).filter(Boolean);
  const dates = [...(found.totals?.rows || []), ...(found.chart?.rows || [])].map(cells => cells[0]).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
  const through = dates.at(-1) ?? null;
  return { schema_version: 1, window: { from: dates[0] ?? null, through }, imported_at: new Date().toISOString(),
    source: { folder: path.basename(folder), sha256: hashes }, videos,
    daily_channel_views: (found.totals?.rows || []).map(([date, views]) => ({ date, views: number(views) })) };
}

/** Saves a snapshot under <home>/analytics/<through>.json; an identical export is not saved twice, a different one never overwrites. */
export function saveSnapshot(home, snapshot) {
  if (!snapshot.window.through) throw new Error("The export has no dated rows (daily chart or totals), so its age cannot be known.");
  const folder = path.join(home, "analytics");
  fs.mkdirSync(folder, { recursive: true });
  for (let n = 1; n < 100; n++) {
    const file = path.join(folder, `${snapshot.window.through}${n === 1 ? "" : `-${n}`}.json`);
    if (!fs.existsSync(file)) { fs.writeFileSync(file, JSON.stringify(snapshot, null, 1), "utf8"); return { file, saved: true }; }
    const existing = JSON.parse(fs.readFileSync(file, "utf8"));
    if (JSON.stringify(existing.source?.sha256) === JSON.stringify(snapshot.source.sha256)) return { file, saved: false };
  }
  throw new Error("Too many snapshots for one date.");
}

export function latestSnapshot(home) {
  const folder = path.join(home, "analytics");
  const files = fs.existsSync(folder) ? fs.readdirSync(folder).filter(name => /^\d{4}-\d{2}-\d{2}(-\d+)?\.json$/.test(name)).sort() : [];
  if (!files.length) throw new Error(`No analytics snapshot in ${folder}. Run: analytics import <export folder>`);
  return path.join(folder, files.at(-1));
}

export const titleKey = text => String(text || "").replace(/#[\p{L}\p{N}_]+/gu, " ").normalize("NFKD").replace(/\p{M}/gu, "")
  .toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9']+/g, " ").trim();

/** Ledger entry for each video: by id first, then by the exact normalised title. Unmatched videos are listed, never guessed. */
export function matchLedger(videos, entries) {
  const byId = new Map(entries.filter(e => e.youtube_video_id).map(e => [e.youtube_video_id, e]));
  const byTitle = new Map();
  for (const entry of entries) {
    const key = titleKey(entry.title);
    byTitle.set(key, byTitle.has(key) ? null : entry); // two entries with one title match nothing
  }
  return videos.map(video => {
    const entry = byId.get(video.youtube_video_id) ?? byTitle.get(titleKey(video.title)) ?? null;
    return { video, entry, matched_by: !entry ? null : byId.has(video.youtube_video_id) ? "id" : "title" };
  });
}

const median = values => {
  const sorted = values.filter(value => value !== null && Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const daysBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / 86400000;

/** Duration bands. Percentages viewed rise mechanically as clips get shorter (viewers
 * watch about the same number of seconds), so compare bands by seconds watched too. */
export const DURATION_BANDS = [[30, "<=30 s"], [40, "31-40 s"], [50, "41-50 s"], [Infinity, "51+ s"]];
export const durationBand = seconds => !Number.isFinite(seconds) ? "(unknown)" : DURATION_BANDS.find(([limit]) => seconds <= limit)[1];

export const GROUPINGS = {
  format: ({ entry }) => entry ? entry.format ?? "(no format)" : "(not in ledger)",
  series: ({ entry }) => entry ? entry.series ?? "(no series)" : "(not in ledger)",
  month: ({ video }) => video.published?.slice(0, 7) ?? "(unknown)",
  duration: ({ video }) => durationBand(video.duration_s),
};

// Feed metrics the Content export lacks ("viewed vs swiped away", engaged views) are
// read by the user in YouTube Studio and recorded here by hand, one value per video,
// with the date they were read. Snapshots are never rewritten for them.
export const FEED_FIELDS = { viewed_vs_swiped: [0, 100], engaged_views: [0, 1e9] };
export const feedFile = home => path.join(home, "analytics", "feed-metrics.json");
export function readFeedMetrics(home) {
  const file = feedFile(home);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}
/** Records `field=value` pairs for one video; refuses unknown fields and out-of-range values. */
export function setFeedMetrics(home, id, pairs, readOn = new Date().toISOString().slice(0, 10)) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || ""))) throw new Error("Give the 11-character YouTube video id.");
  const values = {};
  for (const pair of pairs) {
    const [field, raw] = String(pair).split("=");
    const range = FEED_FIELDS[field], value = Number(String(raw ?? "").replace(/%$/, ""));
    if (!range) throw new Error(`Unknown feed metric "${field}". Use: ${Object.keys(FEED_FIELDS).join(", ")}.`);
    if (!Number.isFinite(value) || value < range[0] || value > range[1]) throw new Error(`${field} must be a number from ${range[0]} to ${range[1]}.`);
    values[field] = value;
  }
  if (!Object.keys(values).length) throw new Error("analytics set <id> viewed_vs_swiped=<pct> [engaged_views=<n>]");
  const all = readFeedMetrics(home);
  all[id] = { ...(all[id] || {}), ...values, read_on: readOn };
  fs.mkdirSync(path.dirname(feedFile(home)), { recursive: true });
  fs.writeFileSync(feedFile(home), JSON.stringify(all, null, 1), "utf8");
  return all[id];
}

/**
 * Median views and percentage viewed, and subscribers per 1,000 views, per group.
 * Only videos at least `minAgeDays` old at the end of the export window are compared,
 * and a group under MIN_GROUP_SIZE is marked as insufficient. No winner is declared.
 */
export function report(snapshot, entries, { by = "format", kind = "short", minAgeDays = MIN_AGE_DAYS, feed = {} } = {}) {
  const group = GROUPINGS[by];
  if (!group) throw new Error(`Group by one of: ${Object.keys(GROUPINGS).join(", ")}.`);
  const through = snapshot.window.through;
  const matched = matchLedger(snapshot.videos, entries);
  const eligible = [], excluded = { too_recent: 0, other_kind: 0 };
  for (const item of matched) {
    const isShort = item.video.duration_s !== null && item.video.duration_s <= SHORT_MAX_SECONDS;
    if (kind !== "all" && (kind === "short") !== isShort) { excluded.other_kind++; continue; }
    if (!item.video.published || daysBetween(item.video.published, through) < minAgeDays) { excluded.too_recent++; continue; }
    eligible.push(item);
  }
  const groups = new Map();
  for (const item of eligible) {
    const key = group(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const rows = [...groups].map(([key, items]) => {
    const views = items.reduce((sum, item) => sum + (item.video.views || 0), 0);
    const subscribers = items.reduce((sum, item) => sum + (item.video.subscribers || 0), 0);
    return { group: key, n: items.length, insufficient: items.length < MIN_GROUP_SIZE,
      median_views: median(items.map(item => item.video.views)),
      median_viewed_pct: round(median(items.map(item => item.video.derived.viewed_pct))),
      subs_per_1k: views ? round(subscribers / views * 1000, 2) : null,
      median_duration_s: median(items.map(item => item.video.duration_s)),
      median_watched_s: round(median(items.map(item => item.video.derived.avg_view_s)), 1),
      median_viewed_vs_swiped: round(median(items.map(item => feed[item.video.youtube_video_id]?.viewed_vs_swiped ?? null))),
      feed_n: items.filter(item => Number.isFinite(feed[item.video.youtube_video_id]?.viewed_vs_swiped)).length,
      videos: items.map(item => ({ id: item.video.youtube_video_id, title: item.video.title, views: item.video.views, viewed_pct: item.video.derived.viewed_pct,
        watched_s: item.video.derived.avg_view_s, viewed_vs_swiped: feed[item.video.youtube_video_id]?.viewed_vs_swiped ?? null })) };
  }).sort((a, b) => (b.median_viewed_pct ?? -1) - (a.median_viewed_pct ?? -1));
  return { by, kind, through, min_age_days: minAgeDays, compared: eligible.length, excluded, rows,
    note: "Percentages viewed and seconds watched are derived from exported watch time, not YouTube's reported value; viewed-vs-swiped values are read by hand in YouTube Studio. Groups under 4 videos are not comparable. No group is declared a winner." };
}
