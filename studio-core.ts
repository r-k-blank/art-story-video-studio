import crypto from "node:crypto";

export function inputError(message: string, status = 400): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

export function parseSrt(value: string): { start: number; end: number; text: string }[] {
  const blocks = value.replace(/\r/g, "").trim().split(/\n\s*\n/);
  const stamp = (h: string, m: string, s: string, ms: string) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
  let previousEnd = 0;
  return blocks.map((block, index) => {
    const lines = block.split("\n");
    if (/^\d+$/.test(lines[0].trim())) lines.shift();
    const match = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})\s*-->\s*(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})\s*$/.exec(lines.shift()?.trim() || "");
    if (!match) throw inputError(`Invalid timestamp in caption ${index + 1}. Use HH:MM:SS,mmm --> HH:MM:SS,mmm.`);
    const start = stamp(...match.slice(1, 5) as [string, string, string, string]);
    const end = stamp(...match.slice(5, 9) as [string, string, string, string]);
    const text = lines.join("\n").trim();
    if (!text || end <= start || start < previousEnd - 0.001) throw inputError(`Caption ${index + 1} is empty, overlaps another caption, or has an invalid duration.`);
    previousEnd = end;
    return { start, end, text };
  });
}

export function invalidate(project: any, level: "research" | "package" | "captions" | "render"): void {
  if (level === "research") { project.research = null; project.analysis = null; }
  if (["research", "package"].includes(level)) {
    project.package = null;
    project.creative_source_beats = null;
    project.editorial_source_beats = null;
    project.editorial_direction = null;
  }
  if (level !== "render") {
    project.effects_report = null;
    project.camera_plan_previous = null;
    project.captions = null;
    project.caption_alignment_warning = null;
    project.editorial_timeline = null;
    project.editing_report = null;
  }
  // Preserve the last valid file on disk; only current results are offered in the UI.
  project.render = null;
}

export function fingerprint(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function mapConcurrent<T, R>(items: T[], limit: number, action: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await action(items[index]);
    }
  }));
  return results;
}
