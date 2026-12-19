/** Publishing pack: per-platform copy, a pre-publication checklist and a ZIP
 * of the validated export. Everything is derived locally from the saved
 * publishing copy and the current render; nothing is uploaded anywhere.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { fingerprint } from "./studio-core.js";
import { headlineIssues } from "./shorts-preset.js";
import { resolveFormat } from "./channel-formats.js";

export const PUBLISH_PACK_VERSION = 1;
export const COVER_TEXT_LIMITS = { minWords: 1, maxWords: 5, maxCharacters: 32 } as const;
/** Hard platform limits as published, plus conservative house limits. The
 * Instagram hashtag cap follows the five-per-post limit rolled out from
 * December 2025; Studio's copy already uses 3–5 tags.
 */
export const PLATFORM_LIMITS = {
  youtube_shorts: { title: 100, description: 5000 },
  instagram_reels: { caption: 2200, hashtags: 5, first_line: 125 },
  tiktok: { caption: 2200, hashtags: 5 },
} as const;
export const PLATFORMS = [
  { id: "youtube_shorts", label: "YouTube Shorts", file: "youtube-shorts.txt" },
  { id: "instagram_reels", label: "Instagram Reels", file: "instagram-reels.txt" },
  { id: "tiktok", label: "TikTok", file: "tiktok.txt" },
] as const;
export type PlatformId = typeof PLATFORMS[number]["id"];

const fold = (value: unknown) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase("en-US");
const words = (value: unknown) => fold(value).match(/\p{L}[\p{L}\p{N}'’-]*/gu) || [];
const FILLER = new Set(["the", "and", "of", "a", "an", "in", "on", "at", "with", "from", "for", "de", "da", "di", "del", "della", "van", "von", "der", "den", "la", "le", "du",
  "untitled", "portrait", "painting", "study", "unknown", "artist", "elder", "younger", "attributed", "workshop", "school", "circle", "follower"]);

export function coverTextIssues(value: unknown): string[] {
  return headlineIssues(value, { limits: COVER_TEXT_LIMITS, label: "cover text" });
}

/** Default cover words: the headline, else the shortest saved title that fits. */
export function defaultCoverText(project: any, headline: { text: string } | null): string | null {
  const metadata = project?.package?.metadata || {};
  const candidates = [headline?.text, metadata.title, ...(Array.isArray(metadata.title_alternatives) ? metadata.title_alternatives : [])]
    .filter((text): text is string => typeof text === "string" && Boolean(text.trim())).map(text => text.trim());
  return candidates.filter(text => !coverTextIssues(text).length).sort((a, b) => a.length - b.length)[0] ?? null;
}

const tagLine = (tags: string[]) => tags.map(tag => `#${String(tag).replace(/^#+/, "")}`).join(" ");
const firstParagraph = (text: string) => text.split(/\n\s*\n/u)[0].trim();

/** One text per platform. An invalid text for one platform never blocks the others. */
export function platformCopy(metadata: any) {
  const title = String(metadata?.title || "").trim(), description = String(metadata?.description || "").trim();
  const tags = Array.isArray(metadata?.hashtags) ? metadata.hashtags.filter((tag: any) => typeof tag === "string" && tag.trim()) : [];
  const missing = !title || !description ? ["Save a title and description first."] : [];
  const youtubeDescription = [description, tagLine(tags)].filter(Boolean).join("\n\n");
  const instagram = [description, tagLine(tags)].filter(Boolean).join("\n\n");
  const tiktok = [title, firstParagraph(description), tagLine(tags)].filter(Boolean).join("\n\n");
  const length = (text: string) => Array.from(text).length;
  const result = [
    { platform: "youtube_shorts" as PlatformId, fields: { title, description: youtubeDescription },
      text: `TITLE\n${title}\n\nDESCRIPTION\n${youtubeDescription}\n`,
      issues: [...missing,
        ...(length(title) > PLATFORM_LIMITS.youtube_shorts.title ? [`The title exceeds ${PLATFORM_LIMITS.youtube_shorts.title} characters.`] : []),
        ...(length(youtubeDescription) > PLATFORM_LIMITS.youtube_shorts.description ? [`The description exceeds ${PLATFORM_LIMITS.youtube_shorts.description} characters.`] : [])] },
    { platform: "instagram_reels" as PlatformId, fields: { caption: instagram }, text: `CAPTION\n${instagram}\n`,
      issues: [...missing,
        ...(length(instagram) > PLATFORM_LIMITS.instagram_reels.caption ? [`The caption exceeds ${PLATFORM_LIMITS.instagram_reels.caption} characters.`] : []),
        ...(tags.length > PLATFORM_LIMITS.instagram_reels.hashtags ? [`Use at most ${PLATFORM_LIMITS.instagram_reels.hashtags} hashtags.`] : []),
        ...(length(description.split("\n")[0] || "") > PLATFORM_LIMITS.instagram_reels.first_line ? [`The first line is longer than ${PLATFORM_LIMITS.instagram_reels.first_line} characters; the feed shortens it before the hook lands.`] : [])] },
    { platform: "tiktok" as PlatformId, fields: { caption: tiktok }, text: `CAPTION\n${tiktok}\n`,
      issues: [...missing,
        ...(length(tiktok) > PLATFORM_LIMITS.tiktok.caption ? [`The caption exceeds ${PLATFORM_LIMITS.tiktok.caption} characters.`] : []),
        ...(tags.length > PLATFORM_LIMITS.tiktok.hashtags ? [`Use at most ${PLATFORM_LIMITS.tiktok.hashtags} hashtags.`] : [])] },
  ];
  return result.map(entry => ({ ...entry, label: PLATFORMS.find(item => item.id === entry.platform)!.label, ready: !entry.issues.length }));
}

/** A comment to pin under a "Spot it" challenge, derived from its hook without
 * an AI request: it invites viewers to say how fast they found the detail, so
 * the challenge continues in the comments instead of a spoken call to action
 * (which would break the loop ending). Null for every other project. */
export function pinnedComment(project: any): string | null {
  if (resolveFormat(project)?.id !== "spot_it") return null;
  const hookId = project?.package?.story?.hook_id, hooks = project?.story?.brief?.hooks;
  const hook = Array.isArray(hooks) ? hooks.find((item: any) => item?.id === hookId) : null;
  if (hook?.family !== "viewer_challenge" || typeof hook.text !== "string") return null;
  const sentence = hook.text.trim().split(/(?<=[.!?])\s+/u)[0].replace(/[.!?]+$/u, "").trim();
  const target = sentence.match(/^(?:can you |try to |now )?(?:find|spot)\s+(.+)$/iu)?.[1]?.trim();
  if (target && Array.from(target).length <= 80) return `How fast did you find ${target}? Reply with your time in seconds.`;
  const region = (project?.analysis?.result?.regions || []).find((item: any) => item?.id === hook.opening_region_id);
  const label = String(region?.label || "").trim().toLowerCase();
  return label && Array.from(label).length <= 60 ? `How fast did you spot the ${label}? Reply with your time in seconds.` : null;
}

/** Search coherence (one keyword spoken, written on screen, in the copy and tags). Advisory only. */
export function keywordCoherence(project: any, metadata: any, options: { headline?: string | null; burnCaptions?: boolean } = {}) {
  const artist = words(project?.artist).filter(word => word.length >= 3 && !FILLER.has(word));
  const artwork = words(project?.artwork_title).filter(word => word.length >= 4 && !FILLER.has(word));
  const keyword = artist.at(-1) || artwork[0] || null;
  if (!keyword) return { keyword: null, channels: null, consistent: null, note: "Add the artist or the artwork title to check search keywords." };
  const spokenText = Array.isArray(project?.captions?.words) && project.captions.words.length
    ? project.captions.words.map((word: any) => word?.word).join(" ") : project?.package?.script;
  const has = (text: unknown) => words(text).some(word => word === keyword || word.replace(/['’]s$/u, "") === keyword);
  const spoken = has(spokenText);
  const keywords = project?.presentation?.captions?.keywords || [];
  const channels = {
    spoken,
    on_screen: (spoken && options.burnCaptions !== false) || has(options.headline) || keywords.some((item: string) => has(item)),
    title: has(metadata?.title),
    description: has(metadata?.description),
    hashtags: (metadata?.hashtags || []).some((tag: string) => fold(tag).includes(keyword)),
  };
  const missing = Object.entries(channels).filter(([, present]) => !present).map(([name]) => name.replace("_", " "));
  return { keyword, channels, consistent: !missing.length,
    note: missing.length ? `"${keyword}" is missing from: ${missing.join(", ")}. Platforms match the spoken words, the screen text, the copy and the tags; one consistent name helps search.`
      : `"${keyword}" is spoken, shown and written in the copy and tags.` };
}

/** Identity of the current render: covers and packs are offered only for it. */
export function renderKey(project: any): string | null {
  const render = project?.render;
  if (!render?.validated) return null;
  return render.render_id ? String(render.render_id)
    : `legacy-${fingerprint({ plan: render.camera_quality?.plan_hash ?? null, duration: render.duration_seconds, resolution: render.resolution, headline: render.headline ?? null, captions: render.captions_burned ?? null })}`;
}

export type ChecklistItem = { id: string; status: "done" | "todo" | "warning" | "info"; text: string };
export function publishChecklist(project: any, input: { lintWarnings?: number; coversCurrent?: boolean; copyReady?: Record<string, boolean>; keyword?: any } = {}): ChecklistItem[] {
  const render = project?.render || {}, sound = render.sound_mix_report || {};
  const items: ChecklistItem[] = [];
  items.push(project?.image_rights_confirmed === true
    ? { id: "rights", status: "done", text: "You confirmed the right to use this image when you created the project." }
    : { id: "rights", status: "warning", text: "Confirm that you may publish this image before posting." });
  if (render.profile === "preview") items.push({ id: "final_quality", status: "warning", text: "This export is the 540p preview. Render Final 1080p before publishing." });
  items.push({ id: "voice_review", status: sound.review?.voice_auditioned ? "done" : "todo", text: "Listen to the whole voice-over once, with attention to names." });
  items.push({ id: "silent_review", status: sound.review?.silent_video_reviewed ? "done" : "todo", text: "Watch the export once without sound: the headline and captions must carry the story." });
  if (Number(input.lintWarnings) > 0) items.push({ id: "retention", status: "info", text: `Shorts readiness lists ${input.lintWarnings} timing or framing note${input.lintWarnings === 1 ? "" : "s"} to review. They never block publishing.` });
  if (Number(render.duration_seconds) > 60 && render.music_used) items.push({ id: "content_id", status: "warning",
    text: "The clip is longer than one minute and contains music. YouTube blocks a Short over one minute with an active Content ID claim; use claim-free music or a version under a minute." });
  if (project?.voice_manifest) items.push({ id: "ai_disclosure", status: "todo",
    text: "The narration is synthesized speech. Check each platform's AI-content disclosure setting before publishing." });
  items.push({ id: "captions_file", status: "info", text: "On YouTube, you can also upload the .srt file as English subtitles; the burned-in captions stay in the video." });
  items.push({ id: "cover", status: input.coversCurrent ? "done" : "todo", text: input.coversCurrent
    ? "Covers match this export. On YouTube, choose the cover frame on upload where your account offers it; on Instagram, upload the cover and check the 3:4 grid crop."
    : "Make covers for this export, or choose a cover frame in each app." });
  items.push({ id: "trial_reel", status: "info", text: "On Instagram, a Trial Reel is first shown to people who do not follow you; it suits testing a new hook." });
  for (const [platform, ready] of Object.entries(input.copyReady || {})) if (!ready) items.push({ id: `copy_${platform}`, status: "warning",
    text: `The ${PLATFORMS.find(item => item.id === platform)?.label || platform} text needs a fix before posting.` });
  if (input.keyword && input.keyword.consistent === false) items.push({ id: "keyword", status: "info", text: input.keyword.note });
  items.push({ id: "manual_publish", status: "info", text: "Studio uploads nothing. Publishing stays your action in each app." });
  return items;
}

export function checklistText(project: any, items: ChecklistItem[]): string {
  const mark = { done: "[x]", todo: "[ ]", warning: "[!]", info: " - " } as const;
  return [`Publishing checklist: ${project?.artwork_title || "Untitled"} by ${project?.artist || "Unknown artist"}`, "",
    ...items.map(item => `${mark[item.status]} ${item.text}`), ""].join("\n");
}

export function packSlug(project: any): string {
  const base = fold(`${project?.artist || ""} ${project?.artwork_title || ""}`).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/g, "");
  return base || "art-story";
}

// ZIP (stored, no compression: the video is already compressed). Entry names are relative.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
export function crc32(data: Uint8Array, previous = 0): number {
  const native = (zlib as any).crc32;
  if (typeof native === "function") return native(data, previous) >>> 0;
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let index = 0; index < data.length; index++) c = CRC_TABLE[(c ^ data[index]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
type Written = { name: string; bytes: number; sha256: string };
/** `build` makes the data from the entries written before it (a manifest of hashes). */
export type ZipEntry = { name: string; file?: string; data?: Buffer; build?: (written: Written[]) => Buffer };
const ZIP_LIMIT = 0xfffffff0;
function dosTime(date: Date) {
  return { time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate() };
}
async function streamCrc(file: string, signal?: AbortSignal) {
  let crc = 0, size = 0;
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { signal })) { crc = crc32(chunk as Buffer, crc); size += (chunk as Buffer).length; hash.update(chunk as Buffer); }
  return { crc, size, sha256: hash.digest("hex") };
}

/** Writes a stored ZIP; returns each entry's size and SHA-256. */
export async function writeZip(output: string, entries: ZipEntry[], options: { signal?: AbortSignal; date?: Date } = {}) {
  const names = new Set<string>();
  for (const entry of entries) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,180}$/.test(entry.name) || entry.name.includes("..") || entry.name.endsWith("/") || names.has(entry.name)) throw new Error(`Invalid pack entry name: ${entry.name}`);
    names.add(entry.name);
  }
  const stamp = dosTime(options.date || new Date());
  const handle = fs.openSync(output, "w");
  const central: Buffer[] = [], report: Written[] = [];
  let offset = 0;
  const write = (buffer: Buffer) => { fs.writeSync(handle, buffer); offset += buffer.length; };
  try {
    for (const original of entries) {
      const entry = original.build ? { ...original, data: original.build(report.slice()) } : original;
      const meta = entry.data ? { crc: crc32(entry.data), size: entry.data.length, sha256: createHash("sha256").update(entry.data).digest("hex") } : await streamCrc(entry.file!, options.signal);
      if (meta.size > ZIP_LIMIT || offset > ZIP_LIMIT) throw new Error("The publishing pack is too large for a standard ZIP file.");
      const name = Buffer.from(entry.name, "utf8"), headerOffset = offset;
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
      local.writeUInt16LE(stamp.time, 10); local.writeUInt16LE(stamp.date, 12); local.writeUInt32LE(meta.crc, 14);
      local.writeUInt32LE(meta.size, 18); local.writeUInt32LE(meta.size, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
      write(local); write(name);
      if (entry.data) write(entry.data);
      else {
        let copied = 0;
        for await (const chunk of fs.createReadStream(entry.file!, { signal: options.signal })) { write(chunk as Buffer); copied += (chunk as Buffer).length; }
        if (copied !== meta.size) throw new Error(`${entry.name} changed while the pack was being written.`);
      }
      const record = Buffer.alloc(46);
      record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(0x0800, 8); record.writeUInt16LE(0, 10);
      record.writeUInt16LE(stamp.time, 12); record.writeUInt16LE(stamp.date, 14); record.writeUInt32LE(meta.crc, 16);
      record.writeUInt32LE(meta.size, 20); record.writeUInt32LE(meta.size, 24); record.writeUInt16LE(name.length, 28);
      record.writeUInt32LE(headerOffset, 42);
      central.push(record, name);
      report.push({ name: entry.name, bytes: meta.size, sha256: meta.sha256 });
    }
    const directory = Buffer.concat(central), directoryOffset = offset;
    write(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(directoryOffset, 16);
    write(end);
  } finally { fs.closeSync(handle); }
  return { bytes: offset, entries: report };
}

export function packEntries(project: any, input: { directory: string; covers: any | null; copy: ReturnType<typeof platformCopy>; checklist: ChecklistItem[]; manifest: any; pinnedComment?: string | null }): ZipEntry[] {
  const slug = packSlug(project), dir = input.directory;
  const entries: ZipEntry[] = [{ name: `${slug}.mp4`, file: path.join(dir, "final.mp4") }];
  if (project?.captions && fs.existsSync(path.join(dir, "captions.srt"))) entries.push({ name: `${slug}.srt`, file: path.join(dir, "captions.srt") });
  for (const candidate of input.covers?.candidates || []) for (const filename of [candidate.filename, candidate.text_filename].filter(Boolean))
    entries.push({ name: `covers/${filename}`, file: path.join(dir, filename) });
  for (const entry of input.copy) entries.push({ name: `copy/${PLATFORMS.find(item => item.id === entry.platform)!.file}`, data: Buffer.from(entry.text, "utf8") });
  if (input.pinnedComment) entries.push({ name: "copy/pinned-comment.txt", data: Buffer.from(`PINNED COMMENT\n${input.pinnedComment}\n`, "utf8") });
  entries.push({ name: "CHECKLIST.txt", data: Buffer.from(checklistText(project, input.checklist), "utf8") });
  entries.push({ name: "pack.json", build: written => Buffer.from(JSON.stringify({ ...input.manifest, files: written }, null, 2), "utf8") });
  return entries;
}
