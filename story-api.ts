import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { buildEvidencePack, validateEvidenceClaims, evidenceClaimsChanged, stableEvidenceHash } from "./evidence-pack.js";
import { inputError, invalidate } from "./studio-core.js";

type Dependencies = { loadProject: (id: string) => any; saveProject: (project: any) => void;
  publicProject: (project: any) => any; projectDirectory: (id: string) => string };
type ImageSnapshot = { available: boolean; sha256: string | null; ensureCurrent?: () => void };
export async function imageContext(project: any, directory: string): Promise<ImageSnapshot> {
  const filename = project.image_filename;
  if (typeof filename !== "string" || path.basename(filename) !== filename || !/\.(?:jpe?g|png|webp)$/i.test(filename)) return { available: false, sha256: null };
  let file: string;
  try {
    const root = fs.realpathSync(directory); file = fs.realpathSync(path.join(root, filename));
    if (path.dirname(file) !== root) return { available: false, sha256: null };
    const before = fs.statSync(file);
    if (!before.isFile() || before.size > 100 * 1024 * 1024) return { available: false, sha256: null };
    const hash = createHash("sha256"); let size = 0;
    for await (const chunk of fs.createReadStream(file)) {
      size += chunk.length; if (size > 100 * 1024 * 1024) throw inputError("The artwork image exceeds the evidence inspection limit.", 413);
      hash.update(chunk);
    }
    const after = fs.statSync(file);
    if (before.size !== size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw inputError("The artwork image changed during evidence inspection. Try again.", 409);
    return { available: true, sha256: hash.digest("hex"), ensureCurrent: () => {
      try {
        const current = fs.statSync(file);
        if (current.size === after.size && current.mtimeMs === after.mtimeMs && current.ino === after.ino) return;
      } catch {}
      throw inputError("The artwork image changed during evidence review. Reload before saving.", 409);
    } };
  } catch (error) {
    if ((error as any).status) throw error;
    return { available: false, sha256: null };
  }
}
const contextVersion = (project: any) => stableEvidenceHash({ image_filename: project.image_filename || null, analysis: project.analysis || null, research: project.research || null,
  reel: project.reel || undefined });

export function registerStoryApi(app: Express, dependencies: Dependencies): void {
  app.get("/api/projects/:project_id/evidence", async (req, res, next) => {
    try {
      const project = dependencies.loadProject(req.params.project_id);
      const image = await imageContext(project, dependencies.projectDirectory(project.id));
      res.json(buildEvidencePack(project, image));
    } catch (error) { next(error); }
  });
  app.put("/api/projects/:project_id/evidence", async (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).some(key => key !== "claims")) throw inputError("Supply only the editorial claims to update the evidence pack.");
      const initial = dependencies.loadProject(req.params.project_id);
      const image = await imageContext(initial, dependencies.projectDirectory(initial.id));
      const pack = buildEvidencePack(initial, image);
      const claims = validateEvidenceClaims(req.body.claims, pack);
      const project = dependencies.loadProject(initial.id);
      if (contextVersion(initial) !== contextVersion(project)) throw inputError("The image analysis or research sources changed during evidence review. Reload before saving.", 409);
      image.ensureCurrent?.();
      const changed = evidenceClaimsChanged(project.evidence?.claims, claims);
      if (changed) {
        project.evidence = { schema_version: 1, revision: Number(project.evidence?.revision || 0) + 1, claims, updated_at: new Date().toISOString() };
        if (project.package) {
          project.package.status = "needs_review"; project.package.source_review_required = true; project.package.sources_reviewed = false;
          invalidate(project, "captions");
        }
        dependencies.saveProject(project);
      }
      res.json({ project: dependencies.publicProject(project), evidence: buildEvidencePack(project, image), changed });
    } catch (error) { next(error); }
  });
}
