import { createHash } from "node:crypto";
import { inputError } from "./studio-core.js";
import { reelEvidence } from "./artist-reel.js";
import { evidenceLimits, type EvidencePack, type EvidenceSource, type EvidenceClaim, type EvidenceClaimInput,
  type StoredEvidenceClaim, type ClaimKind, type ClaimState } from "./story-schemas.js";

const object = (value: any): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const idPattern = /^[A-Za-z][A-Za-z0-9._:-]{0,99}$/;
const versionPattern = /^[a-f0-9]{64}$/;
const unicode = (value: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
const text = (value: any, maximum: number) => typeof value === "string" && value.trim().length > 0 && Array.from(value).length <= maximum && unicode(value);
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]));
}
export const stableEvidenceHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(canonical(value)), "utf8").digest("hex");
const knownKinds = new Set<ClaimKind>(["observation", "fact", "interpretation"]);
export type EvidenceImageContext = { sha256?: string | null; available?: boolean };

function sourcesOf(project: any, warnings: string[]): EvidenceSource[] {
  const records = project.research?.sources;
  if (!Array.isArray(records)) return [];
  if (records.length > evidenceLimits.sources) warnings.push("Only the first 20 source records can be used; review the source list.");
  const sources = new Map<string, EvidenceSource>();
  const versions = new Map<string, Set<string>>();
  for (const raw of records.slice(0, evidenceLimits.sources)) {
    let url: URL;
    try { url = new URL(raw?.url); } catch { warnings.push("A source has an invalid link and cannot support a claim."); continue; }
    if (url.protocol !== "https:" || url.username || url.password || url.href.length > 2048 || !text(raw?.title, 300) || !text(raw?.summary, evidenceLimits.sourceCharacters)) {
      warnings.push("A source has an unsafe link, empty extract or invalid metadata and cannot support a claim."); continue;
    }
    url.hash = "";
    const title = raw.title.trim(), extract = raw.summary;
    const source_id = `source-${stableEvidenceHash([url.href, title]).slice(0, 24)}`;
    const source_version = stableEvidenceHash({ title, url: url.href, extract });
    const seen = versions.get(source_id) || new Set<string>(); seen.add(source_version); versions.set(source_id, seen);
    const full_text = typeof raw.full_text === "string" && raw.full_text.length > extract.length && raw.full_text.length <= 100000 && unicode(raw.full_text) ? raw.full_text : undefined;
    if (!sources.has(source_id)) sources.set(source_id, { source_id, source_version, title, url: url.href, extract,
      conflicting: false, editor_supplied: /editor/i.test(String(raw.method || "")), ...(full_text ? { full_text } : {}) });
  }
  for (const source of sources.values()) {
    const seen = versions.get(source.source_id)!;
    if (seen.size > 1) {
      source.conflicting = true; source.source_version = stableEvidenceHash([...seen].sort());
      warnings.push(`Conflicting extracts share the source “${source.title}”. Resolve them before treating dependent claims as supported.`);
    }
  }
  return [...sources.values()].sort((a, b) => a.source_id.localeCompare(b.source_id));
}
function assess(claim: StoredEvidenceClaim, pack: Pick<EvidencePack, "image_version" | "analysis_version" | "image_available" | "sources" | "regions">,
  origin: EvidenceClaim["origin"] = "editor"): EvidenceClaim {
  const issues: string[] = [];
  const staleImage = claim.image_version !== pack.image_version;
  const staleAnalysis = (claim.kind === "observation" || claim.region_ids.length > 0) && claim.analysis_version !== pack.analysis_version;
  if (staleImage) issues.push("The artwork image changed after this claim was reviewed.");
  if (staleAnalysis) issues.push("The visual analysis changed after this claim was reviewed.");
  if (claim.region_ids.some(id => !pack.regions.some(region => region.region_id === id))) issues.push("A referenced image region is no longer available.");
  let staleSource = false, conflicting = false, badExcerpt = false;
  for (const reference of claim.source_refs) {
    const source = pack.sources.find(item => item.source_id === reference.source_id);
    if (!source || source.source_version !== reference.source_version) {
      staleSource = true; issues.push("A referenced source was removed or its extract changed.");
    }
    if (source?.conflicting) { conflicting = true; issues.push("A referenced source has conflicting extracts."); }
    if (source && !source.extract.includes(reference.excerpt)) { badExcerpt = true; issues.push("The quoted support is not an exact part of the current source extract."); }
  }
  if (claim.kind === "fact" && claim.source_refs.length === 0) issues.push("A historical fact needs a linked source and an exact supporting excerpt.");
  if (claim.kind === "observation" && !pack.image_available) issues.push("The artwork image is unavailable for visual review.");
  let state: ClaimState;
  if (claim.state === "disputed" || conflicting) state = "disputed";
  else if (staleImage || staleAnalysis || staleSource) state = "stale";
  else if (issues.length || badExcerpt) state = "insufficient";
  else if (!claim.editor_verified) state = "unverified";
  else state = claim.kind === "fact" ? "supported" : "reviewed";
  const support_note = claim.kind === "fact" ? "Supported means an editor linked and reviewed the supplied excerpt; it is not automatic certification of historical truth."
    : claim.kind === "interpretation" ? "An interpretation remains an editorial reading, even when reviewed; it is not an established historical fact."
    : "A visual observation describes the image and must not establish a person's identity, date or intention by appearance alone.";
  return { ...claim, state, issues: [...new Set(issues)], support_note, origin };
}

/** Pure, read-only projection. Source review flags never approve a new claim. */
export function buildEvidencePack(project: any, image: EvidenceImageContext = {}): EvidencePack {
  const warnings: string[] = [];
  const analysis = object(project.analysis?.result) ? project.analysis.result : {};
  const image_available = image.available ?? Boolean(project.image_filename);
  const image_version = stableEvidenceHash({ filename: project.image_filename || null, sha256: image.sha256 || null, dimensions: analysis.image_dimensions || null, available: image_available });
  // An artist reel adds its other paintings; a single-painting pack keeps exactly its earlier versions.
  const reel = reelEvidence(project);
  const analysis_version = stableEvidenceHash(reel ? { analysis, reel: reel.version } : analysis);
  const sources = sourcesOf(project, warnings);
  const seenRegions = new Set<string>();
  const regions = [...(Array.isArray(analysis.regions) ? analysis.regions : []).slice(0, 100), ...(reel?.regions || [])].flatMap((raw: any) => {
    if (!object(raw) || !text(raw.id, 100) || !idPattern.test(raw.id) || seenRegions.has(raw.id) || !text(raw.label, 300)) return [];
    seenRegions.add(raw.id);
    const coordinates = [raw.x, raw.y, raw.width, raw.height];
    const validBox = coordinates.every(value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1)
      && raw.width > 0 && raw.height > 0 && raw.x + raw.width <= 1.001 && raw.y + raw.height <= 1.001;
    return [{ region_id: raw.id, label: raw.label, region_version: stableEvidenceHash(raw),
      box: validBox ? { x: raw.x, y: raw.y, width: raw.width, height: raw.height } : null }];
  });
  const base = { image_version, analysis_version, image_available, sources, regions };
  const saved = Array.isArray(project.evidence?.claims) ? project.evidence.claims.slice(0, evidenceLimits.claims) : [];
  const claims = saved.filter((claim: any) => object(claim) && idPattern.test(claim.claim_id) && knownKinds.has(claim.kind)
    && text(claim.text, evidenceLimits.claimCharacters) && Array.isArray(claim.region_ids) && claim.region_ids.length <= evidenceLimits.regionsPerClaim
    && claim.region_ids.every((id: any) => typeof id === "string" && idPattern.test(id)) && Array.isArray(claim.source_refs) && claim.source_refs.length <= evidenceLimits.references
    && typeof claim.editor_verified === "boolean" && claim.source_refs.every((reference: any) => object(reference)
      && idPattern.test(reference.source_id) && versionPattern.test(reference.source_version) && text(reference.excerpt, evidenceLimits.excerptCharacters)))
    .map((claim: StoredEvidenceClaim) => assess(claim, base));
  if (claims.length !== saved.length) warnings.push("Some saved claims have invalid metadata and need to be restored before use.");
  // Notable details come right after the subjects: they are the strongest story
  // material. Analyses made before this field existed keep their exact pack.
  const visualText = [...(Array.isArray(analysis.visible_subjects) ? analysis.visible_subjects : []),
    ...(Array.isArray(analysis.notable_details) ? analysis.notable_details : []), analysis.composition, analysis.palette_and_light,
    ...(Array.isArray(analysis.style_observations) ? analysis.style_observations : [])].filter(value => text(value, evidenceLimits.claimCharacters));
  const reelObservations = (reel?.observations || []).slice(0, evidenceLimits.observations / 2);
  const observed = [...[...new Set<string>(visualText)].slice(0, evidenceLimits.observations - reelObservations.length), ...reelObservations];
  const observations: EvidenceClaim[] = observed.slice(0, evidenceLimits.observations).map(value => assess({
    claim_id: `visual-${stableEvidenceHash([analysis_version, value]).slice(0, 24)}`, kind: "observation", text: value,
    region_ids: [], source_refs: [], editor_verified: false, image_version, analysis_version,
  }, base, "visual_analysis"));
  const questions_to_verify = (Array.isArray(analysis.details_to_verify) ? analysis.details_to_verify : []).filter((value: any) => text(value, 1000)).slice(0, 12);
  if (!sources.length) warnings.push("No usable factual sources are attached. Use a visual reading or add checked source extracts instead of inventing history.");
  // Research warnings (no article about this artwork) hold until the editor adds a source of their own.
  else if (!sources.some(source => source.editor_supplied)) {
    for (const warning of Array.isArray(project.research?.warnings) ? project.research.warnings : []) if (text(warning, 400)) warnings.push(warning);
  }
  if (!image_available) warnings.push("The artwork image is unavailable; visual observations cannot be confirmed here.");
  if (observations.length) warnings.push("Model observations are visual suggestions, not verified identities, dates or intentions.");
  if (claims.some(claim => ["insufficient", "stale", "disputed"].includes(claim.state))) warnings.push("Some editorial claims need evidence review before they are used in narration.");
  const source_version = stableEvidenceHash(sources.map(source => [source.source_id, source.source_version]));
  const body = { schema_version: 1 as const, project_id: project.id, image_version, analysis_version, source_version, image_available,
    identity: { artist_label: typeof project.artist === "string" && project.artist ? project.artist : null,
      artwork_title_label: typeof project.artwork_title === "string" && project.artwork_title ? project.artwork_title : null,
      verified: false as const, note: "Project labels identify this editing project; the evidence pack does not authenticate authorship or title." },
    sources, regions, claims, observations, questions_to_verify, warnings, reel: reel?.summary,
    counts: { supported_facts: claims.filter(claim => claim.kind === "fact" && claim.state === "supported").length,
      reviewed_observations: claims.filter(claim => claim.kind === "observation" && claim.state === "reviewed").length,
      interpretations: claims.filter(claim => claim.kind === "interpretation").length,
      needs_review: claims.filter(claim => !["supported", "reviewed"].includes(claim.state)).length } };
  return { ...body, version: stableEvidenceHash(body) };
}

export function validateEvidenceClaims(value: unknown, pack: EvidencePack): StoredEvidenceClaim[] {
  if (!Array.isArray(value) || value.length > evidenceLimits.claims) throw inputError("Supply up to 24 editorial claims.");
  const seen = new Set<string>();
  return value.map((raw: any) => {
    const allowed = ["claim_id", "kind", "text", "region_ids", "source_refs", "editor_verified", "state"];
    if (!object(raw) || Object.keys(raw).some(key => !allowed.includes(key)) || !knownKinds.has(raw.kind)
      || !text(raw.text, evidenceLimits.claimCharacters) || typeof raw.editor_verified !== "boolean"
      || (raw.state !== undefined && raw.state !== "disputed") || !Array.isArray(raw.region_ids) || raw.region_ids.length > evidenceLimits.regionsPerClaim
      || raw.region_ids.some((id: any) => typeof id !== "string" || !pack.regions.some(region => region.region_id === id))
      || new Set(raw.region_ids).size !== raw.region_ids.length || !Array.isArray(raw.source_refs) || raw.source_refs.length > evidenceLimits.references) {
      throw inputError("Each claim needs a valid kind, text, image regions, source references and an explicit editor review flag.");
    }
    const source_refs = raw.source_refs.map((reference: any) => {
      if (!object(reference) || Object.keys(reference).some(key => !["source_id", "source_version", "excerpt"].includes(key))
        || typeof reference.source_id !== "string" || !idPattern.test(reference.source_id)
        || typeof reference.source_version !== "string" || !versionPattern.test(reference.source_version)
        || !text(reference.excerpt, evidenceLimits.excerptCharacters)) throw inputError("Link each quote to a source and its exact evidence version.");
      return { source_id: reference.source_id, source_version: reference.source_version, excerpt: reference.excerpt };
    });
    const content = { kind: raw.kind, text: raw.text.trim(), region_ids: [...raw.region_ids].sort(), source_refs,
      editor_verified: raw.editor_verified, ...(raw.state === "disputed" ? { state: "disputed" as const } : {}) };
    const claim_id = raw.claim_id ?? `claim-${stableEvidenceHash(content).slice(0, 24)}`;
    if (typeof claim_id !== "string" || !idPattern.test(claim_id) || claim_id.startsWith("visual-") || seen.has(claim_id)) throw inputError("Claim identifiers must be unique and must not replace generated visual observations.");
    seen.add(claim_id);
    return { claim_id, ...content, image_version: pack.image_version, analysis_version: pack.analysis_version } as StoredEvidenceClaim;
  });
}
export function evidenceClaimsChanged(previous: unknown, next: StoredEvidenceClaim[]): boolean {
  const sorted = (value: any) => (Array.isArray(value) ? value : []).map((claim: any) => canonical(claim)).sort((a, b) => String(a.claim_id).localeCompare(String(b.claim_id)));
  return stableEvidenceHash(sorted(previous)) !== stableEvidenceHash(sorted(next));
}
