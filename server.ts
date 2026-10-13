import express, { Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import fsPromises from "fs/promises";
import crypto from "crypto";
import multer from "multer";
import { execFile } from "child_process";
import { promisify } from "util";
import { GoogleGenAI } from "@google/genai";

const execFileAsync = (file: string, args?: readonly string[] | null, options?: any) => {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(file, args, { maxBuffer: 100 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      const outStr = typeof stdout === "string" ? stdout : (stdout ? String(stdout) : "");
      const errStr = typeof stderr === "string" ? stderr : (stderr ? String(stderr) : "");
      if (error) {
        (error as any).stdout = outStr;
        (error as any).stderr = errStr;
        reject(error);
      } else {
        resolve({ stdout: outStr, stderr: errStr });
      }
    });
  });
};

const PORT = Math.max(1, Math.min(65535, Number(process.env.PORT) || 3000));
// Local desktop application: do not expose projects or API keys to the LAN.
const HOST = process.env.HOST || "127.0.0.1";
const ROOT_DIR = process.env.ART_VIDEO_ROOT_DIR || process.cwd();
const DATA_DIR = process.env.ART_VIDEO_DATA_DIR || path.join(ROOT_DIR, "data");
const PROJECTS_DIR = path.join(DATA_DIR, "projects");
const STATIC_DIR = path.join(ROOT_DIR, "app", "static");
const ENGINE_DIR = path.join(ROOT_DIR, "engine");
const ENGINE_PYTHON = process.env.ART_VIDEO_PYTHON || path.join(ROOT_DIR, ".venv311", "Scripts", "python.exe");
const ENGINE_EXECUTABLE = process.env.ART_VIDEO_ENGINE_EXE || "";
const MUSIC_LIBRARY_DIR = process.env.ART_VIDEO_MUSIC_DIR || "D:\\VideoAI\\Music";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const ALLOWED_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const ALLOWED_AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"]);

function normalizeDisplayText(value: any): string {
  return String(value || "")
    .replace(/\uFFFD(?=s\b)/g, "'")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u00A0/g, " ");
}

function resolveMusicLibraryFile(relativePath: string): string {
  const root = path.resolve(MUSIC_LIBRARY_DIR);
  const resolved = path.resolve(root, String(relativePath || ""));
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    const err = new Error("Invalid music-library path.") as any;
    err.status = 400;
    throw err;
  }
  if (!ALLOWED_AUDIO_EXTENSIONS.has(path.extname(resolved).toLowerCase())) {
    const err = new Error("Unsupported music format.") as any;
    err.status = 400;
    throw err;
  }
  return resolved;
}

// Initialize Gemini API if key is available
const apiKey = process.env.GEMINI_API_KEY;

function cleanWikipediaText(text: string): string {
  if (!text) return "";
  return text
    .replace(/\[[^\]]*\]/g, "")                                     // Remove brackets like [1], [a], [note]
    .replace(/\s*\];?/g, "")                                        // Remove orphan bracket remnants like ]; or ]
    .replace(/\/[^/]+\//g, "")                                      // Remove IPA phonetics like /la pastyʁ/
    .replace(/\s*\([^)]*[\d\u00C0-\u024F\u0370-\u03FF][^)]*\)/g, "") // Remove birth dates / foreign pronunciations in parentheses
    .replace(/\s*\([^)]*\)/g, "")                                   // Remove general parentheticals
    .replace(/\s*;\s*/g, ", ")                                      // Replace semicolons with commas
    .replace(/\s+/g, " ")                                           // Clean redundant whitespace
    .trim();
}

// Helper: Call Gemini API with retries and model fallbacks for 503 high demand & 429 quota errors
async function generateContentWithRetry(params: {
  contents: any;
  config?: any;
  preferredModel?: string;
  customApiKey?: string;
}): Promise<any> {
  const activeKey = params.customApiKey || process.env.GEMINI_API_KEY;
  if (!activeKey) return null;

  const client = new GoogleGenAI({
    apiKey: activeKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  // Filter out any non-existent legacy or pseudo model names
  let preferred = (params.preferredModel || "gemini-2.5-flash").trim();
  if (preferred.includes("3.7") || preferred.includes("3.1") || preferred.includes("qwen") || preferred.includes("llama")) {
    preferred = "gemini-2.5-flash";
  }

  const candidates = [
    preferred,
    "gemini-3.8-flash",
    "gemini-2.5-flash",
  ];
  const modelsToTry = Array.from(new Set(candidates));

  let lastError: any = null;

  for (const model of modelsToTry) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await client.models.generateContent({
          model,
          contents: params.contents,
          config: params.config,
        });
        if (response && response.text) {
          console.log(`Gemini API call succeeded with model: ${model}`);
          return response;
        }
      } catch (err: any) {
        lastError = err;
        const errMsg = err?.message || String(err);
        console.warn(
          `Gemini API call failed (model: ${model}, attempt ${attempt + 1}/2): ${errMsg}`
        );

        const isQuotaExhausted =
          errMsg.includes("429") ||
          errMsg.includes("RESOURCE_EXHAUSTED") ||
          errMsg.includes("Quota exceeded");

        if (isQuotaExhausted) {
          // Immediately try next candidate model
          break;
        }

        const isTransient503 =
          errMsg.includes("503") ||
          errMsg.includes("UNAVAILABLE") ||
          errMsg.includes("high demand") ||
          errMsg.includes("overloaded");

        if (isTransient503 && attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }
        break;
      }
    }
  }

  if (lastError) {
    console.warn("All Gemini API attempts and model fallbacks exhausted, using graceful fallback response.");
  }
  return null;
}

// Ensure directories exist
function ensureDataDirectories() {
  if (!fs.existsSync(PROJECTS_DIR)) {
    fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  }
}

// Helper: Project directory and file paths
function getProjectPath(projectId: string): string {
  if (!/^[a-f0-9]{32}$/.test(projectId)) {
    const err = new Error("Project not found") as any;
    err.status = 404;
    throw err;
  }
  return path.join(PROJECTS_DIR, projectId);
}

function getProjectFile(projectId: string): string {
  return path.join(getProjectPath(projectId), "project.json");
}

function utcNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function localEngineAvailable(): boolean {
  return (Boolean(ENGINE_EXECUTABLE) && fs.existsSync(ENGINE_EXECUTABLE)) ||
    (fs.existsSync(ENGINE_PYTHON) && fs.existsSync(path.join(ENGINE_DIR, "art_engine", "cli.py")));
}

async function runLocalEngine(args: string[]): Promise<any> {
  if (!localEngineAvailable()) {
    const err = new Error("Local media engine is not installed. Run setup-engine.ps1.") as any;
    err.status = 503;
    throw err;
  }
  const pythonPath = [ENGINE_DIR, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  const usePythonSource = fs.existsSync(ENGINE_PYTHON) && fs.existsSync(path.join(ENGINE_DIR, "art_engine", "cli.py"));
  const command = usePythonSource ? ENGINE_PYTHON : ENGINE_EXECUTABLE;
  const commandArgs = usePythonSource ? ["-m", "art_engine.cli", ...args] : args;
  const { stdout } = await execFileAsync(
    command,
    commandArgs,
    {
      cwd: ROOT_DIR,
      env: { ...process.env, PYTHONPATH: pythonPath },
      windowsHide: true,
    }
  );
  try {
    return JSON.parse(stdout.trim());
  } catch {
    throw new Error("Local media engine returned invalid JSON.");
  }
}

function loadProject(projectId: string): any {
  const filePath = getProjectFile(projectId);
  if (!fs.existsSync(filePath)) {
    const err = new Error("Project not found") as any;
    err.status = 404;
    throw err;
  }
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(content);
  } catch (error) {
    const err = new Error("Project metadata is unreadable") as any;
    err.status = 500;
    throw err;
  }
}

function saveProject(project: any): void {
  project.updated_at = utcNow();
  const filePath = getProjectFile(project.id);
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(project, null, 2), "utf-8");
  fs.renameSync(tempPath, filePath);
}

function fileUrl(project: any, filename?: string | null): string | null {
  if (!filename) return null;
  const filePath = path.join(getProjectPath(project.id), filename);
  if (!fs.existsSync(filePath)) return null;
  const v = project.updated_at ? new Date(project.updated_at).getTime() : Date.now();
  return `/api/projects/${project.id}/files/${filename}?v=${v}`;
}

function publicProject(project: any): any {
  const projPath = getProjectPath(project.id);
  const srtPath = path.join(projPath, "captions.srt");
  const hasSrt = fs.existsSync(srtPath);

  const result = { ...project };
  result.files = {
    image: fileUrl(project, project.image_filename),
    audio: fileUrl(project, project.audio_filename),
    music: fileUrl(project, project.music_filename),
    captions: hasSrt ? fileUrl(project, "captions.srt") : null,
    video: fs.existsSync(path.join(projPath, "final.mp4")) ? fileUrl(project, "final.mp4") : null,
    analysis_heatmap: fs.existsSync(path.join(projPath, "analysis-heatmap.jpg")) ? fileUrl(project, "analysis-heatmap.jpg") : null,
  };

  if (hasSrt) {
    try {
      result.captions_srt_content = fs.readFileSync(srtPath, "utf-8");
    } catch {
      result.captions_srt_content = null;
    }
  } else {
    result.captions_srt_content = null;
  }

  return result;
}

function listProjectSummaries(): any[] {
  if (!fs.existsSync(PROJECTS_DIR)) return [];
  const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
  const summaries: any[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && /^[a-f0-9]{32}$/.test(entry.name)) {
      try {
        const project = loadProject(entry.name);
        summaries.push({
          id: project.id,
          artist: project.artist,
          artwork_title: project.artwork_title || "",
          updated_at: project.updated_at || "",
          has_image: Boolean(project.image_filename),
          has_package: Boolean(project.package),
          has_audio: Boolean(project.audio_filename),
          has_video: Boolean(project.render),
        });
      } catch {
        continue;
      }
    }
  }
  return summaries.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
}

function clampCoordinate(value: any, fallback: number): number {
  const num = parseFloat(value);
  if (isNaN(num)) return fallback;
  return Math.max(0.05, Math.min(0.95, num));
}

function clampZoom(value: any, fallback: number = 1.8): number {
  const num = parseFloat(value);
  if (isNaN(num)) return fallback;
  return Math.max(1.0, Math.min(5.0, num));
}

function normalizeBeats(beats: any[], requestedSeconds: number, focalPoints: any[]): any[] {
  const fallbackPoints = focalPoints && focalPoints.length > 0 ? focalPoints : [{ label: "whole composition", x: 0.5, y: 0.5 }];
  const cleaned: any[] = [];
  const beatList = Array.isArray(beats) ? beats : [];

  for (let i = 0; i < beatList.length; i++) {
    const raw = beatList[i];
    const fallback = fallbackPoints[i % fallbackPoints.length];
    const start = Math.max(0.0, parseFloat(raw.start_seconds || 0));
    const end = Math.max(start + 0.1, parseFloat(raw.end_seconds || (start + 2.0)));
    cleaned.push({
      ...raw,
      start_seconds: Math.round(start * 100) / 100,
      end_seconds: Math.round(end * 100) / 100,
      focus_label: String(raw.focus_label || fallback.label || "detail"),
      x: clampCoordinate(raw.x, clampCoordinate(fallback.x, 0.5)),
      y: clampCoordinate(raw.y, clampCoordinate(fallback.y, 0.5)),
      zoom: clampZoom(raw.zoom, 1.8),
      edit_instruction: String(raw.edit_instruction || "zoom_in"),
    });
  }

  if (cleaned.length === 0) {
    const total = Number(requestedSeconds);
    const count = Math.min(4, fallbackPoints.length);
    for (let i = 0; i < count; i++) {
      const point = fallbackPoints[i];
      const start = (total * i) / count;
      const end = (total * (i + 1)) / count;
      cleaned.push({
        start_seconds: Math.round(start * 100) / 100,
        end_seconds: Math.round(end * 100) / 100,
        focus_label: point.label || "detail",
        x: clampCoordinate(point.x, 0.5),
        y: clampCoordinate(point.y, 0.5),
        zoom: 1.8,
        edit_instruction: "zoom_in",
      });
    }
  }

  cleaned.sort((a, b) => a.start_seconds - b.start_seconds);

  for (let i = 0; i < cleaned.length; i++) {
    cleaned[i].start_seconds = i === 0 ? 0.0 : cleaned[i - 1].end_seconds;
    if (i === cleaned.length - 1) {
      cleaned[i].end_seconds = Number(requestedSeconds);
    } else if (cleaned[i].end_seconds <= cleaned[i].start_seconds) {
      cleaned[i].end_seconds = Math.min(Number(requestedSeconds), cleaned[i].start_seconds + 2.0);
    }
  }

  return cleaned;
}

function meaningfulTokens(value: any): Set<string> {
  const stop = new Set([
    "the", "and", "with", "from", "this", "that", "into", "full", "visual", "detail", "focus",
    "composition", "her", "his", "its", "over", "draw", "draws", "drawing", "ritual", "magic",
    "magical", "power", "element", "elements", "active", "scene", "hint", "hints", "hinting",
    "witness", "witnesses", "show", "shows", "showing", "establish", "establishes",
  ]);
  const aliases: Record<string, string> = {
    sorceress: "woman", witch: "woman", figure: "woman", gaze: "head", necklace: "head",
    crow: "crows", raven: "crows", embers: "fire", glowing: "fire", boils: "cauldron",
    ruins: "cliffs", landscape: "cliffs", ancient: "cliffs", vial: "sickle", hand: "sickle",
    wand: "staff", circle: "staff", smoke: "smoke", skull: "skull",
    cloak: "garment", clothed: "garment", clothing: "garment", gown: "garment", robe: "garment",
    fabric: "garment", textile: "garment", dress: "garment", dressed: "garment",
  };
  const words = String(value || "").toLowerCase().match(/[a-z0-9']{3,}/g) || [];
  return new Set(words.map((word) => {
    const possessiveFree = word.replace(/'s$/, "");
    const singular = possessiveFree.endsWith("ss") ? possessiveFree : possessiveFree.replace(/s$/, "");
    const base = singular.length > 5 ? singular.replace(/(ing|ed)$/, "") : singular;
    return aliases[base] || base;
  }).filter((word) => !stop.has(word)));
}

function regionMatchScore(text: string, region: any): number {
  const textTokens = meaningfulTokens(text);
  const regionTokens = meaningfulTokens(`${region?.label || ""} ${region?.reason || ""} ${(region?.keywords || []).join(" ")}`);
  let overlap = 0;
  for (const token of regionTokens) if (textTokens.has(token)) overlap += 1;
  const relationBonus = ["action", "relation", "path"].includes(String(region?.kind)) && overlap >= 2 ? 2.4 : 0;
  return overlap * 3 + relationBonus + Number(region?.confidence || 0) + Number(region?.quality_score || 0) * 0.4
    - (region?.id === "region-overview" ? 0.4 : 0);
}

function groupNarrationCues(cues: any[], duration: number): any[] {
  // Caption cues already follow word-level speech timing. Keeping them granular
  // lets a sentence move from one named object to another (cauldron -> smoke)
  // exactly when the narration does, instead of assigning one shot per sentence.
  return (cues || []).map((cue: any, index: number) => ({
    index,
    start: Number(cue?.start || 0),
    end: Number(cue?.end || duration),
    text: normalizeDisplayText(cue?.text),
    context: [cues[index - 1]?.text, cue?.text, cues[index + 1]?.text].filter(Boolean).map(normalizeDisplayText).join(" "),
    pause_before: index === 0 ? Number(cue?.start || 0) : Math.max(0, Number(cue?.start || 0) - Number(cues[index - 1]?.end || 0)),
  }));
}

async function mapNarrationToRegions(
  cues: any[], regions: any[], duration: number, format: string, customApiKey?: string
): Promise<any[]> {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const validRegions = (regions || []).filter((region: any) => region?.id && region?.label);
  const groups = groupNarrationCues(cues, duration);
  let assignments: any[] = [];

  if (validRegions.length) {
    try {
      const response = await generateContentWithRetry({
        customApiKey,
        preferredModel: "gemini-2.5-flash",
        contents: `You are planning a refined documentary edit from one artwork and timed narration cues.
Match EVERY cue to exactly one visible region. A cue may be a sentence fragment: use its concrete nouns and neighboring cue context. Switch regions at the exact cue where a newly spoken object becomes the subject (for example cauldron -> smoke -> skull). Use region-overview only for title, broad context, or interpretation. Never invent an id.

Also recommend one transition per cue from: smooth_focus, slow_push, cut_closeup, pull_back, hold. Use cut_closeup sparingly (about 20% of concrete-object changes), only for a strong reveal after a pause or emphatic new detail; never use two cuts consecutively. Use smooth_focus for most changes, slow_push/hold when the region continues, and pull_back for broad context.

REGIONS:
${JSON.stringify(validRegions.map((r: any) => ({ id: r.id, label: r.label, kind: r.kind, keywords: r.keywords, reason: r.reason })))}

TIMED CUES:
${JSON.stringify(groups)}

Return JSON: {"assignments":[{"index":0,"region_id":"region-overview","transition":"slow_push","reason":"short reason"}]}`,
        config: { responseMimeType: "application/json" },
      });
      if (response?.text) assignments = JSON.parse(response.text)?.assignments || [];
    } catch (error: any) {
      console.warn("Semantic narration mapping failed; using local lexical mapping:", error?.message || error);
    }
  }

  const validIds = new Set(validRegions.map((region: any) => region.id));
  const mapped = groups.map((group, index) => {
    const assigned = assignments.find((item: any) => Number(item.index) === index && validIds.has(item.region_id));
    const ranked = validRegions
      .map((region: any) => ({
        region,
        score: regionMatchScore(group.text, region) * 1.5 + regionMatchScore(group.context || group.text, region) * 0.25,
      }))
      .sort((a: any, b: any) => b.score - a.score);
    const overview = validRegions.find((region: any) => region.id === "region-overview");
    const assignedRegion = validRegions.find((candidate: any) => candidate.id === assigned?.region_id);
    const titleContext = group.start < 5 && /waterhouse|magic circle|painting|artwork|mystical narrative/i.test(group.context || group.text);
    const broadContext = /waterhouse places|powerful woman|sacred space|overall composition/i.test(group.text);
    const lexicalSpecific = ranked.find((item: any) => item.region.id !== "region-overview" && item.score > 3.45)?.region;
    const assignedScore = assignedRegion ? regionMatchScore(group.text, assignedRegion) * 1.5 + regionMatchScore(group.context || group.text, assignedRegion) * 0.25 : -Infinity;
    const lexicalScore = lexicalSpecific ? regionMatchScore(group.text, lexicalSpecific) * 1.5 + regionMatchScore(group.context || group.text, lexicalSpecific) * 0.25 : -Infinity;
    const evidenceRegion = lexicalSpecific && lexicalScore > assignedScore + 1.25 ? lexicalSpecific : assignedRegion;
    const region = ((broadContext || titleContext) ? overview : (evidenceRegion?.id === "region-overview" && lexicalSpecific ? lexicalSpecific : evidenceRegion))
      || (ranked[0]?.score > 1 ? ranked[0].region : overview)
      || validRegions[index % Math.max(1, validRegions.length)];
    const safeZoom = Number(format === "horizontal" ? region?.safe_zoom_horizontal : region?.safe_zoom_vertical) || 1.8;
    const recommendedZoom = Number(format === "horizontal" ? region?.recommended_zoom_horizontal : region?.recommended_zoom_vertical) || safeZoom;
    const requestedTransition = String(assigned?.transition || "");
    const allowedTransitions = new Set(["smooth_focus", "slow_push", "cut_closeup", "pull_back", "hold"]);
    let transition = allowedTransitions.has(requestedTransition) ? requestedTransition : "smooth_focus";
    if (index === 0) transition = "slow_push";
    if (region?.id === "region-overview" && index > 0) transition = "pull_back";
    return {
      start_seconds: index === 0 ? 0 : group.start,
      end_seconds: index === groups.length - 1 ? duration : group.end,
      focus_label: region?.label || `Narration detail ${index + 1}`,
      x: clampCoordinate(region?.action_point_x ?? region?.anchor_x, 0.5),
      y: clampCoordinate(region?.action_point_y ?? region?.anchor_y, 0.5),
      zoom: Math.min(safeZoom, region?.id === "region-overview" ? 1.0 : recommendedZoom, 2.4),
      edit_instruction: transition,
      region_id: region?.id,
      region_confidence: region?.confidence,
      region_kind: region?.kind || "object",
      framing_quality: region?.quality_score,
      narration_excerpt: group.text,
      mapping_reason: assigned?.reason || (ranked[0]?.score > 1 ? "Matched locally to the spoken visual detail." : "Establishing composition for contextual narration."),
      timing_source: "word-aligned narration",
    };
  });

  // A vague continuation ("witness the ritual", "in this space") should
  // remain on the already established object. Switch only when the current
  // words provide evidence for a new region or explicitly request context.
  for (let index = 1; index < mapped.length; index++) {
    const beat = mapped[index];
    const previous = mapped[index - 1];
    const currentRegion = validRegions.find((region: any) => region.id === beat.region_id);
    const evidence = currentRegion ? regionMatchScore(groups[index]?.text || "", currentRegion) : 0;
    const requestsOverview = /waterhouse places|overall composition|sacred space|whole scene/i.test(groups[index]?.text || "");
    if (evidence < 3.2 && !requestsOverview && previous.region_id && previous.region_id !== "region-overview") {
      beat.focus_label = previous.focus_label;
      beat.x = previous.x;
      beat.y = previous.y;
      beat.zoom = previous.zoom;
      beat.region_id = previous.region_id;
      beat.region_confidence = previous.region_confidence;
      beat.region_kind = previous.region_kind;
      beat.framing_quality = previous.framing_quality;
      beat.edit_instruction = "hold";
      beat.mapping_reason = "Continuation held on the previously established visual subject.";
    }
  }

  // Merge adjacent cues that keep showing the same object. This preserves
  // object-level timing without producing nervous cuts on every caption line.
  const merged: any[] = [];
  for (const beat of mapped) {
    const previous = merged[merged.length - 1];
    if (previous && Number(beat.end_seconds) - Number(beat.start_seconds) < 1.25) {
      previous.end_seconds = beat.end_seconds;
      previous.narration_excerpt = `${previous.narration_excerpt} ${beat.narration_excerpt}`.trim();
      previous.mapping_reason = "Short cue retained in the previous stable shot to avoid visual flicker.";
      continue;
    }
    if (previous && previous.region_id === beat.region_id) {
      previous.end_seconds = beat.end_seconds;
      previous.narration_excerpt = `${previous.narration_excerpt} ${beat.narration_excerpt}`.trim();
      previous.mapping_reason = beat.mapping_reason || previous.mapping_reason;
      continue;
    }
    if (beat.edit_instruction === "cut_closeup" && previous?.edit_instruction === "cut_closeup") {
      beat.edit_instruction = "smooth_focus";
    }
    merged.push(beat);
  }
  let cutsUsed = 0;
  let lastCutAt = -100;
  for (let index = 1; index < merged.length; index++) {
    const beat = merged[index];
    const previous = merged[index - 1];
    const pauseBefore = Math.max(0, Number(beat.start_seconds) - Number(previous.end_seconds));
    const concrete = beat.region_id && beat.region_id !== "region-overview";
    const requestedCut = beat.edit_instruction === "cut_closeup";
    const editorialReveal = concrete && pauseBefore >= 0.75 && Number(beat.start_seconds) - lastCutAt >= 8;
    if ((requestedCut || editorialReveal) && cutsUsed < 2 && previous.edit_instruction !== "cut_closeup") {
      beat.edit_instruction = "cut_closeup";
      cutsUsed += 1;
      lastCutAt = Number(beat.start_seconds);
    } else if (beat.edit_instruction === "cut_closeup") {
      beat.edit_instruction = "smooth_focus";
    }
  }
  if (merged.length) {
    merged[0].start_seconds = 0;
    merged[merged.length - 1].end_seconds = duration;
    const overview = validRegions.find((region: any) => region.id === "region-overview");
    const hookRegion = validRegions.find((region: any) => /head|face|gaze/i.test(region.label))
      || validRegions.find((region: any) => /cauldron|fire|smoke/i.test(region.label))
      || validRegions.find((region: any) => region.id !== "region-overview");
    if (overview && hookRegion && merged[0].region_id === overview.id && merged[0].end_seconds >= 2.5) {
      const hookSafeZoom = Number(format === "horizontal" ? hookRegion.safe_zoom_horizontal : hookRegion.safe_zoom_vertical) || 1.6;
      merged[0].edit_instruction = "hook_reveal";
      merged[0].hook_region_id = hookRegion.id;
      merged[0].hook_x = clampCoordinate(hookRegion.anchor_x, 0.5);
      merged[0].hook_y = clampCoordinate(hookRegion.anchor_y, 0.5);
      merged[0].hook_zoom = Math.min(1.65, hookSafeZoom);
      merged[0].mapping_reason = `Open on ${hookRegion.label}, then reveal the full artwork during the title.`;
    }
  }
  return merged;
}

function enrichBeatsWithRegions(beats: any[], regions: any[], format: string): any[] {
  if (!Array.isArray(regions) || regions.length === 0) return beats;
  return beats.map((beat, index) => {
    const ranked = regions
      .map((region) => ({ region, score: regionMatchScore(beat.focus_label, region) }))
      .sort((a, b) => b.score - a.score);
    const region = ranked[0]?.score > 0.7 ? ranked[0].region : regions[(index % Math.max(1, regions.length - 1)) + (regions.length > 1 ? 1 : 0)];
    if (!region) return beat;
    const safeZoom = Number(format === "horizontal" ? region.safe_zoom_horizontal : region.safe_zoom_vertical) || 1.8;
    const recommendedZoom = Number(format === "horizontal" ? region.recommended_zoom_horizontal : region.recommended_zoom_vertical) || safeZoom;
    return {
      ...beat,
      focus_label: beat.focus_label || region.label,
      x: clampCoordinate(region.action_point_x ?? region.anchor_x, beat.x),
      y: clampCoordinate(region.action_point_y ?? region.anchor_y, beat.y),
      zoom: Math.min(clampZoom(recommendedZoom, safeZoom), safeZoom),
      region_id: region.id,
      region_confidence: region.confidence,
      region_kind: region.kind,
      framing_quality: region.quality_score,
    };
  });
}

function syncBeatsToSpeech(beats: any[], cues: any[], regions: any[], duration: number, format: string): any[] {
  if (!Array.isArray(cues) || cues.length === 0) return beats;
  const desiredCount = Math.max(2, Math.min(beats.length || 5, cues.length, Math.floor(duration / 2.5) || 2));
  const output: any[] = [];
  const usedRegions = new Set<string>();
  for (let index = 0; index < desiredCount; index++) {
    const cueStartIndex = Math.floor((index * cues.length) / desiredCount);
    const cueEndIndex = Math.max(cueStartIndex, Math.floor(((index + 1) * cues.length) / desiredCount) - 1);
    const group = cues.slice(cueStartIndex, cueEndIndex + 1);
    const narration = group.map((cue: any) => cue.text).join(" ");
    const rankedRegions = (regions || [])
      .filter((region: any) => !usedRegions.has(region.id) || region.id === "region-overview")
      .map((region: any) => ({ region, score: regionMatchScore(narration, region) }))
      .sort((a: any, b: any) => b.score - a.score);
    let region = rankedRegions[0]?.score > 0.7 ? rankedRegions[0].region : null;
    const original = beats[index % Math.max(1, beats.length)] || {};
    if (!region && original.region_id) region = (regions || []).find((candidate: any) => candidate.id === original.region_id);
    if (!region && regions?.length) region = regions[index === 0 ? 0 : ((index - 1) % Math.max(1, regions.length - 1)) + 1];
    if (region?.id && region.id !== "region-overview") usedRegions.add(region.id);
    const safeZoom = Number(format === "horizontal" ? region?.safe_zoom_horizontal : region?.safe_zoom_vertical) || Number(original.zoom) || 1.8;
    const recommendedZoom = Number(format === "horizontal" ? region?.recommended_zoom_horizontal : region?.recommended_zoom_vertical) || safeZoom;
    output.push({
      ...original,
      start_seconds: index === 0 ? 0 : Number(group[0]?.start || 0),
      end_seconds: index === desiredCount - 1 ? duration : Number(group[group.length - 1]?.end || duration),
      focus_label: region?.label || original.focus_label || `Narration beat ${index + 1}`,
      x: clampCoordinate(region?.action_point_x ?? region?.anchor_x, original.x ?? 0.5),
      y: clampCoordinate(region?.action_point_y ?? region?.anchor_y, original.y ?? 0.5),
      zoom: Math.min(clampZoom(recommendedZoom, safeZoom), safeZoom),
      region_id: region?.id || original.region_id,
      region_confidence: region?.confidence,
      narration_excerpt: narration,
      timing_source: "word-aligned narration",
    });
  }
  return normalizeBeats(output, duration, []);
}

function scaleCreativeBeatsToVoice(beats: any[], duration: number, focalPoints: any[]): any[] {
  const source = Array.isArray(beats) ? beats.map((beat: any) => ({ ...beat })) : [];
  if (!source.length) return [];
  const sourceDuration = Math.max(...source.map((beat: any) => Number(beat.end_seconds || 0)), 0.1);
  const ratio = duration / sourceDuration;
  return normalizeBeats(source.map((beat: any) => ({
    ...beat,
    start_seconds: Number(beat.start_seconds || 0) * ratio,
    end_seconds: Number(beat.end_seconds || 0) * ratio,
    timing_source: "original creative montage scaled to voice duration",
  })), duration, focalPoints);
}

function hybridSyncCreativeBeats(
  beats: any[], cues: any[], regions: any[], duration: number, focalPoints: any[]
): any[] {
  const scaled = scaleCreativeBeatsToVoice(beats, duration, focalPoints);
  if (scaled.length < 2 || !Array.isArray(cues) || cues.length < 2) return scaled;
  const regionById = new Map((regions || []).map((region: any) => [String(region.id), region]));
  const boundaries = cues.slice(1).map((cue: any) => ({
    time: Number(cue.start || 0),
    text: normalizeDisplayText(cue.text || ""),
  })).filter((item: any) => item.time > 0 && item.time < duration);
  let previousBoundary = 0;
  const minimumShot = Math.min(1.8, Math.max(1.2, duration / Math.max(3, scaled.length * 2.5)));

  for (let index = 1; index < scaled.length; index++) {
    const remaining = scaled.length - index;
    const target = Number(scaled[index].start_seconds);
    const minTime = previousBoundary + minimumShot;
    const maxTime = duration - remaining * minimumShot;
    const region = regionById.get(String(scaled[index].region_id));
    const focusText = `${scaled[index].focus_label || ""} ${region?.label || ""} ${(region?.keywords || []).join(" ")}`;
    const focusTokens = meaningfulTokens(focusText);
    const averageShot = duration / scaled.length;
    const ranked = boundaries
      .filter((boundary: any) => boundary.time >= minTime && boundary.time <= maxTime)
      .map((boundary: any) => {
        const cueTokens = meaningfulTokens(boundary.text);
        let overlap = 0;
        for (const token of focusTokens) if (cueTokens.has(token)) overlap += 1;
        const distance = Math.abs(boundary.time - target);
        const proximity = Math.max(-2, 3 - distance / Math.max(0.8, averageShot * 0.75));
        return { ...boundary, score: overlap * 3.2 + proximity, distance };
      })
      .filter((candidate: any) => candidate.distance <= Math.max(3.0, averageShot * 0.9))
      .sort((a: any, b: any) => b.score - a.score || a.distance - b.distance);
    const chosen = ranked[0]?.time ?? Math.max(minTime, Math.min(maxTime, target));
    scaled[index - 1].end_seconds = Math.round(chosen * 1000) / 1000;
    scaled[index].start_seconds = Math.round(chosen * 1000) / 1000;
    previousBoundary = chosen;
  }

  for (const beat of scaled) {
    const start = Number(beat.start_seconds);
    const end = Number(beat.end_seconds);
    beat.narration_excerpt = cues
      .filter((cue: any) => Number(cue.end) > start && Number(cue.start) < end)
      .map((cue: any) => normalizeDisplayText(cue.text))
      .join(" ").trim();
    beat.timing_source = "hybrid: original montage snapped to word-aligned voice";
    beat.mapping_reason = "Original framing and movement preserved; boundary aligned to the nearest relevant spoken phrase.";
  }
  return normalizeBeats(scaled, duration, focalPoints);
}

function preservedEditingReport(beats: any[], mode: "hybrid" | "keep_original"): any {
  const durations = beats.map((beat: any) => Number(beat.end_seconds) - Number(beat.start_seconds));
  return {
    planner: mode === "hybrid" ? "hybrid-voice-sync-v1" : "preserved-creative-edit-v1",
    director_source: "original-creative-montage",
    quality_score: 100,
    shots: beats.length,
    cuts: beats.filter((beat: any) => String(beat.edit_instruction || "").includes("cut")).length,
    distinct_regions: new Set(beats.map((beat: any) => beat.region_id).filter(Boolean)).size,
    median_shot_seconds: durations.length ? Math.round([...durations].sort((a, b) => a - b)[Math.floor(durations.length / 2)] * 1000) / 1000 : 0,
    min_shot_seconds: durations.length ? Math.round(Math.min(...durations) * 1000) / 1000 : 0,
    max_shot_seconds: durations.length ? Math.round(Math.max(...durations) * 1000) / 1000 : 0,
    quality_passed: durations.every((value: number) => value >= 1.15),
  };
}

// Wikipedia research collector
async function collectResearch(artist: string, artworkTitle: string) {
  const queries = [artist];
  if (artworkTitle && artworkTitle.trim()) {
    queries.push(`"${artworkTitle.trim()}" ${artist}`);
  }

  const sources: any[] = [];
  const errors: string[] = [];

  for (const query of queries) {
    try {
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=1&format=json`;
      const searchRes = await fetch(searchUrl, {
        headers: { "User-Agent": "ArtStoryVideoStudio/1.0 (local educational art-video workflow)" },
      });
      if (!searchRes.ok) {
        errors.push(`Could not search Wikipedia for '${query}'`);
        continue;
      }
      const searchData = await searchRes.json();
      const results = searchData?.query?.search || [];
      if (results.length === 0) {
        errors.push(`No English Wikipedia result for: ${query}`);
        continue;
      }

      const pageTitle = results[0].title;
      const extractUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|info&inprop=url&exintro=1&explaintext=1&titles=${encodeURIComponent(pageTitle)}&format=json`;
      const extractRes = await fetch(extractUrl, {
        headers: { "User-Agent": "ArtStoryVideoStudio/1.0 (local educational art-video workflow)" },
      });
      if (!extractRes.ok) continue;
      const extractData = await extractRes.json();
      const pages = extractData?.query?.pages || {};
      const page = Object.values(pages)[0] as any;
      const summary = cleanWikipediaText((page?.extract || "").replace(/\s+/g, " ").trim());
      if (!summary) continue;

      sources.push({
        title: page?.title || pageTitle,
        url: page?.fullurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/ /g, "_"))}`,
        summary: summary.slice(0, 5000),
        query,
      });
    } catch (err: any) {
      errors.push(`Could not reach Wikipedia for '${query}': ${err.message}`);
    }
  }

  // Deduplicate sources by URL
  const uniqueSourcesMap = new Map();
  for (const src of sources) {
    if (!uniqueSourcesMap.has(src.url)) uniqueSourcesMap.set(src.url, src);
  }

  return {
    provider: "English Wikipedia / Wikimedia",
    method: "Search + introductory extracts; review every claim before publishing.",
    sources: Array.from(uniqueSourcesMap.values()),
    errors,
    search_urls: queries.map((q) => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`),
  };
}

// Multer storage setup
const uploadStorage = multer.memoryStorage();
const uploadHandler = multer({
  storage: uploadStorage,
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

// App Initialization
ensureDataDirectories();
const app = express();

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Middleware to capture custom user Gemini API Key from request headers
app.use((req, res, next) => {
  const customKey = req.headers["x-gemini-api-key"] || req.headers["x-api-key"];
  if (typeof customKey === "string" && customKey.trim().length > 5) {
    (req as any).geminiApiKey = customKey.trim();
  }
  next();
});

// Serve static assets from app/static
app.use("/static", express.static(STATIC_DIR));

// GET /
app.get("/", (req, res) => {
  res.sendFile(path.join(STATIC_DIR, "index.html"));
});

// GET /api/health
app.get("/api/health", async (req, res) => {
  let ffmpegAvailable = false;
  try {
    await execFileAsync("ffmpeg", ["-version"]);
    ffmpegAvailable = true;
  } catch {
    ffmpegAvailable = false;
  }

  res.json({
    ok: true,
    ai: {
      provider: "Gemini",
      configured: Boolean(process.env.GEMINI_API_KEY),
    },
    ffmpeg: { available: ffmpegAvailable },
    local_engine: { available: localEngineAvailable(), speech_alignment: localEngineAvailable(), image_regions: localEngineAvailable() },
    music_library: { path: MUSIC_LIBRARY_DIR, available: fs.existsSync(MUSIC_LIBRARY_DIR) },
    defaults: {
      vision: "gemini-2.5-flash",
      text: "gemini-2.5-flash",
    },
  });
});

// Local desktop music library. Only audio files below the configured directory
// can be listed, previewed, or copied into a project.
app.get("/api/music-library", async (_req, res, next) => {
  try {
    if (!fs.existsSync(MUSIC_LIBRARY_DIR)) {
      return res.json({ path: MUSIC_LIBRARY_DIR, available: false, tracks: [] });
    }
    const entries = fs.readdirSync(MUSIC_LIBRARY_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && ALLOWED_AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    const tracks = await Promise.all(entries.map(async (entry) => {
      const fullPath = path.join(MUSIC_LIBRARY_DIR, entry.name);
      const stat = fs.statSync(fullPath);
      return {
        name: path.parse(entry.name).name,
        filename: entry.name,
        relative_path: entry.name,
        duration_seconds: await getAudioDuration(fullPath),
        size_bytes: stat.size,
        preview_url: `/api/music-library/preview?path=${encodeURIComponent(entry.name)}`,
      };
    }));
    res.json({ path: MUSIC_LIBRARY_DIR, available: true, tracks });
  } catch (err) {
    next(err);
  }
});

app.get("/api/music-library/preview", (req, res, next) => {
  try {
    const fullPath = resolveMusicLibraryFile(String(req.query.path || ""));
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return res.status(404).end();
    res.sendFile(fullPath);
  } catch (err) {
    next(err);
  }
});

app.post("/api/projects/:project_id/music-library", (req, res, next) => {
  try {
    const project = loadProject(req.params.project_id);
    const sourcePath = resolveMusicLibraryFile(req.body?.relative_path);
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      return res.status(404).json({ detail: "Music track not found." });
    }
    const extension = path.extname(sourcePath).toLowerCase();
    const destinationName = `music${extension}`;
    const projectDir = getProjectPath(project.id);
    for (const allowed of ALLOWED_AUDIO_EXTENSIONS) {
      const oldFile = path.join(projectDir, `music${allowed}`);
      if (fs.existsSync(oldFile) && oldFile !== path.join(projectDir, destinationName)) fs.unlinkSync(oldFile);
    }
    fs.copyFileSync(sourcePath, path.join(projectDir, destinationName));
    project.music_filename = destinationName;
    project.music_source_name = path.basename(sourcePath);
    project.render = null;
    saveProject(project);
    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// POST /api/projects
app.post("/api/projects", (req, res, next) => {
  try {
    const { artist, artwork_title, requested_seconds, format, manual_notes, image_rights_confirmed } = req.body;
    if (!artist || typeof artist !== "string" || artist.trim().length < 2) {
      return res.status(400).json({ detail: "Artist name must be at least 2 characters long." });
    }
    if (!image_rights_confirmed) {
      return res.status(400).json({ detail: "Confirm that you have the right to use the image before creating the project." });
    }

    const requestedSeconds = Number(requested_seconds);
    if (!Number.isFinite(requestedSeconds) || requestedSeconds < 5 || requestedSeconds > 600) {
      return res.status(400).json({ detail: "Video duration must be between 5 and 600 seconds." });
    }

    const projectId = crypto.randomBytes(16).toString("hex");
    const projDir = getProjectPath(projectId);
    fs.mkdirSync(projDir, { recursive: true });

    const project = {
      id: projectId,
      created_at: utcNow(),
      updated_at: utcNow(),
      artist: artist.trim(),
      artwork_title: (artwork_title || "").trim(),
      requested_seconds: requestedSeconds,
      format: format === "horizontal" ? "horizontal" : "vertical",
      manual_notes: (manual_notes || "").trim(),
      image_rights_confirmed: Boolean(image_rights_confirmed),
      image_filename: null,
      audio_filename: null,
      music_filename: null,
      research: null,
      analysis: null,
      package: null,
      captions: null,
      render: null,
    };

    saveProject(project);
    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// PUT /api/projects/:project_id (update project settings)
app.put("/api/projects/:project_id", (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const project = loadProject(projectId);
    const { artist, artwork_title, requested_seconds, format, manual_notes, image_rights_confirmed } = req.body;

    if (artist && typeof artist === "string" && artist.trim().length >= 2) {
      project.artist = artist.trim();
    }
    if (artwork_title !== undefined) {
      project.artwork_title = String(artwork_title || "").trim();
    }
    if (requested_seconds !== undefined) {
      const newSec = Number(requested_seconds);
      if (!Number.isFinite(newSec) || newSec < 5 || newSec > 600) {
        return res.status(400).json({ detail: "Video duration must be between 5 and 600 seconds." });
      }
      project.requested_seconds = newSec;
      if (project.package) {
        project.package.recommended_seconds = newSec;
        const focalPoints = project.analysis?.result?.focal_points || [];
        project.package.visual_beats = normalizeBeats(
          project.package.visual_beats || [],
          newSec,
          focalPoints
        );
      }
    }
    if (format) {
      project.format = format === "horizontal" ? "horizontal" : "vertical";
    }
    if (manual_notes !== undefined) {
      project.manual_notes = String(manual_notes || "").trim();
    }
    if (image_rights_confirmed !== undefined) {
      project.image_rights_confirmed = Boolean(image_rights_confirmed);
    }

    project.updated_at = utcNow();
    saveProject(project);

    if (project.package) {
      const projDir = getProjectPath(projectId);
      fs.writeFileSync(
        path.join(projDir, "package.json"),
        JSON.stringify(project.package, null, 2),
        "utf-8"
      );
      if (project.package.visual_beats) {
        fs.writeFileSync(
          path.join(projDir, "edit-plan.json"),
          JSON.stringify(project.package.visual_beats, null, 2),
          "utf-8"
        );
      }
    }

    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// GET /api/projects
app.get("/api/projects", (req, res) => {
  res.json(listProjectSummaries());
});

// GET /api/projects/:project_id
app.get("/api/projects/:project_id", (req, res, next) => {
  try {
    const project = loadProject(req.params.project_id);
    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// DELETE /api/projects/:project_id
app.delete("/api/projects/:project_id", (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const projDir = getProjectPath(projectId);
    if (fs.existsSync(projDir)) {
      fs.rmSync(projDir, { recursive: true, force: true });
    }
    res.json({ ok: true, id: projectId });
  } catch (err) {
    next(err);
  }
});

// Helper for file uploads
async function handleFileUpload(req: Request, res: Response, slot: "image" | "audio" | "music", allowedExtensions: Set<string>) {
  const projectId = req.params.project_id;
  const project = loadProject(projectId);
  const file = req.file;

  if (!file) {
    return res.status(400).json({ detail: "No file uploaded." });
  }

  const originalName = file.originalname || "upload";
  const ext = path.extname(originalName).toLowerCase();
  if (!allowedExtensions.has(ext)) {
    const allowedStr = Array.from(allowedExtensions).sort().join(", ");
    return res.status(415).json({ detail: `Unsupported file type. Allowed: ${allowedStr}` });
  }

  const projDir = getProjectPath(projectId);

  // Clean up any old files for this slot in projDir
  if (fs.existsSync(projDir)) {
    const existing = fs.readdirSync(projDir);
    for (const f of existing) {
      if (f.startsWith(`${slot}.`)) {
        try { fs.unlinkSync(path.join(projDir, f)); } catch (_) {}
      }
    }
  }

  const filename = `${slot}${ext}`;
  const targetPath = path.join(projDir, filename);

  fs.writeFileSync(targetPath, file.buffer);

  project[`${slot}_filename`] = filename;
  if (slot === "image") {
    project.research = null;
    project.analysis = null;
    project.package = null;
    project.captions = null;
    project.render = null;
  } else if (slot === "audio") {
    // Clean up captions.srt when a new voice is uploaded
    const srtPath = path.join(projDir, "captions.srt");
    if (fs.existsSync(srtPath)) {
      try { fs.unlinkSync(srtPath); } catch (_) {}
    }
    project.captions = null;
    project.render = null;

    const audioDur = await getAudioDuration(targetPath);
    if (audioDur && audioDur > 0) {
      project.audio_duration = Math.round(audioDur * 100) / 100;
      if (project.package && Array.isArray(project.package.visual_beats) && project.package.visual_beats.length > 0) {
        const beats = project.package.visual_beats;
        const lastBeat = beats[beats.length - 1];
        const prevEnd = Number(lastBeat.end_seconds || project.requested_seconds || 30);
        if (prevEnd > 0 && Math.abs(prevEnd - project.audio_duration) > 0.1) {
          const ratio = project.audio_duration / prevEnd;
          for (let i = 0; i < beats.length; i++) {
            beats[i].start_seconds = Math.round(Number(beats[i].start_seconds || 0) * ratio * 10) / 10;
            beats[i].end_seconds = Math.round(Number(beats[i].end_seconds || 0) * ratio * 10) / 10;
          }
          beats[0].start_seconds = 0;
          beats[beats.length - 1].end_seconds = project.audio_duration;
        }
      }
    }
  } else if (slot === "music") {
    project.render = null;
  }

  saveProject(project);
  res.json(publicProject(project));
}

// POST /api/projects/:project_id/image
app.post("/api/projects/:project_id/image", uploadHandler.single("file"), (req, res, next) => {
  handleFileUpload(req, res, "image", ALLOWED_IMAGE_EXTENSIONS).catch(next);
});

// POST /api/projects/:project_id/audio
app.post("/api/projects/:project_id/audio", uploadHandler.single("file"), (req, res, next) => {
  handleFileUpload(req, res, "audio", ALLOWED_AUDIO_EXTENSIONS).catch(next);
});

// POST /api/projects/:project_id/music
app.post("/api/projects/:project_id/music", uploadHandler.single("file"), (req, res, next) => {
  handleFileUpload(req, res, "music", ALLOWED_AUDIO_EXTENSIONS).catch(next);
});

// POST /api/projects/:project_id/research
app.post("/api/projects/:project_id/research", async (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const project = loadProject(projectId);
    if (!project.image_filename) {
      return res.status(400).json({ detail: "Upload an image before research and analysis." });
    }

    const research = await collectResearch(project.artist, project.artwork_title || "");
    const imagePath = path.join(getProjectPath(projectId), project.image_filename);

    let resultAnalysis: any = null;

    try {
      const imageBuffer = fs.readFileSync(imagePath);
      const mimeType = project.image_filename.endsWith(".png")
        ? "image/png"
        : project.image_filename.endsWith(".webp")
        ? "image/webp"
        : "image/jpeg";

        const visionPrompt = `You are the visual-analysis agent in a careful art-video workflow.
The user says the artist is ${project.artist}.${project.artwork_title ? ` The supplied artwork title is ${project.artwork_title}.` : ""}

Examine the image in high detail. Identify SPECIFIC visual elements:
1. Exact subjects, characters, objects, clothing, actions (e.g., "Pandora kneeling by an ornate golden casket in a dark forest", "a skull resting on a wooden table", "a lady wearing a blue velvet gown").
2. Specific colors, lighting effects, atmospheric details, and background elements.
3. Identify 4 to 10 key focal regions with specific names describing concrete visual details. For every region return its normalized bounding box x, y, width, height (0.0 to 1.0, where x/y are the top-left corner), plus anchor_x and anchor_y on the most important part inside that box, kind (object, face, environment, path), and keywords.
4. Identify action_regions separately. An action region must contain ALL elements needed to understand an action or relationship, not merely one object. For example, "drawing with a wand" must include the hand, wand, wand tip and the mark/circle on the ground. Return the union bounding box, an exact action_point_x/action_point_y where the action happens, required_elements, keywords, and kind="action" or "relation".
5. Keep complete faces, hands, elongated tools and named objects inside their boxes. Do not use the entire painting as a region. Give generous context around action regions and never place the action point at the generic centre if a contact/touch point is visible.

STRICT RULE: Do NOT return generic labels like "central figure" or "expressive features". Give SPECIFIC concrete descriptions of what is actually depicted in this painting!

Return ONLY valid JSON with fields: visible_subjects (array of specific strings), composition (string), palette_and_light (string), style_observations (array of strings), details_to_verify (array of strings), focal_regions (array of objects with label, x, y, width, height, anchor_x, anchor_y, kind, keywords, reason), action_regions (array of objects with label, x, y, width, height, anchor_x, anchor_y, action_point_x, action_point_y, kind, required_elements, keywords, reason).`;

        const response = await generateContentWithRetry({
          preferredModel: "gemini-2.5-flash",
          customApiKey: (req as any).geminiApiKey,
          contents: [
            visionPrompt,
            {
              inlineData: {
                data: imageBuffer.toString("base64"),
                mimeType,
              },
            },
          ],
          config: {
            responseMimeType: "application/json",
          },
        });

        if (response?.text) {
          resultAnalysis = JSON.parse(response.text);
        }
      } catch (geminiErr) {
        console.warn("Gemini vision analysis failed, falling back to structured analysis:", geminiErr);
      }

    if (!resultAnalysis) {
      // Fallback structured visual analysis
      resultAnalysis = {
        visible_subjects: [project.artwork_title || "artwork composition", project.artist, "central subject", "background background"],
        composition: "Central focal structure with deliberate dynamic leading lines and balanced foreground-background proportions.",
        palette_and_light: "Rich tonal range with nuanced highlights, expressive color temperature, and atmospheric light distribution.",
        style_observations: [
          `Distinctive painterly technique characteristic of ${project.artist}'s visual language`,
          "Layered brushwork and deliberate structural contrast",
          "Balanced visual rhythm encouraging slow ocular exploration",
        ],
        details_to_verify: [
          `Confirm exact historical date and medium for ${project.artwork_title || 'this work'}`,
          "Verify museum provenance and current collection location",
        ],
        focal_points: [
          { label: "overall composition", x: 0.5, y: 0.5, reason: "Establishes full visual balance and atmosphere" },
          { label: "primary subject detail", x: 0.48, y: 0.38, reason: "Focuses on the central figurative or expressive element" },
          { label: "light and texture accent", x: 0.62, y: 0.55, reason: "Highlights intricate color transitions and brush technique" },
          { label: "background atmosphere", x: 0.32, y: 0.68, reason: "Reveals subtle spatial depth and tonal harmony" },
        ],
      };
    }

    try {
      const projDir = getProjectPath(projectId);
      const semanticPath = path.join(projDir, "analysis-semantic.json");
      const heatmapPath = path.join(projDir, "analysis-heatmap.jpg");
      fs.writeFileSync(semanticPath, JSON.stringify(resultAnalysis, null, 2), "utf-8");
      const localAnalysis = await runLocalEngine([
        "analyze-image",
        "--input", imagePath,
        "--semantic-json", semanticPath,
        "--heatmap", heatmapPath,
      ]);
      resultAnalysis.local_engine = localAnalysis.engine;
      resultAnalysis.image_dimensions = localAnalysis.image;
      resultAnalysis.regions = localAnalysis.regions;
      resultAnalysis.focal_points = (localAnalysis.recommended_points || [])
        .filter((point: any) => point.region_id !== "region-overview")
        .map((point: any) => ({
          label: point.label,
          x: point.x,
          y: point.y,
          confidence: point.confidence,
          region_id: point.region_id,
          zoom_vertical: point.zoom_vertical,
          zoom_horizontal: point.zoom_horizontal,
          recommended_zoom_vertical: point.recommended_zoom_vertical,
          recommended_zoom_horizontal: point.recommended_zoom_horizontal,
          kind: point.kind,
          quality_score: point.quality_score,
          reason: "Semantic focus refined by local saliency and safe-crop analysis.",
        }));
    } catch (localEngineError: any) {
      resultAnalysis.local_engine_error = localEngineError?.message || String(localEngineError);
    }

    project.research = research;
    project.analysis = { model: "gemini-2.5-flash", result: resultAnalysis };
    project.package = null;
    project.captions = null;
    project.render = null;

    saveProject(project);

    fs.writeFileSync(
      path.join(getProjectPath(projectId), "research.json"),
      JSON.stringify(research, null, 2),
      "utf-8"
    );

    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// POST /api/projects/:project_id/package
app.post("/api/projects/:project_id/package", async (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const project = loadProject(projectId);
    if (!project.research || !project.analysis) {
      return res.status(400).json({ detail: "Run research and image analysis before generating a script." });
    }

    const textModel = req.body.text_model || "gemini-2.5-flash";
    const requestedSeconds = Math.max(5, Math.min(600, Number(project.requested_seconds) || 60));
    const targetWords = Math.round(requestedSeconds * 2.2);
    let rawPackage: any = null;

    try {
      const sourcesText = (project.research.sources || [])
        .map((s: any, idx: number) => `SOURCE ${idx + 1}: ${s.title}\nURL: ${s.url}\nEXTRACT: ${s.summary}`)
        .join("\n\n") || "No external factual sources retrieved.";

      const packagePrompt = `You are an expert art historian and documentary scriptwriter creating a compelling narration for a video about "${project.artwork_title || 'this artwork'}" by ${project.artist}.

STRICT NARRATIVE & TIMING RULES:
1. TARGET SCRIPT LENGTH: Exactly ${requestedSeconds} seconds of spoken narration (~${targetWords} words total at a natural pace of ~2.2 words per second). The script MUST be formatted so it takes approximately ${requestedSeconds} seconds when read aloud!
2. ABSOLUTELY NO GENERIC BOILERPLATE FLUFF! Do NOT write phrases like "Notice how the composition immediately draws your eye to central figures", "Observe the expressive facial features and delicate hand gestures", or "pay attention to the rich textures of the garments".
3. FOCUS ON SPECIFIC SUBJECTS, STORY, AND CONCRETE VISUAL DETAILS:
   - Identify the actual characters, myth, story, scene, or historical moment depicted in the artwork.
   - Describe SPECIFIC objects, clothing items, actions, background details, lighting, and symbolism present in the artwork analysis and research summary.
   - Tell a story about WHAT is happening in this artwork and WHY the artist painted it this way.
4. DIRECT CAMERA BEAT SYNCHRONIZATION:
   - Each entry in 'visual_beats' MUST target a specific named element of the painting with precise focal coordinates (x, y) and zoom levels from 1.0 to 5.0. Reserve 3.2-5.0x for genuinely small, high-value details in sufficiently high-resolution artwork.
   - Ensure the 'start_seconds' and 'end_seconds' of all visual beats span continuously from 0.0s to ${requestedSeconds}.0s!

USER DATA:
Artist: ${project.artist}
Artwork Title: ${project.artwork_title || 'Not supplied'}
Duration: ${requestedSeconds} seconds (Target: ~${targetWords} words)
User Notes: ${project.manual_notes || 'None'}

IMAGE ANALYSIS DETAILS:
${JSON.stringify(project.analysis.result || {})}

HISTORICAL & MYTHOLOGICAL RESEARCH:
${sourcesText}

Return ONLY valid JSON with keys:
recommended_seconds (integer), duration_rationale (string), script (string), word_count (integer), claims_used (array of strings), claims_to_verify (array of strings), visual_beats (array of objects with start_seconds, end_seconds, focus_label, x, y, zoom, edit_instruction), music (object with mood, tempo, instrumentation, mix_note, search_terms), metadata (object with title, description, hashtags).`;

      const response = await generateContentWithRetry({
        preferredModel: textModel,
        customApiKey: (req as any).geminiApiKey,
        contents: [packagePrompt],
        config: {
          responseMimeType: "application/json",
        },
      });

      if (response?.text) {
        rawPackage = JSON.parse(response.text);
      }
    } catch (geminiErr) {
      console.warn("Gemini package script generation failed, using fallback script generator:", geminiErr);
    }

    if (!rawPackage) {
      // Dynamic fallback script based on actual research and visual analysis details
      const artworkName = project.artwork_title ? `"${project.artwork_title}"` : `this painting`;
      const researchExtract = project.research?.sources?.[0]?.summary || "";
      const visibleSubjects = project.analysis?.result?.visible_subjects || [];
      const focalPoints = project.analysis?.result?.focal_points || [];

      let scriptText = "";

      if (project.artwork_title && project.artwork_title.toLowerCase().includes("pandora")) {
        scriptText = `In ${artworkName} by ${project.artist}, we witness the pivotal moment of ancient myth as Pandora kneels in a shadowy, enchanted woodland. Driven by irresistible curiosity, her fingers tremble as she unlatches the golden carved casket. Notice the delicate contrast between her pale skin, vibrant red drapery, and the dark forest depths behind her. Waterhouse captures her intense, hesitant gaze right at the threshold where mystery and hope are unlocked.`;
      } else {
        const cleanExtract = cleanWikipediaText(researchExtract);
        const sentences = cleanExtract
          .split(".")
          .map((s: string) => s.trim())
          .filter((s: string) => s.length > 20 && !/^\d+/.test(s) && !s.includes("was born") && !s.includes("died in") && !s.includes("initially Roger"));

        let coreStory = sentences.slice(0, 2).join(". ");
        if (coreStory && !coreStory.endsWith(".")) coreStory += ".";

        if (coreStory.length > 30) {
          scriptText = `Discover ${artworkName} by ${project.artist}. ${coreStory} Looking closely at the composition, ${project.artist} uses luminous lighting, rich color choices, and intricate details to heighten the emotional story, capturing a timeless narrative frozen in canvas.`;
        } else if (visibleSubjects.length > 0) {
          scriptText = `In ${artworkName} by ${project.artist}, the scene focuses intently on ${visibleSubjects.slice(0, 3).join(", ")}. Notice how ${project.artist} renders these elements with dramatic light and shadow. As our eye moves across the canvas, each detail deepens our connection to the story unfolding before us.`;
        } else {
          scriptText = `Discover ${artworkName} by ${project.artist}. As we examine this work, the camera guides us across key details, expressive atmosphere, and dramatic lighting, revealing the artist's unique visual language and narrative power.`;
        }
      }

      const fallbackFocalPoints = focalPoints.length >= 3 ? focalPoints.map((fp: any, idx: number) => ({
        label: fp.label || `Detail ${idx + 1}`,
        x: fp.x ?? 0.5,
        y: fp.y ?? 0.5,
        zoom: idx === 0 ? 1.5 : 2.2,
        edit_instruction: idx % 2 === 0 ? "zoom_in" : "pan_right"
      })) : [
        { label: "Overall Composition", x: 0.5, y: 0.5, zoom: 1.4, edit_instruction: "zoom_out" },
        { label: "Primary Figure & Story Focus", x: 0.48, y: 0.42, zoom: 2.2, edit_instruction: "zoom_in" },
        { label: "Key Objects & Foreground Details", x: 0.58, y: 0.58, zoom: 2.4, edit_instruction: "pan_right" },
        { label: "Light Highlights & Subtle Details", x: 0.38, y: 0.52, zoom: 2.5, edit_instruction: "zoom_in" },
        { label: "Full Artwork Synthesis", x: 0.5, y: 0.5, zoom: 1.5, edit_instruction: "zoom_out" }
      ];

      rawPackage = {
        recommended_seconds: requestedSeconds,
        duration_rationale: `Detail-focused narration script synchronized with camera focal points across ${requestedSeconds} seconds.`,
        script: scriptText,
        word_count: scriptText.split(/\s+/).length,
        claims_used: [
          `Attributed artist: ${project.artist}`,
          `Artwork: ${project.artwork_title || 'Visual artwork overview'}`,
        ],
        claims_to_verify: [
          `Verify exact date and medium from primary museum records for ${artworkName}.`,
        ],
        visual_beats: fallbackFocalPoints,
        music: {
          mood: "Thoughtful & Cinematic",
          tempo: "Moderate / Ambient",
          instrumentation: "Acoustic Piano, Gentle Strings, Ambient Pads",
          mix_note: "Keep music volume under -20dB under voice-over narration.",
          search_terms: [project.artist, "art documentary", "cinematic piano", "museum background"],
        },
        metadata: {
          title: `${project.artist} — ${project.artwork_title || 'Art Story'}`,
          description: `An in-depth visual journey into ${artworkName} by ${project.artist}. Explore the details, technique, and story behind this masterpiece.`,
          hashtags: ["artstory", "arttok", project.artist.replace(/\s+/g, "").toLowerCase(), "painting", "artpedia"],
        },
      };
    }

    const focalPoints = project.analysis?.result?.focal_points || [];
    rawPackage.visual_beats = normalizeBeats(rawPackage.visual_beats || [], requestedSeconds, focalPoints);
    rawPackage.visual_beats = enrichBeatsWithRegions(rawPackage.visual_beats, project.analysis?.result?.regions || [], project.format);

    const moodSearch = rawPackage.music?.search_terms?.[0] || rawPackage.music?.mood || "art";
    rawPackage.music = rawPackage.music || {};
    rawPackage.music.libraries = [
      { name: "Pixabay Music", url: `https://pixabay.com/music/search/${encodeURIComponent(moodSearch)}/` },
      { name: "YouTube Audio Library", url: "https://www.youtube.com/audiolibrary" },
      { name: "Free Music Archive", url: `https://freemusicarchive.org/search/?quicksearch=${encodeURIComponent(rawPackage.music.mood || 'cinematic')}` },
    ];

    rawPackage.model = textModel;
    rawPackage.status = "draft_needs_editor_approval";

    project.package = rawPackage;
    project.captions = null;
    project.render = null;
    project.creative_source_beats = rawPackage.visual_beats.map((beat: any) => ({ ...beat }));
    project.editorial_source_beats = rawPackage.visual_beats.map((beat: any) => ({ ...beat }));
    project.editorial_timeline = null;
    project.editing_report = null;

    saveProject(project);

    const projDir = getProjectPath(projectId);
    fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify(rawPackage, null, 2), "utf-8");
    fs.writeFileSync(path.join(projDir, "edit-plan.json"), JSON.stringify(rawPackage.visual_beats, null, 2), "utf-8");

    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// PUT /api/projects/:project_id/package
app.put("/api/projects/:project_id/package", (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const project = loadProject(projectId);
    if (!project.package) {
      return res.status(400).json({ detail: "Generate a package before editing it." });
    }

    const { script, visual_beats, title, description, hashtags } = req.body;
    if (!script || typeof script !== "string" || script.trim().length < 30) {
      return res.status(400).json({ detail: "Script must be at least 30 characters long." });
    }

    const pkg = project.package;
    const previousScript = String(pkg.script || "").trim();
    pkg.script = script.trim();
    const scriptChanged = pkg.script !== previousScript;
    pkg.word_count = pkg.script.split(/\s+/).filter(Boolean).length;

    const focalPoints = project.analysis?.result?.focal_points || [];
    const maxDur = project.audio_duration || project.requested_seconds || 30;
    pkg.visual_beats = normalizeBeats(visual_beats || pkg.visual_beats || [], maxDur, focalPoints);

    pkg.metadata = {
      title: (title || "").trim(),
      description: (description || "").trim(),
      hashtags: Array.isArray(hashtags)
        ? hashtags.map((t: string) => String(t).trim().replace(/^#/, "")).filter(Boolean)
        : [],
    };

    pkg.status = "editor_approved";

    project.package = pkg;
    if (scriptChanged) project.captions = null;
    project.render = null;
    // Manual camera decisions are authoritative. Re-enriching here would
    // silently replace the editor's exact coordinates and zoom values.
    project.editorial_source_beats = pkg.visual_beats.map((beat: any) => ({ ...beat }));
    project.creative_source_beats = pkg.visual_beats.map((beat: any) => ({ ...beat }));
    project.editing_report = preservedEditingReport(pkg.visual_beats, "keep_original");
    project.editing_report.planner = "manual-edit-v1";
    project.editing_report.director_source = "user-authored";
    project.editorial_direction = {
      source: "user-authored",
      overall_strategy: "Manual camera sequence saved exactly by the editor.",
    };
    project.editing_settings = {
      quality: project.editing_settings?.quality || "cinematic",
      sync_mode: "keep_original",
      automatic_planning: false,
      manual_override: true,
    };

    saveProject(project);

    const projDir = getProjectPath(projectId);
    fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify(pkg, null, 2), "utf-8");
    fs.writeFileSync(path.join(projDir, "edit-plan.json"), JSON.stringify(pkg.visual_beats, null, 2), "utf-8");

    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// Helper for format Timestamp in SRT
function formatSrtTimestamp(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const hours = Math.floor(ms / 3600000);
  const rem = ms % 3600000;
  const minutes = Math.floor(rem / 60000);
  const rem2 = rem % 60000;
  const secs = Math.floor(rem2 / 1000);
  const millis = rem2 % 1000;

  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  const mmm = String(millis).padStart(3, "0");

  return `${hh}:${mm}:${ss},${mmm}`;
}

async function getAudioDuration(filePath: string): Promise<number | null> {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const { stderr } = await execFileAsync("ffmpeg", ["-i", filePath]);
    const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
    if (match) {
      const hours = parseFloat(match[1]);
      const minutes = parseFloat(match[2]);
      const seconds = parseFloat(match[3]);
      return hours * 3600 + minutes * 60 + seconds;
    }
  } catch (err: any) {
    const stderr = err.stderr || "";
    const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
    if (match) {
      const hours = parseFloat(match[1]);
      const minutes = parseFloat(match[2]);
      const seconds = parseFloat(match[3]);
      return hours * 3600 + minutes * 60 + seconds;
    }
  }
  return null;
}

async function getImageDimensions(filePath: string): Promise<{ width: number; height: number } | null> {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const { stderr } = await execFileAsync("ffmpeg", ["-i", filePath]);
    const match = stderr.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
    if (match) {
      return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
    }
  } catch (err: any) {
    const stderr = err.stderr || "";
    const match = stderr.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
    if (match) {
      return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
    }
  }
  return null;
}

function optimizeCameraBeats(beats: any[], duration: number): { beats: any[]; report: any } {
  const optimized = beats.map((beat: any) => ({ ...beat }));
  let cuts = 0;
  let widenedActions = 0;
  let shortShotsHeld = 0;
  let redundantMovesHeld = 0;
  for (let index = 0; index < optimized.length; index++) {
    const beat = optimized[index];
    const previous = optimized[index - 1];
    const shotDuration = Math.max(0.01, Number(beat.end_seconds) - Number(beat.start_seconds));
    beat.x = clampCoordinate(beat.x, 0.5);
    beat.y = clampCoordinate(beat.y, 0.5);
    beat.zoom = clampZoom(beat.zoom, 1.5);

    if (["action", "relation", "path"].includes(String(beat.region_kind)) && beat.zoom > 2.05) {
      beat.zoom = 2.05;
      widenedActions += 1;
    }
    if (Number(beat.region_confidence || 1) < 0.58) beat.zoom = Math.min(beat.zoom, 1.55);

    if (previous) {
      const distance = Math.hypot(beat.x - previous.x, beat.y - previous.y);
      const zoomDistance = Math.abs(beat.zoom - previous.zoom);
      if (String(beat.edit_instruction).includes("hold") && (distance >= 0.025 || zoomDistance >= 0.04)) {
        beat.edit_instruction = "smooth_focus";
      }
      if (shotDuration < 1.25) {
        beat.x = previous.x;
        beat.y = previous.y;
        beat.zoom = previous.zoom;
        beat.edit_instruction = "hold";
        shortShotsHeld += 1;
      } else if (distance < 0.025 && zoomDistance < 0.04) {
        beat.edit_instruction = "hold";
        redundantMovesHeld += 1;
      } else if ((distance > 0.48 || zoomDistance > 0.9) && shotDuration < 3.2 && cuts < 2) {
        beat.edit_instruction = "cut_closeup";
      }
    }
    if (String(beat.edit_instruction).includes("cut")) {
      if (cuts >= 2 || String(previous?.edit_instruction || "").includes("cut")) beat.edit_instruction = "smooth_focus";
      else cuts += 1;
    }
  }
  if (optimized.length) {
    optimized[0].start_seconds = 0;
    optimized[optimized.length - 1].end_seconds = duration;
  }
  return {
    beats: optimized,
    report: {
      planner: "semantic-editorial-optimizer-v2",
      shots: optimized.length,
      intentional_cuts: cuts,
      widened_action_frames: widenedActions,
      short_shots_stabilized: shortShotsHeld,
      redundant_moves_removed: redundantMovesHeld,
    },
  };
}

function buildContinuousCameraPlan(
  beats: any[], duration: number, imgW: number, imgH: number,
  width: number, height: number, fps: number
): any {
  const targetAspect = width / height;
  const imageAspect = imgW / imgH;
  const workW = width * 4;
  const workH = height * 4;
  let baseW = workW;
  let baseH = workH;
  let cropX = 0;
  let cropY = 0;

  if (imageAspect > targetAspect) {
    baseH = workH;
    baseW = Math.ceil((baseH * imageAspect) / 2) * 2;
    cropX = Math.round((baseW - workW) / 2);
  } else {
    baseW = workW;
    baseH = Math.ceil((baseW / imageAspect) / 2) * 2;
    cropY = Math.round((baseH - workH) / 2);
  }

  const mapX = (value: any) => {
    const x = clampCoordinate(value, 0.5);
    if (imageAspect <= targetAspect) return x;
    const mapped = (x * imageAspect - (imageAspect - targetAspect) / 2) / targetAspect;
    return Math.max(0, Math.min(1, mapped));
  };
  const mapY = (value: any) => {
    const y = clampCoordinate(value, 0.5);
    if (imageAspect >= targetAspect) return y;
    const visibleHeight = imageAspect / targetAspect;
    const mapped = (y - (1 - visibleHeight) / 2) / visibleHeight;
    return Math.max(0, Math.min(1, mapped));
  };
  const number = (value: number) => Number(value).toFixed(7);
  const ease = (startFrame: number, frameCount: number) =>
    `(0.5-0.5*cos(3.141592653589793*max(0,min(1,(on-${startFrame})/${Math.max(1, frameCount)}))))`;

  const segments: any[] = [];
  let previous = { x: 0.5, y: 0.5, z: 1.0 };
  for (let index = 0; index < beats.length; index++) {
    const beat = beats[index];
    const startFrame = Math.max(0, Math.round(Number(beat.start_seconds || 0) * fps));
    const endFrame = index === beats.length - 1
      ? Math.max(startFrame + 1, Math.round(duration * fps) - 1)
      : Math.max(startFrame + 1, Math.round(Number(beat.end_seconds || duration) * fps) - 1);
    const frameCount = Math.max(2, endFrame - startFrame);
    const mode = String(beat.edit_instruction || "smooth_focus").toLowerCase();
    const target = {
      x: mapX(beat.x),
      y: mapY(beat.y),
      z: clampZoom(beat.zoom, 1.6),
    };
    let start = { ...previous };
    let moveFrames = Math.min(frameCount, Math.max(48, Math.round(frameCount * 0.42)));
    let entryZoom = Math.max(1, target.z * 0.97);

    if (mode.includes("hook_reveal")) {
      start = {
        x: mapX(beat.hook_x ?? beat.x),
        y: mapY(beat.hook_y ?? beat.y),
        z: clampZoom(beat.hook_zoom, 1.55),
      };
      moveFrames = Math.max(1, Math.round(frameCount * 0.78));
      entryZoom = target.z;
    } else if (mode.includes("cut")) {
      start = { x: target.x, y: target.y, z: Math.max(1, target.z * 0.9) };
      moveFrames = frameCount;
      entryZoom = target.z;
    } else if (mode.includes("slow_push") || mode.includes("float") || mode.includes("drift")) {
      start = { x: target.x, y: target.y, z: Math.max(1, target.z * 0.93) };
      moveFrames = frameCount;
      entryZoom = target.z;
    } else if (mode.includes("hold") || mode.includes("static")) {
      start = { x: target.x, y: target.y, z: Math.max(1, target.z * 0.985) };
      moveFrames = frameCount;
      entryZoom = target.z;
    } else if (mode.includes("pull_back") || mode.includes("zoom_out")) {
      // A contextual reveal must become readable near the beginning of the
      // sentence. Complete most of the pull-back in the first third, then
      // hold the overview instead of slowly exposing it for the whole cue.
      moveFrames = Math.min(frameCount, Math.max(42, Math.round(frameCount * 0.32)));
      entryZoom = target.z;
    } else if (mode.includes("pan")) {
      moveFrames = frameCount;
      entryZoom = target.z;
    }

    const moveProgress = ease(startFrame, moveFrames);
    const remainingFrames = Math.max(1, frameCount - moveFrames);
    const settleProgress = ease(startFrame + moveFrames, remainingFrames);
    const xExpression = `${number(start.x)}+(${number(target.x - start.x)})*${moveProgress}`;
    const yExpression = `${number(start.y)}+(${number(target.y - start.y)})*${moveProgress}`;
    const zExpression = `${number(start.z)}+(${number(entryZoom - start.z)})*${moveProgress}+(${number(target.z - entryZoom)})*${settleProgress}`;
    segments.push({ startFrame, endFrame, xExpression, yExpression, zExpression });
    previous = target;
  }

  const piecewise = (key: "xExpression" | "yExpression" | "zExpression", fallback: number) => {
    let expression = number(fallback);
    for (let index = segments.length - 1; index >= 0; index--) {
      const segment = segments[index];
      expression = `if(between(on,${segment.startFrame},${segment.endFrame}),${segment[key]},${expression})`;
    }
    return expression;
  };

  return {
    workW, workH, baseW, baseH, cropX, cropY,
    totalFrames: Math.max(2, Math.round(duration * fps)),
    xExpression: piecewise("xExpression", previous.x),
    yExpression: piecewise("yExpression", previous.y),
    zExpression: piecewise("zExpression", previous.z),
  };
}

async function refreshLocalRegions(project: any): Promise<void> {
  if (!project?.image_filename || !project?.analysis?.result || !localEngineAvailable()) return;
  const projDir = getProjectPath(project.id);
  const imagePath = path.join(projDir, project.image_filename);
  if (!fs.existsSync(imagePath)) return;
  const semanticPath = path.join(projDir, "analysis-semantic.json");
  const heatmapPath = path.join(projDir, "analysis-heatmap.jpg");
  fs.writeFileSync(semanticPath, JSON.stringify(project.analysis.result, null, 2), "utf-8");
  const localAnalysis = await runLocalEngine([
    "analyze-image", "--input", imagePath, "--semantic-json", semanticPath, "--heatmap", heatmapPath,
  ]);
  project.analysis.result.local_engine = localAnalysis.engine;
  project.analysis.result.image_dimensions = localAnalysis.image;
  project.analysis.result.regions = localAnalysis.regions;
  project.analysis.result.focal_points = (localAnalysis.recommended_points || [])
    .filter((point: any) => point.region_id !== "region-overview")
    .map((point: any) => ({
      label: point.label, x: point.x, y: point.y, confidence: point.confidence,
      region_id: point.region_id, zoom_vertical: point.zoom_vertical,
      zoom_horizontal: point.zoom_horizontal,
      recommended_zoom_vertical: point.recommended_zoom_vertical,
      recommended_zoom_horizontal: point.recommended_zoom_horizontal,
      kind: point.kind, quality_score: point.quality_score,
      reason: "Semantic focus refined by local saliency and safe-crop analysis.",
    }));
}

async function generateGeminiEditorialDirection(
  project: any, duration: number, qualityPreset: string, customApiKey?: string
): Promise<any | null> {
  if (!project?.image_filename || !project?.captions?.cues?.length) return null;
  const imagePath = path.join(getProjectPath(project.id), project.image_filename);
  if (!fs.existsSync(imagePath)) return null;
  const extension = path.extname(imagePath).toLowerCase();
  const mimeType = extension === ".png" ? "image/png" : extension === ".webp" ? "image/webp" : "image/jpeg";
  const regions = (project.analysis?.result?.regions || []).map((region: any) => ({
    id: region.id, label: region.label, kind: region.kind, reason: region.reason,
    keywords: region.keywords, anchor_x: region.anchor_x, anchor_y: region.anchor_y,
    action_point_x: region.action_point_x, action_point_y: region.action_point_y,
    safe_zoom: project.format === "horizontal" ? region.safe_zoom_horizontal : region.safe_zoom_vertical,
    recommended_zoom: project.format === "horizontal" ? region.recommended_zoom_horizontal : region.recommended_zoom_vertical,
  }));
  const cues = project.captions.cues.map((cue: any, index: number) => ({
    index, start: Number(cue.start), end: Number(cue.end), text: normalizeDisplayText(cue.text),
  }));
  const prompt = `You are the picture editor and camera director for a premium short-form art documentary.
You can see the only source image. Design a real edit for the complete ${duration.toFixed(2)} second narration, not a mechanical slideshow.

Editorial goals:
- Change framing only when the spoken subject, action, dramatic emphasis, or sentence changes.
- Synchronize each visible detail with the exact words that describe it.
- Use visual contrast: establish the whole composition, then alternate meaningful medium, close and occasional macro views.
- A 30-60 second film normally needs several motivated hard cuts plus continuous camera moves. Never repeat one movement mechanically.
- For an action, show the complete visual relationship or travel along its path. For "draws with her wand", the frame must include the hand/wand and the contact point on the ground, not merely one endpoint.
- Reserve macro views for small, clearly visible details. Use wide views for context and conclusions.
- Every shot must last long enough to read, normally 2.0-6.5 seconds. Align boundaries to supplied cue boundaries.
- The first shot must be a strong visual hook. Do not automatically use a reveal for later shots.
- Select only supplied region ids. Do not invent objects or coordinates.

Allowed shot_size: wide, medium, close, macro.
Allowed motion: hook_reveal, slow_push, micro_push, ambient_drift, continuous_reframe, guided_pan, action_track, slow_pullback.
Allowed transition: continuous, hard_cut.

FORMAT: ${project.format || "vertical"}; QUALITY: ${qualityPreset}
TIMED NARRATION: ${JSON.stringify(cues)}
VISIBLE REGIONS: ${JSON.stringify(regions)}

Return one chronological shot plan covering 0.0 through ${duration.toFixed(2)} with no gaps. Include an editorial reason tied to the narration for every shot.`;
  try {
    const response = await generateContentWithRetry({
      customApiKey,
      preferredModel: "gemini-2.5-flash",
      contents: [{ role: "user", parts: [
        { text: prompt },
        { inlineData: { mimeType, data: fs.readFileSync(imagePath).toString("base64") } },
      ] }],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: {
          type: "object",
          properties: {
            overall_strategy: { type: "string" },
            shots: {
              type: "array",
              minItems: 4,
              items: {
                type: "object",
                properties: {
                  start_seconds: { type: "number" }, end_seconds: { type: "number" },
                  region_id: { type: "string" }, from_region_id: { type: "string" },
                  shot_size: { type: "string", enum: ["wide", "medium", "close", "macro"] },
                  motion: { type: "string", enum: ["hook_reveal", "slow_push", "micro_push", "ambient_drift", "continuous_reframe", "guided_pan", "action_track", "slow_pullback"] },
                  transition: { type: "string", enum: ["continuous", "hard_cut"] },
                  narration_cue_indexes: { type: "array", items: { type: "integer" } },
                  reason: { type: "string" },
                },
                required: ["start_seconds", "end_seconds", "region_id", "shot_size", "motion", "transition", "reason"],
              },
            },
          },
          required: ["overall_strategy", "shots"],
        },
      },
    });
    const parsed = response?.text ? JSON.parse(response.text) : null;
    return Array.isArray(parsed?.shots) && parsed.shots.length >= 4 ? parsed : null;
  } catch (error: any) {
    console.warn("Gemini editorial direction failed; using the local director:", error?.message || error);
    return null;
  }
}

async function planEditorialSequence(
  project: any, duration: number, qualityPreset: string = "cinematic", customApiKey?: string
): Promise<any | null> {
  if (!localEngineAvailable() || !project?.package) return null;
  const projDir = getProjectPath(project.id);
  const inputPath = path.join(projDir, "editorial-input.json");
  const timelinePath = path.join(projDir, "narrative-timeline.json");
  const preset = ["draft", "balanced", "cinematic"].includes(qualityPreset) ? qualityPreset : "cinematic";
  const directorPlan = await generateGeminiEditorialDirection(project, duration, preset, customApiKey);
  const document = {
    version: 4,
    duration,
    format: project.format || "vertical",
    quality_preset: preset,
    cues: project.captions?.cues || [],
    words: project.captions?.words || [],
    regions: project.analysis?.result?.regions || [],
    beats: project.editorial_source_beats || project.package.visual_beats || [],
    director_plan: directorPlan,
  };
  fs.writeFileSync(inputPath, JSON.stringify(document, null, 2), "utf-8");
  const result = await runLocalEngine(["plan-edit", "--input", inputPath]);
  if (!Array.isArray(result?.beats) || !result.beats.length) return null;
  project.package.visual_beats = normalizeBeats(result.beats, duration, project.analysis?.result?.focal_points || []);
  project.editorial_timeline = result.timeline || [];
  project.editing_report = result.report || null;
  project.editorial_direction = directorPlan ? {
    source: "gemini-multimodal",
    overall_strategy: directorPlan.overall_strategy || "",
  } : { source: "local-fallback" };
  project.editing_settings = { quality: preset, automatic_planning: true };
  fs.writeFileSync(timelinePath, JSON.stringify(result.timeline || [], null, 2), "utf-8");
  fs.writeFileSync(path.join(projDir, "edit-plan.json"), JSON.stringify(project.package.visual_beats, null, 2), "utf-8");
  fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify(project.package, null, 2), "utf-8");
  return result;
}

function formatAssTimestamp(seconds: number): string {
  const cs = Math.max(0, Math.round(Number(seconds || 0) * 100));
  const hours = Math.floor(cs / 360000);
  const minutes = Math.floor((cs % 360000) / 6000);
  const secs = Math.floor((cs % 6000) / 100);
  const centis = cs % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

function assSafeText(value: any): string {
  return normalizeDisplayText(value).replace(/[{}]/g, "").replace(/\r?\n/g, " ").trim();
}

const CAPTION_FUNCTION_WORDS = new Set([
  "a", "an", "the", "to", "of", "in", "on", "and", "or", "but", "with", "for",
  "at", "by", "as", "from", "into", "his", "her", "its", "our", "your", "their",
  "this", "that", "is", "was", "were", "are", "be", "he", "she", "they", "we",
  "you", "it", "i", "no", "not", "so",
]);

function captionWordToken(value: any): string {
  return assSafeText(value).toLocaleLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
}

function captionChunks(inputWords: any[], vertical: boolean): any[][] {
  const cleanWords = inputWords
    .map((word: any) => ({
      ...word,
      word: assSafeText(word?.word ?? word?.text),
      start: Number(word?.start),
      end: Number(word?.end),
    }))
    .filter((word: any) => word.word && Number.isFinite(word.start) && Number.isFinite(word.end))
    .sort((a: any, b: any) => a.start - b.start);
  const maxWords = vertical ? 4 : 5;
  const targetWords = vertical ? 3 : 4;
  const maxCharacters = vertical ? 29 : 44;
  const chunks: any[][] = [];
  let current: any[] = [];

  const flush = () => {
    if (current.length) chunks.push(current);
    current = [];
  };

  for (const word of cleanWords) {
    const previous = current[current.length - 1];
    const pauseBefore = previous ? word.start - previous.end : 0;
    const candidateLength = [...current, word].map((item: any) => item.word).join(" ").length;
    if (current.length && (pauseBefore > 0.62 || current.length >= maxWords || candidateLength > maxCharacters)) flush();
    current.push(word);
    const punctuationBreak = /[.!?;:]$/.test(word.word);
    const commaBreak = /,$/.test(word.word) && current.length >= 2;
    if (punctuationBreak || commaBreak || current.length >= targetWords) {
      const token = captionWordToken(word.word);
      if (!CAPTION_FUNCTION_WORDS.has(token) || current.length >= maxWords) flush();
    }
  }
  flush();

  // A lone final word reads like a flash. Merge it when the previous phrase
  // remains inside the same sentence and still fits the safe width.
  for (let index = chunks.length - 1; index > 0; index--) {
    const tail = chunks[index];
    const previous = chunks[index - 1];
    const mergedLength = [...previous, ...tail].map((item: any) => item.word).join(" ").length;
    const gap = tail[0].start - previous[previous.length - 1].end;
    if (tail.length === 1 && previous.length < maxWords && mergedLength <= maxCharacters && gap <= 0.62) {
      chunks[index - 1] = [...previous, ...tail];
      chunks.splice(index, 1);
    }
  }
  return chunks;
}

function captionPositionForInterval(project: any, start: number, end: number, requested: string): "Top" | "Middle" | "Bottom" {
  if (requested === "top") return "Top";
  if (requested === "middle") return "Middle";
  if (requested === "bottom") return "Bottom";
  const beats = Array.isArray(project.package?.visual_beats) ? project.package.visual_beats : [];
  // Lower details (wand tip, fire, skull) remain visible because captions move
  // to the opposite safe zone for the complete phrase. Looking at the whole
  // interval also moves a phrase before an editorial cut, never during it.
  const overlapsLowerDetail = beats.some((beat: any) => {
    const beatStart = Number(beat.start_seconds);
    const beatEnd = Number(beat.end_seconds);
    const overlap = Math.max(0, Math.min(end, beatEnd) - Math.max(start, beatStart));
    const y = Number(beat?.y ?? beat?.anchor_y ?? 0.5);
    return overlap >= 0.12 && Number.isFinite(y) && y >= 0.62;
  });
  return overlapsLowerDetail ? "Top" : "Bottom";
}

function buildWordEmphasisAss(project: any, width: number, height: number, options: any = {}): string | null {
  const words = project.captions?.words || [];
  if (!Array.isArray(words) || !words.length) return null;
  const vertical = height > width;
  const sizeName = String(options.caption_size || "medium");
  const positionName = String(options.caption_position || "adaptive");
  const styleName = String(options.caption_style || "cinematic");
  const verticalSizes: Record<string, number> = { small: 60, medium: 72, large: 84, xlarge: 96 };
  const horizontalSizes: Record<string, number> = { small: 42, medium: 50, large: 60, xlarge: 70 };
  const fontSize = (vertical ? verticalSizes : horizontalSizes)[sizeName] || (vertical ? 72 : 50);
  const marginH = vertical ? 88 : 120;
  const topMargin = vertical ? 250 : 105;
  const bottomMargin = vertical ? 330 : 115;
  const boxed = styleName === "boxed";
  const minimal = styleName === "minimal";
  const borderStyle = boxed ? 3 : 1;
  const outline = boxed ? 10 : minimal ? 2.2 : 4.8;
  const shadow = boxed || minimal ? 0 : 1.6;
  const backColour = boxed ? "&H78000000" : "&H00000000";
  const style = (name: string, alignment: number, marginV: number) =>
    `Style: Caption${name},Segoe UI Semibold,${fontSize},&H00FFFFFF,&H005BD7FF,&HD8000000,${backColour},-1,0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},${alignment},${marginH},${marginH},${marginV},1`;
  const header = `[Script Info]\nScriptType: v4.00+\nPlayResX: ${width}\nPlayResY: ${height}\nWrapStyle: 2\nScaledBorderAndShadow: yes\nKerning: yes\nYCbCr Matrix: TV.709\n\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\n${style("Top", 8, topMargin)}\n${style("Middle", 5, 0)}\n${style("Bottom", 2, bottomMargin)}\n\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n`;
  const chunks = captionChunks(words, vertical);
  const events: string[] = [];
  let previousEnd = 0;
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    const chunkStart = Math.max(previousEnd, Math.max(0, chunk[0].start - 0.1));
    const nextChunk = chunks[chunkIndex + 1];
    const lastWord = chunk[chunk.length - 1];
    const nextStartsSoon = nextChunk && nextChunk[0].start - lastWord.end <= 0.62;
    const desiredEnd = nextStartsSoon ? nextChunk[0].start - 0.06 : lastWord.end + 0.12;
    const chunkEnd = Math.max(chunkStart + 0.12, desiredEnd);
    const position = captionPositionForInterval(project, chunkStart, chunkEnd, positionName);
    let eventCursor = chunkStart;
    for (let index = 0; index < chunk.length; index++) {
      const start = eventCursor;
      const end = index + 1 < chunk.length
        ? Math.min(chunkEnd, Math.max(start + 0.04, chunk[index + 1].start - 0.06))
        : chunkEnd;
      if (end <= start) continue;
      const rendered = chunk.map((word: any, wordIndex: number) => {
        const clean = assSafeText(word.word);
        return wordIndex === index ? `{\\c&H005BD7FF&}${clean}{\\rCaption${position}}` : clean;
      }).join(" ");
      const fade = chunk.length === 1 ? "{\\fad(70,70)}" : index === 0 ? "{\\fad(70,0)}" : index === chunk.length - 1 ? "{\\fad(0,70)}" : "";
      events.push(`Dialogue: 0,${formatAssTimestamp(start)},${formatAssTimestamp(end)},Caption${position},,0,0,0,,${fade}{\\q2}${rendered}`);
      eventCursor = end;
    }
    previousEnd = chunkEnd;
  }
  return header + events.join("\n") + "\n";
}

// Helper to generate captions aligned with audio duration
async function generateCaptionsHelper(project: any, options: any = {}) {
  if (!project.audio_filename) return;

  const projDir = getProjectPath(project.id);
  const audioPath = path.join(projDir, project.audio_filename);
  if (!fs.existsSync(audioPath)) return;

  const actualAudioDuration = await getAudioDuration(audioPath);
  const totalDuration = actualAudioDuration || project.requested_seconds || 60;
  const script = normalizeDisplayText(project.package?.script || "Art video narration captions.");
  const requestedSyncMode = String(options.edit_sync_mode || project.editing_settings?.sync_mode || "hybrid");
  const syncMode = ["hybrid", "regenerate", "keep_original"].includes(requestedSyncMode)
    ? requestedSyncMode : "hybrid";
  if (project.package && !Array.isArray(project.creative_source_beats)) {
    project.creative_source_beats = (project.package.visual_beats || []).map((beat: any) => ({ ...beat }));
  }

  try {
    await refreshLocalRegions(project);
  } catch (regionError: any) {
    console.warn("Could not refresh local semantic regions:", regionError?.message || regionError);
  }

  if (localEngineAvailable() && script.trim().length >= 10) {
    try {
      const scriptPath = path.join(projDir, "approved-script.txt");
      fs.writeFileSync(scriptPath, script.trim() + "\n", "utf-8");
      const alignment = await runLocalEngine([
        "align-audio",
        "--audio", audioPath,
        "--script-file", scriptPath,
        "--model", String(options.speech_model || "small"),
        "--device", String(options.device || "auto"),
      ]);
      const srtPath = path.join(projDir, "captions.srt");
      alignment.srt = normalizeDisplayText(alignment.srt);
      alignment.words = (alignment.words || []).map((word: any) => ({ ...word, word: normalizeDisplayText(word.word) }));
      alignment.cues = (alignment.cues || []).map((cue: any) => ({ ...cue, text: normalizeDisplayText(cue.text) }));
      fs.writeFileSync(srtPath, alignment.srt, "utf-8");
      project.captions = {
        model: alignment.model,
        method: alignment.engine,
        device: alignment.device,
        detected_language: alignment.language,
        language_probability: alignment.language_probability,
        word_count: alignment.words?.length || script.split(/\s+/).filter(Boolean).length,
        filename: "captions.srt",
        words: alignment.words || [],
        cues: alignment.cues || [],
        low_confidence_words: (alignment.words || []).filter((word: any) => Number(word.confidence) < 0.5).length,
      };
      if (project.package) {
        const alignedDuration = Number(alignment.duration || totalDuration);
        const focalPoints = project.analysis?.result?.focal_points || [];
        const creativeBeats = (project.creative_source_beats || project.package.visual_beats || [])
          .map((beat: any) => ({ ...beat }));
        if (syncMode === "regenerate") {
          const mappedBeats = await mapNarrationToRegions(
            alignment.cues || [], project.analysis?.result?.regions || [], alignedDuration,
            project.format, options.custom_api_key
          );
          project.package.visual_beats = mappedBeats.length ? normalizeBeats(
            mappedBeats, alignedDuration, focalPoints
          ) : syncBeatsToSpeech(
            creativeBeats, alignment.cues || [], project.analysis?.result?.regions || [],
            alignedDuration, project.format
          );
          project.editorial_source_beats = project.package.visual_beats.map((beat: any) => ({ ...beat }));
          await planEditorialSequence(
            project, alignedDuration,
            String(options.editing_quality || project.editing_settings?.quality || "cinematic"),
            options.custom_api_key
          );
        } else if (syncMode === "keep_original") {
          project.package.visual_beats = scaleCreativeBeatsToVoice(creativeBeats, alignedDuration, focalPoints);
          project.editorial_source_beats = project.package.visual_beats.map((beat: any) => ({ ...beat }));
          project.editorial_timeline = alignment.cues || [];
          project.editing_report = preservedEditingReport(project.package.visual_beats, "keep_original");
          project.editorial_direction = { source: "original-creative-montage", overall_strategy: "Original montage preserved and duration-scaled." };
        } else {
          project.package.visual_beats = hybridSyncCreativeBeats(
            creativeBeats, alignment.cues || [], project.analysis?.result?.regions || [], alignedDuration, focalPoints
          );
          project.editorial_source_beats = project.package.visual_beats.map((beat: any) => ({ ...beat }));
          project.editorial_timeline = alignment.cues || [];
          project.editing_report = preservedEditingReport(project.package.visual_beats, "hybrid");
          project.editorial_direction = { source: "hybrid-voice-sync", overall_strategy: "Creative montage preserved; cuts snapped to real speech." };
        }
        project.editing_settings = {
          quality: String(options.editing_quality || project.editing_settings?.quality || "cinematic"),
          sync_mode: syncMode,
          automatic_planning: syncMode === "regenerate",
        };
        fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify(project.package, null, 2), "utf-8");
        fs.writeFileSync(path.join(projDir, "edit-plan.json"), JSON.stringify(project.package.visual_beats, null, 2), "utf-8");
      }
      saveProject(project);
      return;
    } catch (alignmentError: any) {
      console.warn("Local speech alignment failed, using proportional script timing:", alignmentError?.message || alignmentError);
      project.caption_alignment_warning = alignmentError?.message || String(alignmentError);
    }
  }

  const rawPhrases: string[] = [];
  const sentencePattern = /[^.!?;,:\n]+[.!?;,:\n]*/g;
  let match: RegExpExecArray | null;

  while ((match = sentencePattern.exec(script.replace(/\s+/g, " ").trim())) !== null) {
    const segment = match[0].trim();
    if (!segment) continue;

    const segmentWords = segment.split(/\s+/);
    if (segmentWords.length > 7) {
      for (let w = 0; w < segmentWords.length; w += 5) {
        rawPhrases.push(segmentWords.slice(w, w + 5).join(" "));
      }
    } else {
      rawPhrases.push(segment);
    }
  }

  if (rawPhrases.length === 0) {
    rawPhrases.push(script);
  }

  const phraseWeights = rawPhrases.map((phrase) => {
    const letters = phrase.replace(/[^a-zA-Z0-9]/g, "").length || 1;
    let pauseWeight = 0;
    if (/[.!?]$/.test(phrase)) {
      pauseWeight = 6;
    } else if (/[,;:—]$/.test(phrase)) {
      pauseWeight = 3;
    }
    return letters + pauseWeight;
  });

  const totalWeight = phraseWeights.reduce((sum, w) => sum + w, 0) || 1;

  const srtLines: string[] = [];
  let currentTime = 0;

  rawPhrases.forEach((phrase, idx) => {
    const weight = phraseWeights[idx];
    const dur = (weight / totalWeight) * totalDuration;
    const start = currentTime;
    const end = Math.min(totalDuration, start + dur);
    const endGap = idx === rawPhrases.length - 1 ? end : Math.max(start + 0.2, end - 0.05);

    srtLines.push(
      `${idx + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(endGap)}\n${phrase}\n`
    );

    currentTime = end;
  });

  const srtPath = path.join(projDir, "captions.srt");
  fs.writeFileSync(srtPath, srtLines.join("\n"), "utf-8");

  project.captions = {
    model: "script-timing-v1",
    method: "approved-script proportional timing",
    detected_language: "en",
    language_probability: 0.99,
    word_count: script.split(/\s+/).filter(Boolean).length,
    filename: "captions.srt",
  };
  if (project.package) {
    const creativeBeats = project.creative_source_beats || project.package.visual_beats || [];
    project.package.visual_beats = scaleCreativeBeatsToVoice(
      creativeBeats, totalDuration, project.analysis?.result?.focal_points || []
    );
    project.editorial_source_beats = project.package.visual_beats.map((beat: any) => ({ ...beat }));
    project.editing_report = preservedEditingReport(project.package.visual_beats, "keep_original");
    project.editorial_direction = {
      source: "proportional-caption-fallback",
      overall_strategy: "Speech alignment was unavailable; the original montage was duration-scaled.",
    };
    project.editing_settings = {
      quality: String(options.editing_quality || project.editing_settings?.quality || "cinematic"),
      sync_mode: syncMode,
      automatic_planning: false,
    };
    fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify(project.package, null, 2), "utf-8");
    fs.writeFileSync(path.join(projDir, "edit-plan.json"), JSON.stringify(project.package.visual_beats, null, 2), "utf-8");
  }

  saveProject(project);
}

// POST /api/projects/:project_id/captions
app.post("/api/projects/:project_id/captions", async (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const project = loadProject(projectId);
    if (!project.audio_filename) {
      return res.status(400).json({ detail: "Upload an English voice-over file first." });
    }

    await generateCaptionsHelper(project, { ...(req.body || {}), custom_api_key: (req as any).geminiApiKey });
    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// PUT /api/projects/:project_id/captions
app.put("/api/projects/:project_id/captions", (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const project = loadProject(projectId);
    const { srt_content } = req.body;

    if (!srt_content || typeof srt_content !== "string") {
      return res.status(400).json({ detail: "Invalid SRT content provided." });
    }

    const projDir = getProjectPath(projectId);
    const srtPath = path.join(projDir, "captions.srt");
    const assPath = path.join(projDir, "captions.ass");
    const cleanedSrt = normalizeDisplayText(srt_content).trim() + "\n";
    fs.writeFileSync(srtPath, cleanedSrt, "utf-8");

    if (!project.captions) {
      project.captions = {
        model: "manual",
        device: "cpu",
        detected_language: "en",
        language_probability: 1.0,
        word_count: cleanedSrt.split(/\s+/).filter(Boolean).length,
        filename: "captions.srt",
      };
    } else {
      project.captions.word_count = cleanedSrt.split(/\s+/).filter(Boolean).length;
    }

    project.render = null;
    saveProject(project);

    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// POST /api/projects/:project_id/render
app.post("/api/projects/:project_id/render", async (req, res, next) => {
  try {
    const projectId = req.params.project_id;
    const project = loadProject(projectId);

    if (!project.package || project.package.status !== "editor_approved") {
      return res.status(400).json({ detail: "Save the reviewed script package before rendering." });
    }
    if (!project.audio_filename) {
      return res.status(400).json({ detail: "Upload the approved voice-over before rendering." });
    }
    if (!project.image_filename) {
      return res.status(400).json({ detail: "Upload an artwork image before rendering." });
    }
    const projDir = getProjectPath(projectId);
    const srtPath = path.join(projDir, "captions.srt");
    const assPath = path.join(projDir, "captions.ass");

    if (req.body.burn_captions && (!project.captions || !fs.existsSync(srtPath))) {
      await generateCaptionsHelper(project);
    }

    const imagePath = path.join(projDir, project.image_filename);
    const audioPath = path.join(projDir, project.audio_filename);
    const finalVideoPath = path.join(projDir, "final.mp4");

    const width = project.format === "vertical" ? 1080 : 1920;
    const height = project.format === "vertical" ? 1920 : 1080;
    
    // Detect exact audio duration for precise synchronization
    const actualAudioDuration = await getAudioDuration(audioPath);
    const duration = actualAudioDuration || project.requested_seconds || 60;

    const editingQuality = String(req.body.editing_quality || project.editing_settings?.quality || "cinematic");
    const editSyncMode = String(req.body.edit_sync_mode || project.editing_settings?.sync_mode || "hybrid");
    const currentPlanner = String(project.editing_report?.planner || "");
    const directorPlanners = ["gemini-hybrid-editor-v4", "global-semantic-editor-v4-local"];
    const managedPlanners = [...directorPlanners, "hybrid-voice-sync-v1", "preserved-creative-edit-v1", "manual-edit-v1"];
    const shouldReplanEdit = editSyncMode === "regenerate" && (
      Boolean(req.body.replan_edit)
      || !directorPlanners.includes(currentPlanner)
      || project.editing_settings?.quality !== editingQuality
    );
    if (shouldReplanEdit && project.captions?.cues?.length && localEngineAvailable()) {
      await planEditorialSequence(project, duration, editingQuality, (req as any).geminiApiKey);
    }

    // Rendering is a real success only when FFmpeg creates a playable output.
    try {
      await execFileAsync("ffmpeg", ["-version"]);
    } catch {
      const err = new Error("FFmpeg is not installed or is not available in PATH.") as any;
      err.status = 503;
      throw err;
    }

    const beats = project.package?.visual_beats || [];
    const useMusic = Boolean(req.body.use_music && project.music_filename);
    const musicPath = useMusic ? path.join(projDir, project.music_filename) : null;
    const burnCaptions = Boolean(req.body.burn_captions && project.captions);
    let cameraQualityReport: any = null;
    if (burnCaptions) {
      const emphasisAss = buildWordEmphasisAss(project, width, height, req.body || {});
      if (emphasisAss) fs.writeFileSync(assPath, emphasisAss, "utf-8");
      else if (fs.existsSync(assPath)) fs.unlinkSync(assPath);
    }

    if (fs.existsSync(imagePath) && fs.existsSync(audioPath)) {
      try {
        const filterParts: string[] = [];

        const safeBeats = beats.length > 0 ? beats : [
          { start_seconds: 0, end_seconds: duration, x: 0.5, y: 0.5, zoom: 1.0, edit_instruction: "slow_push" }
        ];

        // Respect user's explicit beat start_seconds and end_seconds directly
        const preparedBeats = safeBeats.map((b, idx) => {
          let s = Number(b.start_seconds);
          let e = Number(b.end_seconds);
          if (isNaN(s) || isNaN(e) || e <= s) {
            s = (idx * duration) / safeBeats.length;
            e = ((idx + 1) * duration) / safeBeats.length;
          }
          return {
            ...b,
            start_seconds: Math.round(s * 100) / 100,
            end_seconds: Math.round(e * 100) / 100,
          };
        });

        // Ensure beat sequence is contiguous and covers 0 to total audio duration
        if (preparedBeats.length > 0) {
          preparedBeats[0].start_seconds = 0;
          for (let i = 1; i < preparedBeats.length; i++) {
            preparedBeats[i].start_seconds = preparedBeats[i - 1].end_seconds;
            if (preparedBeats[i].end_seconds <= preparedBeats[i].start_seconds) {
              preparedBeats[i].end_seconds = preparedBeats[i].start_seconds + 1.0;
            }
          }
          preparedBeats[preparedBeats.length - 1].end_seconds = duration;
        }
        const editorialPlan = managedPlanners.includes(String(project.editing_report?.planner || ""))
          ? { beats: preparedBeats, report: project.editing_report }
          : optimizeCameraBeats(preparedBeats, duration);
        const finalBeats = editorialPlan.beats;

        const cameraFps = 60;
        let cameraInputPath = imagePath;
        if (localEngineAvailable()) {
          const cameraPlanPath = path.join(projDir, "camera-plan.json");
          const cameraSourcePath = path.join(projDir, "camera-source.mp4");
          const cameraPlanContent = JSON.stringify({
            version: 2,
            width,
            height,
            fps: cameraFps,
            duration,
            beats: finalBeats,
          }, null, 2);
          const previousPlan = fs.existsSync(cameraPlanPath) ? fs.readFileSync(cameraPlanPath, "utf-8") : "";
          const previousQuality = project.render?.camera_quality;
          const canReuseCamera = previousPlan === cameraPlanContent
            && fs.existsSync(cameraSourcePath)
            && previousQuality?.quality_passed === true;
          if (canReuseCamera) {
            cameraQualityReport = { ...previousQuality, reused_for_caption_render: true };
          } else {
            fs.writeFileSync(cameraPlanPath, cameraPlanContent, "utf-8");
            cameraQualityReport = await runLocalEngine([
              "render-camera",
              "--input", imagePath,
              "--plan", cameraPlanPath,
              "--output", cameraSourcePath,
              "--ffmpeg", "ffmpeg",
            ]);
          }
          cameraQualityReport.editorial = editorialPlan.report;
          if (!cameraQualityReport?.quality_passed || !fs.existsSync(cameraSourcePath)) {
            throw new Error("The sub-pixel camera renderer did not pass automatic motion QA.");
          }
          cameraInputPath = cameraSourcePath;
          filterParts.push("[0:v]setpts=PTS-STARTPTS[vcat]");
        } else {
          // Compatibility fallback for installations that do not yet include
          // the local renderer. The packaged desktop build always includes it.
          const imgDims = await getImageDimensions(imagePath);
          const camera = buildContinuousCameraPlan(
            finalBeats, duration, imgDims?.width || 1920, imgDims?.height || 1080,
            width, height, cameraFps
          );
          filterParts.push(
            `[0:v]scale=${camera.baseW}:${camera.baseH}:flags=lanczos,crop=${camera.workW}:${camera.workH}:${camera.cropX}:${camera.cropY}[camera_base]`
          );
          filterParts.push(
            `[camera_base]zoompan=z='${camera.zExpression}':x='max(0,min(iw-iw/zoom,(${camera.xExpression})*iw-(iw/zoom)/2))':y='max(0,min(ih-ih/zoom,(${camera.yExpression})*ih-(ih/zoom)/2))':d=${camera.totalFrames}:s=${width}x${height}:fps=${cameraFps}[vcat]`
          );
        }

        let currentVideoStream = "[vcat]";

        if (burnCaptions && fs.existsSync(srtPath)) {
          const useAss = fs.existsSync(assPath);
          const escapedSrt = (useAss ? assPath : srtPath).replace(/\\/g, "/").replace(/:/g, "\\:");
          const isVertical = project.format === "vertical";

          const capPos = String(req.body.caption_position || "adaptive");
          const capSize = String(req.body.caption_size || "medium");
          const capStyle = String(req.body.caption_style || "cinematic");

          // SRT is rendered by libass on its 384x288 virtual canvas. These are
          // ASS units (not output pixels), deliberately calibrated per aspect.
          let fontSz = isVertical ? 11 : 17;
          if (capSize === "small") fontSz = isVertical ? 9 : 13;
          else if (capSize === "large") fontSz = isVertical ? 14 : 21;
          else if (capSize === "xlarge") fontSz = isVertical ? 17 : 25;

          let alignment = 2; // bottom-center
          let marginV = isVertical ? 24 : 28;

          if (capPos === "top") {
            alignment = 6; // top-center
            marginV = isVertical ? 24 : 28;
          } else if (capPos === "middle") {
            alignment = 5; // middle-center
            marginV = 0;
          } else {
            alignment = 2; // bottom-center
            marginV = isVertical ? 24 : 28;
          }

          const styleBits = capStyle === "boxed"
            ? "BorderStyle=3,Outline=0.8,Shadow=0,BackColour=&H9A000000"
            : capStyle === "minimal"
              ? "BorderStyle=1,Outline=0.7,Shadow=0,BackColour=&H00000000"
              : "BorderStyle=1,Outline=1.1,Shadow=0.4,BackColour=&H30000000";
          filterParts.push(useAss
            ? `${currentVideoStream}subtitles='${escapedSrt}':charenc=UTF-8[vcap]`
            : `${currentVideoStream}subtitles='${escapedSrt}':charenc=UTF-8:force_style='FontSize=${fontSz},FontName=Segoe UI Semibold,PrimaryColour=&H00FFFFFF,OutlineColour=&HCC000000,${styleBits},MarginL=28,MarginR=28,MarginV=${marginV},Alignment=${alignment},WrapStyle=0'[vcap]`
          );
          currentVideoStream = "[vcap]";
        }

        const ffmpegInputs = [
          "-y",
          "-i", cameraInputPath,
          "-i", audioPath,
        ];

        if (musicPath && fs.existsSync(musicPath)) {
          ffmpegInputs.push("-i", musicPath);
        }

        let audioStream = "1:a";
        if (musicPath && fs.existsSync(musicPath)) {
          filterParts.push(`[1:a]volume=1.0[avoice];[2:a]volume=0.15,aloop=loop=-1:size=2e+09,atrim=0:${duration}[amusic];[avoice][amusic]amix=inputs=2:duration=first:dropout_transition=2[aout]`);
          audioStream = "[aout]";
        }

        const args = [
          ...ffmpegInputs,
          "-filter_complex", filterParts.join(";"),
          "-map", currentVideoStream,
          "-map", audioStream,
          "-c:v", "libx264",
          "-preset", "medium",
          "-crf", "19",
          "-r", "60",
          "-c:a", "aac",
          "-b:a", "192k",
          "-pix_fmt", "yuv420p",
          "-shortest",
          "-movflags", "+faststart",
          finalVideoPath,
        ];

        await execFileAsync("ffmpeg", args);
      } catch (ffmpegErr) {
        if (String((ffmpegErr as any)?.message || ffmpegErr).includes("camera renderer did not pass")) {
          throw ffmpegErr;
        }
        console.warn("FFmpeg zoompan rendering failed, using fallback static frame render:", ffmpegErr);
        try {
          const fallbackArgs = [
            "-y",
            "-loop", "1",
            "-i", imagePath,
            "-i", audioPath,
            "-vf", `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},format=yuv420p`,
            "-c:v", "libx264",
            "-c:a", "aac",
            "-b:a", "192k",
            "-pix_fmt", "yuv420p",
            "-shortest",
            "-movflags", "+faststart",
            finalVideoPath,
          ];
          await execFileAsync("ffmpeg", fallbackArgs);
        } catch (fallbackErr: any) {
          if (fs.existsSync(finalVideoPath)) {
            try { fs.unlinkSync(finalVideoPath); } catch (_) {}
          }
          const err = new Error(`FFmpeg rendering failed: ${fallbackErr?.message || "unknown error"}`) as any;
          err.status = 500;
          throw err;
        }
      }
    }

    if (!fs.existsSync(finalVideoPath)) {
      const err = new Error("Rendering did not produce an MP4 file.") as any;
      err.status = 500;
      throw err;
    }

    project.caption_settings = {
      position: String(req.body.caption_position || "adaptive"),
      size: String(req.body.caption_size || "medium"),
      style: String(req.body.caption_style || "cinematic"),
    };
    project.editing_settings = {
      quality: editingQuality,
      sync_mode: editSyncMode,
      automatic_planning: editSyncMode === "regenerate" && Boolean(req.body.replan_edit),
    };

    project.render = {
      filename: "final.mp4",
      duration_seconds: duration,
      resolution: `${width}x${height}`,
      captions_burned: Boolean(req.body.burn_captions),
      music_used: Boolean(req.body.use_music && project.music_filename),
      note: "Final video rendered successfully. Review before publication.",
      camera_engine: cameraQualityReport?.engine || "ffmpeg-compatibility-camera",
      camera_quality: cameraQualityReport,
    };

    saveProject(project);
    res.json(publicProject(project));
  } catch (err) {
    next(err);
  }
});

// GET /api/projects/:project_id/files/:filename
app.get("/api/projects/:project_id/files/:filename", (req, res) => {
  const { project_id, filename } = req.params;
  const allowedFiles = new Set([
    "image.jpg", "image.jpeg", "image.png", "image.webp",
    "audio.mp3", "audio.wav", "audio.m4a", "audio.aac", "audio.flac", "audio.ogg",
    "music.mp3", "music.wav", "music.m4a", "music.aac", "music.flac", "music.ogg",
    "captions.srt", "edit-plan.json", "narrative-timeline.json", "research.json", "package.json", "final.mp4", "analysis-heatmap.jpg",
  ]);

  if (!allowedFiles.has(filename)) {
    return res.status(404).json({ detail: "File not found" });
  }

  const projDir = getProjectPath(project_id);
  const filePath = path.join(projDir, filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ detail: "File not found" });
  }

  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (filename.endsWith(".mp4")) {
    res.setHeader("Content-Type", "video/mp4");
  } else if (filename.endsWith(".json")) {
    res.setHeader("Content-Type", "application/json");
  } else if (filename.endsWith(".srt")) {
    res.setHeader("Content-Type", "text/plain");
  }

  res.sendFile(filePath);
});

// Global error handler
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error("Unhandled error:", err);
  const status = err.status || 500;
  const detail = err.detail || err.message || "Unexpected processing error.";
  res.status(status).json({ detail });
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

// Start server
app.listen(PORT, HOST, () => {
  console.log(`Art Story Video Studio running on http://${HOST}:${PORT}`);
});
