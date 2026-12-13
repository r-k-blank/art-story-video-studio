export const evidenceLimits = { claims: 24, claimCharacters: 1000, references: 3, excerptCharacters: 1200,
  regionsPerClaim: 6, sources: 20, sourceCharacters: 15000, observations: 24 } as const;
/** Roles of the story passages, in story order: the hook opens a question, the
 * reward and details build toward it, the turn changes how the scene reads, and
 * the payoff answers it and states the painting's idea. */
export const NARRATIVE_ROLES = ["hook", "reward", "context", "detail", "turn", "payoff"] as const;
export type NarrativeRole = typeof NARRATIVE_ROLES[number];
export type ClaimKind = "observation" | "fact" | "interpretation";
export type ClaimState = "supported" | "reviewed" | "unverified" | "insufficient" | "stale" | "disputed";
export type SourceReference = { source_id: string; source_version: string; excerpt: string };
export type EvidenceClaimInput = { claim_id?: string; kind: ClaimKind; text: string; region_ids: string[];
  source_refs: SourceReference[]; editor_verified: boolean; state?: "disputed" };
export type StoredEvidenceClaim = Omit<EvidenceClaimInput, "claim_id"> & { claim_id: string; image_version: string; analysis_version: string };
export type EvidenceClaim = Omit<StoredEvidenceClaim, "state"> & { state: ClaimState; issues: string[]; support_note: string; origin: "editor" | "visual_analysis" };
/** `full_text` (the whole article, when research kept it) is only searched for the passages the editor's directives point at. */
export type EvidenceSource = { source_id: string; source_version: string; title: string; url: string; extract: string;
  conflicting: boolean; editor_supplied: boolean; full_text?: string };
export type EvidenceRegion = { region_id: string; label: string; region_version: string;
  box: { x: number; y: number; width: number; height: number } | null };
export type EvidencePack = {
  schema_version: 1; project_id: string; version: string; image_version: string; analysis_version: string; source_version: string;
  identity: { artist_label: string | null; artwork_title_label: string | null; verified: false; note: string };
  image_available: boolean; sources: EvidenceSource[]; regions: EvidenceRegion[]; claims: EvidenceClaim[]; observations: EvidenceClaim[];
  questions_to_verify: string[]; warnings: string[]; counts: { supported_facts: number; reviewed_observations: number; interpretations: number; needs_review: number };
  /** What the editor's directives point at (their hook, Include: items): the source passages that mention
   * them stay quotable past the extract budget. Not part of `version`, so editing the notes never stales a brief. */
  focus?: string[];
  /** An artist reel's paintings in order (painting 1 is the project's own image); absent for one painting. */
  reel?: { paintings: { id: string; title: string; year: string | null }[] };
};
