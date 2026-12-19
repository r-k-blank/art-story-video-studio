// Production ledger: one JSON object per line, one line per delivered video.
// It links a video to its format, series and music, so channel analytics can be
// read per format and the next Short can pick the least recently used track.
import fs from "node:fs";
import path from "node:path";

export const LEDGER_FILE = "ledger.jsonl";
export const KINDS = ["short", "long"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const AUDIO = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;

/** @returns {string[]} problems; empty when the entry is valid. */
export function entryIssues(entry) {
  const issues = [];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return ["An entry must be a JSON object."];
  if (typeof entry.slug !== "string" || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(entry.slug)) issues.push("slug: lowercase letters, digits and dashes.");
  if (typeof entry.date !== "string" || !DATE.test(entry.date) || Number.isNaN(Date.parse(entry.date))) issues.push("date: YYYY-MM-DD.");
  if (!KINDS.includes(entry.kind)) issues.push(`kind: one of ${KINDS.join(", ")}.`);
  if (typeof entry.title !== "string" || !entry.title.trim()) issues.push("title: the published title.");
  if (!Array.isArray(entry.paintings) || !entry.paintings.length
    || entry.paintings.some(p => !p || typeof p.artist !== "string" || typeof p.title !== "string" || !p.artist.trim() || !p.title.trim()))
    issues.push("paintings: at least one { artist, title }.");
  for (const key of ["format", "series", "music", "hook", "voice_file", "output_dir", "notes"])
    if (entry[key] != null && typeof entry[key] !== "string") issues.push(`${key}: text or null.`);
  for (const key of ["duration_s", "words"])
    if (entry[key] != null && !(typeof entry[key] === "number" && Number.isFinite(entry[key]) && entry[key] > 0)) issues.push(`${key}: a positive number or null.`);
  if (entry.youtube_video_id != null && !(typeof entry.youtube_video_id === "string" && YOUTUBE_ID.test(entry.youtube_video_id)))
    issues.push("youtube_video_id: the 11-character video id or null.");
  return issues;
}

/** Normalised entry with every known key present (null when unknown). */
export function normaliseEntry(entry) {
  return {
    slug: entry.slug, date: entry.date, kind: entry.kind, title: entry.title.trim(),
    paintings: entry.paintings.map(p => ({ artist: p.artist.trim(), title: p.title.trim() })),
    format: entry.format ?? null, series: entry.series ?? null, hook: entry.hook ?? null,
    music: entry.music ?? null, duration_s: entry.duration_s ?? null, words: entry.words ?? null,
    voice_file: entry.voice_file ?? null, output_dir: entry.output_dir ?? null,
    youtube_video_id: entry.youtube_video_id ?? null, notes: entry.notes ?? null,
  };
}

/** Reads every line; invalid lines are returned as problems, never dropped silently. */
export function readLedger(file) {
  if (!fs.existsSync(file)) return { entries: [], problems: [] };
  const entries = [], problems = [], seen = new Set();
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    let value;
    try { value = JSON.parse(line); } catch (error) { problems.push(`line ${index + 1}: not JSON (${error.message})`); return; }
    const issues = entryIssues(value);
    if (issues.length) { problems.push(`line ${index + 1}: ${issues.join(" ")}`); return; }
    if (seen.has(value.slug)) { problems.push(`line ${index + 1}: duplicate slug ${value.slug}`); return; }
    seen.add(value.slug);
    entries.push(normaliseEntry(value));
  });
  return { entries, problems };
}

function writeLedger(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, entries.map(entry => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : ""), "utf8");
  fs.renameSync(temp, file);
}

function guard(file) {
  const ledger = readLedger(file);
  if (ledger.problems.length) throw new Error(`Fix the ledger before changing it:\n${ledger.problems.join("\n")}`);
  return ledger.entries;
}

export function addEntry(file, entry) {
  const issues = entryIssues(entry);
  if (issues.length) throw new Error(`Invalid ledger entry: ${issues.join(" ")}`);
  const entries = guard(file);
  if (entries.some(item => item.slug === entry.slug)) throw new Error(`The ledger already has ${entry.slug}; use "ledger set" to change it.`);
  const next = [...entries, normaliseEntry(entry)].sort((a, b) => a.date.localeCompare(b.date) || a.slug.localeCompare(b.slug));
  writeLedger(file, next);
  return normaliseEntry(entry);
}

/** Changes fields of one entry; the result is validated as a whole. */
export function updateEntry(file, slug, changes) {
  const entries = guard(file);
  const index = entries.findIndex(item => item.slug === slug);
  if (index < 0) throw new Error(`The ledger has no ${slug}.`);
  if ("slug" in changes && changes.slug !== slug) throw new Error("The slug of an entry cannot change.");
  const updated = { ...entries[index], ...changes };
  const issues = entryIssues(updated);
  if (issues.length) throw new Error(`Invalid change: ${issues.join(" ")}`);
  entries[index] = normaliseEntry(updated);
  writeLedger(file, entries);
  return entries[index];
}

/** Track name as the ledger stores it: the file name without extension. */
export const trackName = file => path.basename(file).replace(AUDIO, "");

/**
 * Tracks of the music folder ordered for the next video: never used first (by name),
 * then by the date of their last use, oldest first.
 */
export function musicRotation(entries, musicDir) {
  const tracks = fs.existsSync(musicDir) ? fs.readdirSync(musicDir).filter(name => AUDIO.test(name)).map(trackName) : [];
  const lastUse = new Map(), uses = new Map();
  for (const entry of entries) {
    for (const name of String(entry.music || "").split(/\s*;\s*/).filter(Boolean)) {
      if (!lastUse.has(name) || lastUse.get(name) < entry.date) lastUse.set(name, entry.date);
      uses.set(name, (uses.get(name) || 0) + 1);
    }
  }
  return tracks.map(name => ({ track: name, last_used: lastUse.get(name) ?? null, uses: uses.get(name) || 0 }))
    .sort((a, b) => (a.last_used ?? "").localeCompare(b.last_used ?? "") || a.uses - b.uses || a.track.localeCompare(b.track));
}

/**
 * Ledger entry derived from a rendered project (GET /api/projects/:id). Everything the
 * project cannot know (slug, voice file, output folder, series) comes from `extra`.
 * The music name comes from `music_source_name`, set when the track was chosen from the
 * music library; an uploaded file is only "music.mp3", so pass `extra.music` then.
 */
export function entryFromProject(project, extra = {}) {
  const render = project?.render;
  if (!render?.filename) throw new Error("The project has no validated render yet.");
  const [width, height] = String(render.resolution || "").split("x").map(Number);
  const hooks = project.story?.brief?.hooks || [];
  const hookId = project.package?.story?.hook_id || project.story?.selected_hook_id;
  const hook = hooks.find(item => item.id === hookId) || hooks[0];
  const script = String(project.package?.script || "");
  const extras = Array.isArray(project.reel?.paintings) ? project.reel.paintings : [];
  const entry = {
    slug: extra.slug,
    date: extra.date || String(render.rendered_at || new Date().toISOString()).slice(0, 10),
    kind: extra.kind || (height > width ? "short" : "long"),
    title: extra.title || project.package?.metadata?.title || project.artwork_title,
    paintings: [{ artist: project.artist, title: project.artwork_title },
      ...extras.map(p => ({ artist: p.artist || project.artist, title: p.title }))],
    format: extra.format ?? project.story_format?.format_id ?? null,
    series: extra.series ?? null,
    hook: extra.hook ?? hook?.text ?? null,
    music: extra.music ?? (project.music_source_name ? trackName(project.music_source_name) : null),
    duration_s: Number.isFinite(render.duration_seconds) ? Math.round(render.duration_seconds * 100) / 100 : null,
    words: script ? script.split(/\s+/).filter(Boolean).length : null,
    voice_file: extra.voice_file ?? null,
    output_dir: extra.output_dir ?? null,
    youtube_video_id: extra.youtube_video_id ?? null,
    notes: extra.notes ?? null,
  };
  if (project.music_filename && !entry.music) throw new Error("The project uses music that was not chosen from the library; pass --music <track name>.");
  return entry;
}

/** Paintings already covered, so a new subject can be checked before research. */
export function paintingUsed(entries, { artist, title }) {
  const key = text => String(text || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const wanted = key(title), artistKey = key(artist).split(" ").pop();
  return entries.filter(entry => entry.paintings.some(p => key(p.title) === wanted && (!artistKey || key(p.artist).includes(artistKey))));
}
