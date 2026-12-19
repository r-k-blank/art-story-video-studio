import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fingerprint, inputError } from "./studio-core.js";
import { cancelled, jobStage, operationSignal } from "./studio-runtime.js";
import { storyPassageTimes } from "./narrative-camera.js";
import { resolveHeadline } from "./shorts-preset.js";
import { retentionLint } from "./retention-lint.js";
import { PUBLISH_PACK_VERSION, coverTextIssues, defaultCoverText, keywordCoherence, packEntries, packSlug, pinnedComment, platformCopy,
  publishChecklist, renderKey, writeZip } from "./publish-pack.js";

type Dependencies = { loadProject: (id: string) => any; saveProject: (p: any) => void; projectDirectory: (id: string) => string;
  runEngine: (args: string[]) => Promise<any> };
const COVER_FILE = /^cover-(hook|whole|closeup)(-text)?\.jpg$/;
const PACK_FILE = "publish-pack.zip";

function context(project: any) {
  const narration = Number(project.audio_duration) || 0;
  const passages = storyPassageTimes(project, narration);
  return { passages, headline: resolveHeadline(project, passages) };
}
function coverDimensions(resolution: unknown): { width: number; height: number } {
  const match = /^(\d+)x(\d+)$/.exec(String(resolution || ""));
  const [w, h] = match ? [Number(match[1]), Number(match[2])] : [1080, 1920];
  const scale = 1920 / Math.max(w, h), even = (value: number) => Math.max(16, Math.round(value * scale / 2) * 2);
  return { width: even(w), height: even(h) };
}

export function registerPublishApi(app: Express, deps: Dependencies) {
  const fileUrl = (id: string, filename: string, stamp: string) => `/api/projects/${id}/publishing/files/${filename}?v=${encodeURIComponent(stamp)}`;
  const currentCovers = (project: any, key: string | null) => {
    const covers = project.covers, directory = deps.projectDirectory(project.id);
    if (!key || covers?.render_key !== key) return null;
    const files = (covers.candidates || []).flatMap((c: any) => [c.filename, c.text_filename].filter(Boolean));
    return files.every((name: string) => COVER_FILE.test(name) && fs.existsSync(path.join(directory, name))) ? covers : null;
  };
  const currentPack = (project: any, key: string | null) => {
    const pack = project.publish_pack;
    return key && pack?.render_key === key && fs.existsSync(path.join(deps.projectDirectory(project.id), PACK_FILE)) ? pack : null;
  };
  /** The exact camera plan of the current export, or why there is none. */
  function exportPlan(project: any): { path: string | null; reason: string | null } {
    const directory = deps.projectDirectory(project.id), planPath = path.join(directory, "camera-plan.json");
    if (!renderKey(project) || !fs.existsSync(path.join(directory, project.render.filename || "final.mp4"))) return { path: null, reason: "Render the video first." };
    const hash = project.render?.camera_quality?.plan_hash;
    if (!hash || !fs.existsSync(planPath) || fingerprint(fs.readFileSync(planPath, "utf8")) !== hash)
      return { path: null, reason: "The camera plan on disk no longer matches this export. Render again to make covers." };
    if (!project.image_filename || !fs.existsSync(path.join(directory, project.image_filename))) return { path: null, reason: "The painting image is missing." };
    return { path: planPath, reason: null };
  }
  const coversView = (project: any, covers: any) => covers && { ...covers, candidates: covers.candidates.map((c: any) => ({ ...c,
    url: fileUrl(project.id, c.filename, covers.created_at), text_url: c.text_filename ? fileUrl(project.id, c.text_filename, covers.created_at) : null })) };

  function summary(project: any) {
    const key = renderKey(project), { passages, headline } = context(project);
    const metadata = project.package?.metadata?.title ? project.package.metadata : null;
    const copy = metadata ? platformCopy(metadata) : [];
    const keyword = keywordCoherence(project, metadata, { headline: headline?.text ?? null, burnCaptions: project.render?.captions_burned !== false });
    const lint = retentionLint(project, { passages, useMusic: project.render ? Boolean(project.render.music_used) : undefined, burnCaptions: project.render?.captions_burned });
    const covers = currentCovers(project, key), pack = currentPack(project, key), plan = exportPlan(project);
    const checklist = publishChecklist(project, { lintWarnings: lint.summary.warnings, coversCurrent: Boolean(covers),
      copyReady: Object.fromEntries(copy.map(entry => [entry.platform, entry.ready])), keyword });
    return { key, headline, metadata, copy, keyword, checklist, covers, pack, plan, pinned: pinnedComment(project) };
  }

  app.get("/api/projects/:project_id/publishing", (req, res, next) => { try {
    const project = deps.loadProject(req.params.project_id), view = summary(project);
    res.json({ version: PUBLISH_PACK_VERSION,
      render: view.key ? { resolution: project.render.resolution, duration_seconds: project.render.duration_seconds, profile: project.render.profile, final: project.render.filename === "final.mp4" } : null,
      covers: coversView(project, view.covers), can_make_covers: !view.plan.reason, covers_reason: view.plan.reason,
      cover_text: view.covers ? view.covers.text : defaultCoverText(project, view.headline),
      copy: view.copy, copy_reason: view.metadata ? null : "Save the publishing copy first.", keyword: view.keyword, checklist: view.checklist, pinned_comment: view.pinned,
      pack: view.pack && { ...view.pack, url: fileUrl(project.id, PACK_FILE, view.pack.created_at) },
      can_pack: Boolean(view.key && project.render.filename === "final.mp4" && view.metadata),
      pack_reason: !view.key ? "Render the video first." : project.render.filename !== "final.mp4" ? "Render the final video first." : !view.metadata ? "Save the publishing copy first." : null });
  } catch (error) { next(error); } });

  app.post("/api/projects/:project_id/covers", async (req, res, next) => {
    let scratch: string | null = null;
    try {
      const project = deps.loadProject(req.params.project_id), directory = deps.projectDirectory(project.id);
      const plan = exportPlan(project);
      if (!plan.path) throw inputError(plan.reason || "Render the video first.", 409);
      const body = req.body || {};
      if (body && (typeof body !== "object" || Object.keys(body).some(key => key !== "text"))) throw inputError("Cover requests accept only the cover text.");
      let text: string | null;
      if (body.text === null) text = null;
      else if (body.text === undefined) text = defaultCoverText(project, context(project).headline);
      else {
        const issues = coverTextIssues(body.text);
        if (issues.length) throw inputError(issues.join(" "));
        text = String(body.text).trim();
      }
      jobStage("Making covers");
      scratch = path.join(directory, `covers-${randomBytes(6).toString("hex")}`);
      fs.mkdirSync(scratch);
      const requestPath = path.join(scratch, "request.json");
      fs.writeFileSync(requestPath, JSON.stringify({ ...coverDimensions(project.render.resolution), text }));
      const result = await deps.runEngine(["cover-frames", "--input", path.join(directory, project.image_filename), "--plan", plan.path,
        "--request", requestPath, "--output-dir", scratch]);
      cancelled();
      const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
      const files: string[] = candidates.flatMap((c: any) => [c.filename, c.text_filename].filter(Boolean));
      if (!candidates.length || files.some(name => !COVER_FILE.test(name) || !fs.existsSync(path.join(scratch!, name))))
        throw new Error("The media engine returned incomplete covers.");
      for (const name of fs.readdirSync(directory)) if (COVER_FILE.test(name)) fs.unlinkSync(path.join(directory, name));
      for (const name of files) fs.renameSync(path.join(scratch, name), path.join(directory, name));
      const fresh = deps.loadProject(project.id);
      fresh.covers = { version: result.version, engine: result.engine, width: result.width, height: result.height, text: result.text ?? null,
        candidates, skipped: Array.isArray(result.skipped) ? result.skipped : [], note: String(result.note || ""),
        render_key: renderKey(fresh), created_at: new Date().toISOString() };
      deps.saveProject(fresh);
      res.json({ covers: coversView(fresh, fresh.covers), revision: fresh.revision });
    } catch (error) { next(error); }
    finally { if (scratch) fs.rmSync(scratch, { recursive: true, force: true }); }
  });

  app.post("/api/projects/:project_id/publish-pack", async (req, res, next) => {
    let temporary: string | null = null;
    try {
      const project = deps.loadProject(req.params.project_id), directory = deps.projectDirectory(project.id);
      const view = summary(project);
      if (!view.key) throw inputError("Render the video first.", 409);
      if (project.render.filename !== "final.mp4" || !fs.existsSync(path.join(directory, "final.mp4"))) throw inputError("Render the final video first.", 409);
      if (!view.metadata) throw inputError("Save the publishing copy first.", 409);
      jobStage("Writing the publishing pack");
      const created = new Date();
      const manifest = { version: PUBLISH_PACK_VERSION, created_at: created.toISOString(),
        artwork: { artist: project.artist || null, title: project.artwork_title || null },
        render: { resolution: project.render.resolution, duration_seconds: project.render.duration_seconds, profile: project.render.profile,
          ending_mode: project.render.ending_mode, headline: project.render.headline?.text ?? null, captions_burned: project.render.captions_burned !== false },
        copy: view.copy.map(entry => ({ platform: entry.platform, ready: entry.ready, issues: entry.issues })),
        keyword: view.keyword, covers: (view.covers?.candidates || []).map((c: any) => ({ id: c.id, time_seconds: c.time_seconds, text: Boolean(c.text_filename), legibility: c.legibility })),
        checklist: view.checklist, note: "Prepared locally by Studio. Nothing was uploaded; publishing stays your action." };
      temporary = path.join(directory, `publish-pack-${randomBytes(6).toString("hex")}.zip`);
      const entries = packEntries(project, { directory, covers: view.covers, copy: view.copy, checklist: view.checklist, manifest, pinnedComment: view.pinned });
      const written = await writeZip(temporary, entries, { signal: operationSignal(10 * 60 * 1000), date: created });
      cancelled();
      fs.renameSync(temporary, path.join(directory, PACK_FILE));
      const fresh = deps.loadProject(project.id);
      fresh.publish_pack = { version: PUBLISH_PACK_VERSION, render_key: view.key, created_at: manifest.created_at, bytes: written.bytes,
        download_name: `${packSlug(project)}-publish-pack.zip`, files: written.entries.map(entry => ({ name: entry.name, bytes: entry.bytes })) };
      deps.saveProject(fresh);
      res.json({ pack: { ...fresh.publish_pack, url: fileUrl(fresh.id, PACK_FILE, fresh.publish_pack.created_at) }, revision: fresh.revision });
    } catch (error) { next(error); }
    finally { if (temporary) fs.rmSync(temporary, { force: true }); }
  });

  app.get("/api/projects/:project_id/publishing/files/:filename", (req, res, next) => { try {
    const project = deps.loadProject(req.params.project_id), filename = req.params.filename, key = renderKey(project);
    const covers = currentCovers(project, key), pack = currentPack(project, key);
    const listed = covers?.candidates.some((c: any) => c.filename === filename || c.text_filename === filename);
    if (!(COVER_FILE.test(filename) && listed) && !(filename === PACK_FILE && pack)) throw inputError("This file is out of date or unavailable. Make it again for the current export.", 404);
    res.setHeader("Cache-Control", "no-store");
    if (filename === PACK_FILE) res.attachment(pack.download_name || PACK_FILE);
    res.sendFile(path.join(deps.projectDirectory(project.id), filename));
  } catch (error) { next(error); } });
}
