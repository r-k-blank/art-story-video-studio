import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { inputError } from "./studio-core.js";
import { buildExportManifest, captureExportManifest, compareVariants, experimentHash, experimentHeuristics,
  experimentMetrics, experimentVariables, measurementWindows, mergeObservations, observationCsvTemplate,
  parseObservationImport, retentionDiagnostics, type ExperimentManifest, type Observation } from "./experiment-manifest.js";

type Dependencies = { loadProject: (id: string) => any; projectDirectory: (id: string) => string; projectIds?: () => string[] };
const VARIANT = /^variant-[a-f0-9]{24}$/;
const LIMIT = 8 * 1024 * 1024;
const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const fields = (body: unknown, allowed: string[]) => {
  if (!isObject(body) || Object.keys(body).some(key => !allowed.includes(key))) throw inputError(`Use only these experiment request fields: ${allowed.join(", ") || "none"}.`);
  return body;
};

function rootDirectory(directory: string): string {
  const resolved = fs.realpathSync(directory);
  if (!fs.statSync(resolved).isDirectory()) throw inputError("The experiment project directory is unavailable.", 409);
  return resolved;
}
function subdirectory(directory: string, parts: string[], create = false): string {
  const root = rootDirectory(directory); let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) {
      if (!create) throw inputError("No experiment results have been saved yet.", 404);
      fs.mkdirSync(current);
    }
    const info = fs.lstatSync(current), actual = fs.realpathSync(current), relative = path.relative(root, actual);
    if (!info.isDirectory() || info.isSymbolicLink() || relative.startsWith("..") || path.isAbsolute(relative)) throw inputError("The experiment storage directory is unsafe.", 409);
  }
  return current;
}
function readJSON(file: string, maximum = LIMIT): any {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maximum) throw inputError("The saved experiment data is unreadable.", 409);
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw inputError("The saved experiment data is unreadable.", 409); }
}
function atomicJSON(directory: string, filename: string, value: any, immutable = false): void {
  const content = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(content) > LIMIT) throw inputError("The experiment data exceeds its storage limit.", 413);
  const temp = path.join(directory, `.${randomUUID()}.tmp`), final = path.join(directory, filename);
  try {
    const fd = fs.openSync(temp, "wx");
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (immutable) fs.linkSync(temp, final); else fs.renameSync(temp, final);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
export function validateExperimentManifest(value: any): asserts value is ExperimentManifest {
  if (!isObject(value) || value.schema_version !== 1 || !VARIANT.test(value.variant_id)
    || typeof value.project_id !== "string" || !/^[a-f0-9]{32}$/.test(value.project_id)
    || !isObject(value.assets) || !isObject(value.render) || !isObject(value.factors) || !isObject(value.controls)
    || value.render.validated !== true || typeof value.assets.video !== "string" || !/^[a-f0-9]{64}$/.test(value.assets.video)
    || !Number.isFinite(value.render.duration_seconds) || value.render.duration_seconds <= 0
    || !Array.isArray(value.camera?.beats) || value.camera.beats.length > 1000 || !Number.isFinite(Date.parse(value.created_at))) throw inputError("The saved export manifest is invalid.", 409);
  const { variant_id, manifest_sha256, ...result } = value;
  const expected = experimentHash({ ...result, created_at: undefined, project_revision: undefined });
  if (manifest_sha256 !== expected || variant_id !== `variant-${expected.slice(0, 24)}`) throw inputError("The saved export manifest changed. Capture the actual export again.", 409);
}
export function readExperimentVariants(directory: string): ExperimentManifest[] {
  let folder: string;
  try { folder = subdirectory(directory, ["experiments", "variants"]); } catch (error) { if ((error as any).status === 404) return []; throw error; }
  const names = fs.readdirSync(folder).filter(name => VARIANT.test(name.replace(/\.json$/, "")) && name.endsWith(".json"));
  if (names.length > 2000) throw inputError("The export-variant history exceeds its inspection limit.", 413);
  if (names.reduce((sum, name) => sum + fs.lstatSync(path.join(folder, name)).size, 0) > LIMIT) throw inputError("The export-variant history exceeds its inspection limit.", 413);
  return names.map(name => { const value = readJSON(path.join(folder, name), 256 * 1024); validateExperimentManifest(value); return value; })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
function readObservations(directory: string): Observation[] {
  let folder: string;
  try { folder = subdirectory(directory, ["experiments"]); } catch (error) { if ((error as any).status === 404) return []; throw error; }
  const file = path.join(folder, "observations.json");
  if (!fs.existsSync(file)) return [];
  const value = readJSON(file);
  if (value?.schema_version !== 1 || !Array.isArray(value.observations) || value.observations.length > 20000
    || value.observations.some((row: any) => !row || typeof row.observation_id !== "string" || !/^[a-f0-9]{64}$/.test(row.observation_id)
      || !VARIANT.test(row.variant_id) || !Object.hasOwn(experimentMetrics, row.metric) || !Object.hasOwn(measurementWindows, row.window))) throw inputError("The saved observation history is invalid.", 409);
  return value.observations;
}

function readComparisons(directory: string, sourceSha256: string): any[] {
  let folder: string;
  try { folder = subdirectory(directory, ["experiments", "comparisons"]); }
  catch (error) { if ((error as any).status === 404) return []; throw error; }
  const names = fs.readdirSync(folder).filter(name => /^[a-f0-9]{24}\.json$/.test(name));
  if (names.length > 1000 || names.reduce((sum, name) => sum + fs.lstatSync(path.join(folder, name)).size, 0) > LIMIT) throw inputError("The comparison history exceeds its inspection limit.", 413);
  return names.map((name): any => {
    const value = readJSON(path.join(folder, name), 256 * 1024), comparisonId = name.slice(0, -5);
    if (!isObject(value) || value.schema_version !== 1 || value.comparison_id !== comparisonId
      || !Number.isFinite(Date.parse(value.evaluated_at)) || !["comparable", "confounded", "insufficient_data"].includes(value.status)
      || value.causal_claim !== false || (value.source_sha256 != null && (typeof value.source_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.source_sha256)))
      || typeof value.left_variant_id !== "string" || !VARIANT.test(value.left_variant_id)
      || typeof value.right_variant_id !== "string" || !VARIANT.test(value.right_variant_id)
      || !Array.isArray(value.matched_pairs) || value.matched_pairs.length > 1000
      || !Array.isArray(value.reasons) || value.reasons.length > 100 || !Array.isArray(value.confounds) || value.confounds.length > 100
      || !Array.isArray(value.suggestions) || value.suggestions.length > 100) throw inputError("A saved comparison is invalid. Existing experiment data was preserved.", 409);
    return { ...value, stale: !value.source_sha256 || value.source_sha256 !== sourceSha256 };
  }).sort((a, b) => b.evaluated_at.localeCompare(a.evaluated_at));
}

function experimentDataHash(manifests: ExperimentManifest[], observations: Observation[]): string {
  return experimentHash({ variants: manifests.map(value => [value.variant_id, value.manifest_sha256]).sort((a, b) => a[0].localeCompare(b[0])),
    observations: [...observations].sort((a, b) => a.observation_id.localeCompare(b.observation_id)) });
}

/** Call after a successful validated render. Existing manifests are immutable;
 * identical video/production snapshots reuse their original variant identity.
 */
function persistExperimentExport(directory: string, manifest: ExperimentManifest): ExperimentManifest {
  validateExperimentManifest(manifest);
  const folder = subdirectory(directory, ["experiments", "variants"], true), file = path.join(folder, `${manifest.variant_id}.json`);
  let result = manifest;
  if (fs.existsSync(file)) {
    result = readJSON(file, 256 * 1024); validateExperimentManifest(result);
    if (result.manifest_sha256 !== manifest.manifest_sha256) throw inputError("An export variant already exists with different contents.", 409);
  } else atomicJSON(folder, `${manifest.variant_id}.json`, manifest, true);
  atomicJSON(directory, "experiment-manifest.json", result);
  return result;
}
export async function recordExperimentExport(project: any, projectDirectory: string, options: { signal?: AbortSignal } = {}): Promise<ExperimentManifest> {
  const directory = rootDirectory(projectDirectory), manifest = await captureExportManifest(project, directory, options);
  return persistExperimentExport(directory, manifest);
}

export function registerExperimentApi(app: Express, dependencies: Dependencies): void {
  const queues = new Map<string, Promise<void>>();
  const serial = async <T>(id: string, action: () => Promise<T>): Promise<T> => {
    const previous = queues.get(id) ?? Promise.resolve(); let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; }); queues.set(id, current); await previous;
    try { return await action(); } finally { release(); if (queues.get(id) === current) queues.delete(id); }
  };
  const library = (projectId: string) => {
    dependencies.loadProject(projectId);
    const ids = dependencies.projectIds ? dependencies.projectIds() : [projectId];
    if (!Array.isArray(ids) || ids.length > 2000) throw inputError("The experiment project catalog exceeds its inspection limit.", 413);
    const manifests: ExperimentManifest[] = [], observations: Observation[] = []; let inspectedBytes = 0;
    for (const id of new Set([projectId, ...ids])) {
      if (!/^[a-f0-9]{32}$/.test(id)) continue;
      const directory = dependencies.projectDirectory(id);
      if (!fs.existsSync(directory)) continue;
      const variants = readExperimentVariants(directory), rows = readObservations(directory);
      inspectedBytes += Buffer.byteLength(JSON.stringify([variants, rows]));
      if (inspectedBytes > LIMIT || manifests.length + variants.length > 2000 || observations.length + rows.length > 20000) throw inputError("The experiment library exceeds its inspection limit.", 413);
      manifests.push(...variants); observations.push(...rows);
    }
    const merged = mergeObservations([], observations);
    return { manifests, observations: merged.observations };
  };
  const safe = (res: any, error: any) => {
    const status = error.status ?? 500;
    res.status(status).json({ code: typeof error.code === "string" && error.code === "mapping_required" ? error.code : "experiment_request_failed",
      detail: error.status ? error.message : "The experiment data could not be read or saved. Previous results were preserved." });
  };
  app.get("/api/projects/:project_id/experiments", (req, res) => {
    try {
      const { manifests, observations } = library(req.params.project_id);
      const diagnostics = observations.filter(row => row.metric === "retention_curve" && row.series).slice(-20).map(row => {
        const manifest = manifests.find(value => value.variant_id === row.variant_id);
        return manifest ? retentionDiagnostics(manifest, row) : null;
      }).filter(Boolean);
      const comparisons = readComparisons(dependencies.projectDirectory(req.params.project_id), experimentDataHash(manifests, observations));
      res.json({ schema_version: 1, variants: manifests, observations, comparisons, diagnostics,
        metrics: experimentMetrics, windows: measurementWindows, variables: experimentVariables, heuristics: experimentHeuristics,
        note: observations.length ? "Only manually imported observations are shown. Missing values remain unavailable."
          : "No platform observations have been imported. No retention score, completion rate or replay rate has been invented." });
    } catch (error) { safe(res, error); }
  });
  app.get("/api/projects/:project_id/experiments/template.csv", (req, res) => {
    try { dependencies.loadProject(req.params.project_id); res.setHeader("Content-Disposition", 'attachment; filename="observations-template.csv"'); res.type("text/csv").send(observationCsvTemplate); }
    catch (error) { safe(res, error); }
  });
  app.get("/api/projects/:project_id/experiments/export", (req, res) => {
    try { const result = library(req.params.project_id); res.setHeader("Content-Disposition", 'attachment; filename="art-video-experiments.json"'); res.json({ schema_version: 1, variants: result.manifests, observations: result.observations }); }
    catch (error) { safe(res, error); }
  });
  app.post("/api/projects/:project_id/experiments/capture", async (req, res) => {
    const controller = new AbortController();
    const close = () => { if (!res.writableFinished) controller.abort(); };
    res.once("close", close);
    try { await serial(req.params.project_id, async () => {
      fields(req.body, []);
      const project = dependencies.loadProject(req.params.project_id);
      const manifest = await captureExportManifest(project, dependencies.projectDirectory(project.id), { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]) });
      const latest = dependencies.loadProject(project.id);
      if (experimentHash({ ...buildExportManifest(latest), created_at: null }) !== experimentHash({ ...buildExportManifest(project), created_at: null })) throw inputError("The project changed during variant capture. Render or capture the current export again.", 409);
      const result = persistExperimentExport(rootDirectory(dependencies.projectDirectory(project.id)), manifest);
      res.json({ manifest: result });
    }); } catch (error) { safe(res, error); } finally { res.removeListener("close", close); }
  });
  app.post("/api/projects/:project_id/experiments/import", async (req, res) => {
    try { await serial(req.params.project_id, async () => {
      const body = fields(req.body, ["format", "data", "mapping"]), project = dependencies.loadProject(req.params.project_id);
      const available = library(project.id), incoming = parseObservationImport(body as any, available.manifests);
      // Validate against the whole configured library before writing to this
      // project's file, so a duplicate cannot silently conflict elsewhere.
      const globallyMerged = mergeObservations(available.observations, incoming);
      const existing = new Set(available.observations.map(row => row.observation_id));
      const fresh = incoming.filter(row => !existing.has(row.observation_id));
      const folder = subdirectory(dependencies.projectDirectory(project.id), ["experiments"], true);
      const result = mergeObservations(readObservations(dependencies.projectDirectory(project.id)), fresh);
      atomicJSON(folder, "observations.json", { schema_version: 1, observations: result.observations });
      res.json({ added: globallyMerged.added, duplicates: globallyMerged.duplicates, observations: result.observations });
    }); } catch (error) { safe(res, error); }
  });
  app.post("/api/projects/:project_id/experiments/compare", async (req, res) => {
    try { await serial(req.params.project_id, async () => {
      const body = fields(req.body, ["left_variant_id", "right_variant_id", "variable", "metric", "window", "platform", "confounds", "notes"]);
      const project = dependencies.loadProject(req.params.project_id), available = library(project.id);
      const comparison = compareVariants(available.manifests, available.observations, body as any);
      const id = experimentHash(body).slice(0, 24), folder = subdirectory(dependencies.projectDirectory(project.id), ["experiments", "comparisons"], true);
      const result = { ...comparison, comparison_id: id, evaluated_at: new Date().toISOString(),
        source_sha256: experimentDataHash(available.manifests, available.observations), stale: false };
      atomicJSON(folder, `${id}.json`, result);
      res.json(result);
    }); } catch (error) { safe(res, error); }
  });
}
