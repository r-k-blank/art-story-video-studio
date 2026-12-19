// Lets an editor write a brief or narration with readable references, then turns
// them into the exact ids the Studio validators expect:
//   "region": "Rider's face"              -> region_id / opening_region_id
//   "region": "p2:Bowl of vegetables"     -> region_id on painting 2 of a reel
//   "claims": ["The rider turns his head"] -> claim_ids (text prefix or exact id)
//   "payoff_claims": [...]                -> payoff_claim_ids (hooks only)
//   "quotes": ["exact sentence", {"source": "Title", "quote": "..."}] -> source_refs
// The server still validates everything; this module only resolves names.

const fold = value => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFKC")
  .replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―−]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();

export class ReferenceError extends Error {}

function pick(kind, wanted, candidates, text) {
  const key = fold(wanted);
  const exact = candidates.filter(item => fold(text(item)) === key);
  if (exact.length === 1) return exact[0];
  const prefixed = candidates.filter(item => fold(text(item)).startsWith(key));
  if (exact.length > 1 || prefixed.length > 1) throw new ReferenceError(`${kind} "${wanted}" is ambiguous: ${(exact.length > 1 ? exact : prefixed).map(text).slice(0, 6).join(" | ")}`);
  if (prefixed.length === 1) return prefixed[0];
  throw new ReferenceError(`No ${kind} matches "${wanted}". Known: ${candidates.map(text).slice(0, 30).join(" | ")}`);
}

export function resolveRegion(pack, reference) {
  const regions = (pack.regions || []).filter(region => region.box);
  if (regions.some(region => region.region_id === reference)) return reference;
  const match = String(reference).match(/^(p[2-9]):\s*(.+)$/);
  const painting = match ? match[1] : null, label = match ? match[2] : reference;
  const candidates = regions.filter(region => painting ? region.region_id.startsWith(`${painting}:`) : !/^p\d+:/.test(region.region_id));
  return pick("region", label, candidates, region => region.label).region_id;
}

export function resolveClaims(pack, references) {
  const claims = [...(pack.claims || []), ...(pack.observations || [])];
  return (references || []).map(reference => claims.some(claim => claim.claim_id === reference) ? reference
    : pick("claim", reference, claims, claim => claim.text).claim_id);
}

/** A quote is attributed to the source whose text contains it word for word (accents and quotes folded). */
export function resolveQuotes(pack, references) {
  const sources = (pack.sources || []).filter(source => !source.conflicting);
  return (references || []).map(reference => {
    const quote = typeof reference === "string" ? reference : reference?.quote;
    if (typeof quote !== "string" || !quote.trim()) throw new ReferenceError("A quote must be text.");
    const named = typeof reference === "object" && reference.source ? [pick("source", reference.source, sources, source => source.title)] : sources;
    const found = named.find(source => fold(source.full_text ?? source.extract).includes(fold(quote)));
    if (!found) throw new ReferenceError(`No source contains the quote word for word: "${quote.slice(0, 90)}"`);
    return { source_id: found.source_id, quote };
  });
}

function resolveItem(pack, item, fields) {
  const result = { ...item };
  if ("region" in result) { result[fields.region] = resolveRegion(pack, result.region); delete result.region; }
  if ("claims" in result) { result.claim_ids = resolveClaims(pack, result.claims); delete result.claims; }
  if ("payoff_claims" in result) { result.payoff_claim_ids = resolveClaims(pack, result.payoff_claims); delete result.payoff_claims; }
  if ("quotes" in result) { result.source_refs = resolveQuotes(pack, result.quotes); delete result.quotes; }
  return result;
}

/** { brief: {..., hooks: [...]}, selected_hook_id? } with readable references. */
export function resolveBrief(pack, input) {
  if (!input?.brief || !Array.isArray(input.brief.hooks)) throw new ReferenceError("Expected { brief: { central_question, insight, recommended_id, hooks: [...] } }.");
  const errors = [], hooks = input.brief.hooks.map((hook, index) => {
    try { return resolveItem(pack, hook, { region: "opening_region_id" }); } catch (error) { errors.push(`hooks[${index}]: ${error.message}`); return hook; }
  });
  if (errors.length) throw new ReferenceError(errors.join("\n"));
  return { ...input, brief: { ...input.brief, hooks } };
}

/** { title, beats: [...], metadata? } with readable references; the script is the beats joined unless given. */
export function resolveScript(pack, input) {
  if (!Array.isArray(input?.beats)) throw new ReferenceError("Expected { title, beats: [{ role, excerpt, region, claims, quotes }], metadata? }.");
  const errors = [], beats = input.beats.map((beat, index) => {
    try {
      const resolved = resolveItem(pack, beat, { region: "region_id" });
      return { claim_ids: [], ...resolved };
    } catch (error) { errors.push(`beats[${index}]: ${error.message}`); return beat; }
  });
  if (errors.length) throw new ReferenceError(errors.join("\n"));
  return { ...input, beats };
}
