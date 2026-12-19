#!/usr/bin/env node
// Operator CLI for Art Story Video Studio. See tools/studio/README.md.
// Output: JSON on stdout (machine-readable), progress and warnings on stderr.
import fs from "node:fs";
import path from "node:path";
import { StudioClient, StudioError } from "./lib/client.mjs";
import { artMindsHome, installedSettingsPath, readServerInfo, resolveWorkspace, serverHealthy, startServer, stopServer, processAlive, workspacePaths } from "./lib/workspace.mjs";
import { resolveBrief, resolveScript } from "./lib/story-refs.mjs";
import { renderOptions } from "./lib/render-options.mjs";
import { latestSnapshot, matchLedger, readExport, readFeedMetrics, report as analyticsReport, saveSnapshot, setFeedMetrics } from "./lib/analytics.mjs";
import { LEDGER_FILE, addEntry, entryFromProject, musicRotation, paintingUsed, readLedger, updateEntry } from "./lib/ledger.mjs";

const USAGE = `Usage: node tools/studio/studio.mjs <command> ...

Workspace (a slug under ${path.join(artMindsHome(), "productions")} or a directory):
  start  <ws> [--port N] [--no-settings]    start or reuse the workspace's Studio
  stop   <ws>                                stop only the server this workspace started
  status <ws>
  api    <ws> <METHOD> <route> [json|@file]  call the API, print the JSON answer
  upload <ws> <route> <file> [--field k=v]... [--file-field name]
  wait   <ws> <project>                      wait until the project's job ends
  render <ws> <project> [json|@file]         POST /render without a client timeout
  proof  <ws> <project>                      proof sheet of the current render -> <ws>/proof/proof-<render>.png

Story and regions (dry run unless --write; readable references, see tools/studio/README.md):
  regions  <ws> <project>                    region list + numbered sheet in <ws>/proof/regions.jpg
  analysis <ws> <project> <changes.json> [--write]   correct boxes, labels, subjects
  story    <ws> <project> brief|script <file.json> [--write] [--wps 2.9] [--json]

Ledger (${path.join(artMindsHome(), LEDGER_FILE)}):
  ledger list [--json]
  ledger check <artist> <title>              has this painting been made before?
  ledger music [--dir D]                     tracks, least recently used first
  ledger add <entry.json>
  ledger from-project <ws> <project> --slug S [--series X] [--music T] [--voice F] [--output D] [--write]
  ledger set <slug> key=value...

Channel analytics (YouTube Studio > Content > Export, folder of CSV files):
  analytics import <export folder>           save a dated snapshot, show unmatched videos
  analytics link [--write]                   copy video ids into ledger entries matched by title
  analytics set <youtube id> viewed_vs_swiped=<pct> [engaged_views=<n>]   value read in YouTube Studio
  analytics report [--by format|series|month|duration] [--kind short|long|all] [--min-age 7] [--snapshot F]`;

function parse(argv) {
  const positional = [], options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const key = arg.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith("--") ? true : (i++, next);
    if (key === "field") (options.field ||= []).push(value);
    else options[key] = value;
  }
  return { positional, options };
}

const print = value => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
const note = text => process.stderr.write(text + "\n");

function readBody(arg) {
  if (arg === undefined || arg === "-") return undefined;
  const text = arg.startsWith("@") ? fs.readFileSync(arg.slice(1), "utf8").replace(/^﻿/, "") : arg;
  try { return JSON.parse(text); } catch (error) { throw new Error(`The request body is not JSON: ${error.message}`); }
}

async function clientFor(name) {
  const dir = resolveWorkspace(name);
  const info = readServerInfo(dir);
  if (!info || !processAlive(info.pid) || !await serverHealthy(info)) throw new Error(`No running Studio in ${dir}. Run: start ${name}`);
  return new StudioClient({ port: info.port });
}

const ledgerFile = () => path.join(artMindsHome(), LEDGER_FILE);

async function ledgerCommand([action, ...rest], options) {
  const file = ledgerFile();
  if (action === "list") {
    const { entries, problems } = readLedger(file);
    problems.forEach(problem => note(`ledger: ${problem}`));
    if (options.json) return print(entries);
    for (const e of entries) note(`${e.date}  ${e.kind.padEnd(5)} ${(e.series || e.format || "-").padEnd(20)} ${(e.music || "-").padEnd(42)} ${e.slug}`);
    return print({ count: entries.length, problems: problems.length });
  }
  if (action === "check") {
    const [artist, title] = rest;
    if (!artist || !title) throw new Error("ledger check <artist> <title>");
    const { entries } = readLedger(file);
    // Projects of the installed app (read only): older videos were made there, before the ledger.
    const appProjects = path.join(path.dirname(installedSettingsPath()), "projects");
    const installed = fs.existsSync(appProjects) ? fs.readdirSync(appProjects).flatMap(id => {
      try {
        const project = JSON.parse(fs.readFileSync(path.join(appProjects, id, "project.json"), "utf8"));
        return [{ slug: `app:${id}`, date: String(project.created_at || "").slice(0, 10), title: project.artwork_title || "",
          kind: "short", paintings: [{ artist: String(project.artist || ""), title: String(project.artwork_title || "") }] }];
      } catch { return []; }
    }) : [];
    return print({ used: paintingUsed(entries, { artist, title }).map(e => ({ slug: e.slug, date: e.date, title: e.title })),
      installed_app: paintingUsed(installed, { artist, title }).map(e => ({ project: e.slug, created: e.date, title: e.title })) });
  }
  if (action === "music") {
    const { entries } = readLedger(file);
    const dir = options.dir || path.join(process.env.USERPROFILE || "", "Music");
    return print(musicRotation(entries, dir));
  }
  if (action === "add") return print(addEntry(file, readBody(`@${rest[0]}`)));
  if (action === "set") {
    const [slug, ...pairs] = rest;
    const changes = Object.fromEntries(pairs.map(pair => {
      const at = pair.indexOf("=");
      if (at < 1) throw new Error(`Expected key=value, got ${pair}`);
      const key = pair.slice(0, at), raw = pair.slice(at + 1);
      const value = raw === "null" ? null : ["duration_s", "words"].includes(key) ? Number(raw) : raw;
      return [key, value];
    }));
    return print(updateEntry(file, slug, changes));
  }
  if (action === "from-project") {
    const [ws, projectId] = rest;
    if (!options.slug) throw new Error("--slug is required");
    const project = await (await clientFor(ws)).get(`/api/projects/${projectId}`);
    const entry = entryFromProject(project, { slug: options.slug, series: options.series, music: options.music,
      voice_file: options.voice, output_dir: options.output, format: options.format, notes: options.notes });
    if (!options.write) { note("Dry run: add --write to save it."); return print(entry); }
    return print(addEntry(file, entry));
  }
  throw new Error(USAGE);
}

async function analyticsCommand([action, ...rest], options) {
  const home = artMindsHome();
  const { entries, problems } = readLedger(ledgerFile());
  problems.forEach(problem => note(`ledger: ${problem}`));
  if (action === "import") {
    if (!rest[0]) throw new Error("analytics import <export folder>");
    const snapshot = readExport(rest[0]);
    const saved = saveSnapshot(home, snapshot);
    const matched = matchLedger(snapshot.videos, entries);
    const unmatched = matched.filter(item => !item.entry && item.video.published && item.video.published >= (entries[0]?.date ?? "9999"));
    note(`${snapshot.videos.length} videos, window ${snapshot.window.from} .. ${snapshot.window.through}; ${saved.saved ? "saved" : "already saved"}: ${saved.file}`);
    note(`${matched.filter(item => item.entry).length} matched to the ledger (${matched.filter(item => item.matched_by === "title").length} by title only).`);
    unmatched.forEach(item => note(`not in ledger: ${item.video.published} ${item.video.youtube_video_id} ${item.video.title}`));
    return print({ snapshot: saved.file, saved: saved.saved, videos: snapshot.videos.length, window: snapshot.window,
      matched: matched.filter(item => item.entry).length, unmatched_since_ledger_start: unmatched.map(item => item.video.youtube_video_id) });
  }
  if (action === "set") {
    const [id, ...pairs] = rest;
    return print({ youtube_video_id: id, ...setFeedMetrics(home, id, pairs) });
  }
  const snapshotFile = options.snapshot || latestSnapshot(home);
  const snapshot = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
  if (action === "link") {
    const links = matchLedger(snapshot.videos, entries).filter(item => item.matched_by === "title" && !item.entry.youtube_video_id);
    links.forEach(item => note(`${item.entry.slug} <- ${item.video.youtube_video_id} (${item.video.title})`));
    if (options.write) for (const item of links) updateEntry(ledgerFile(), item.entry.slug, { youtube_video_id: item.video.youtube_video_id });
    else if (links.length) note("Dry run: add --write to save these ids.");
    return print({ linked: options.write ? links.length : 0, candidates: links.length });
  }
  if (action === "report") {
    const result = analyticsReport(snapshot, entries, { by: options.by || "format", kind: options.kind || "short", minAgeDays: options["min-age"] !== undefined ? Number(options["min-age"]) : undefined, feed: readFeedMetrics(home) });
    note(`${path.basename(snapshotFile)}: ${result.compared} ${result.kind} videos at least ${result.min_age_days} days old (excluded: ${result.excluded.too_recent} too recent).`);
    note(`${"group".padEnd(24)} ${"n".padStart(3)} ${"views".padStart(7)} ${"viewed%".padStart(8)} ${"watch s".padStart(8)} ${"subs/1k".padStart(8)} ${"swipe%".padStart(7)}`);
    for (const row of result.rows) note(`${row.group.slice(0, 24).padEnd(24)} ${String(row.n).padStart(3)} ${String(row.median_views ?? "-").padStart(7)} ${String(row.median_viewed_pct ?? "-").padStart(8)} ${String(row.median_watched_s ?? "-").padStart(8)} ${String(row.subs_per_1k ?? "-").padStart(8)} ${String(row.median_viewed_vs_swiped ?? "-").padStart(7)}${row.feed_n && row.feed_n < row.n ? `(${row.feed_n})` : ""}${row.insufficient ? "  (n<4: not comparable)" : ""}`);
    note(result.note);
    if (!options.json) for (const row of result.rows) delete row.videos;
    return print(result);
  }
  throw new Error("analytics import|link|report");
}

async function main(argv) {
  const { positional: [command, ...rest], options } = parse(argv);
  switch (command) {
    case "start": {
      const dir = resolveWorkspace(rest[0]);
      const info = await startServer(dir, { port: options.port ? Number(options.port) : undefined, settingsFrom: options["no-settings"] ? null : installedSettingsPath() });
      if (info.copiedSettings) note("Copied the installed app's settings (saved keys, music folder) into this workspace.");
      return print({ workspace: dir, url: `http://127.0.0.1:${info.port}`, ...info });
    }
    case "stop": return print(await stopServer(resolveWorkspace(rest[0])));
    case "status": {
      const dir = resolveWorkspace(rest[0]);
      const info = readServerInfo(dir);
      return print({ workspace: dir, exists: fs.existsSync(dir), server: info, running: Boolean(info && processAlive(info.pid) && await serverHealthy(info)) });
    }
    case "api": {
      const [ws, method, route, body] = rest;
      if (!method || !route) throw new Error(USAGE);
      return print(await (await clientFor(ws)).request(method.toUpperCase(), route, { json: readBody(body) }));
    }
    case "upload": {
      const [ws, route, file] = rest;
      if (!file || !fs.existsSync(file)) throw new Error(`upload needs an existing file: ${file}`);
      const fields = Object.fromEntries((options.field || []).map(pair => { const at = pair.indexOf("="); return [pair.slice(0, at), pair.slice(at + 1)]; }));
      return print(await (await clientFor(ws)).request("POST", route, { file, fields, fileField: options["file-field"] || "file" }));
    }
    case "wait": {
      const job = await (await clientFor(rest[0])).waitForProject(rest[1], { onProgress: job => note(`${job.operation || job.kind || "job"}: ${job.stage || job.state} (${job.elapsed_seconds ?? "?"} s)`) });
      return print(job);
    }
    case "render": {
      const [ws, projectId, body] = rest;
      const client = await clientFor(ws);
      const started = Date.now();
      // The same defaults as the app's render button: without them the server
      // renders a final MP4 with no captions burned in.
      const options = renderOptions(await client.get(`/api/projects/${projectId}`), readBody(body) ?? {});
      note(`Render options: ${JSON.stringify(options)}`);
      const project = await client.post(`/api/projects/${projectId}/render`, options);
      const render = project?.render || {};
      note(`Render finished in ${Math.round((Date.now() - started) / 1000)} s.`);
      return print({ render_id: render.render_id, filename: render.filename, duration_seconds: render.duration_seconds, resolution: render.resolution,
        profile: render.profile, validated: render.validated, captions_burned: render.captions_burned, headline: render.headline?.text ?? null, loudness: render.sound_mix_report?.output ?? null });
    }
    case "regions": {
      const [ws, projectId] = rest;
      const client = await clientFor(ws);
      const project = await client.get(`/api/projects/${projectId}`);
      const regions = project.analysis?.result?.regions || [];
      const sheet = await client.request("GET", `/api/projects/${projectId}/analysis/regions.jpg`, { raw: true });
      const output = path.join(workspacePaths(resolveWorkspace(ws)).proof, "regions.jpg");
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, sheet.body);
      regions.forEach((r, i) => note(`${String(i + 1).padStart(2)} ${r.id.padEnd(14)} z${Number(r.recommended_zoom_vertical || 0).toFixed(2)} [${[r.x, r.y, r.width, r.height].map(v => Number(v).toFixed(3)).join(",")}] ${r.label}`));
      return print({ sheet: output, regions: regions.map(r => ({ id: r.id, label: r.label, box: [r.x, r.y, r.width, r.height], zoom_vertical: r.recommended_zoom_vertical, source: r.source })) });
    }
    case "analysis": {
      const [ws, projectId, file] = rest;
      const client = await clientFor(ws);
      const changes = readBody(`@${file}`);
      const result = await client.put(`/api/projects/${projectId}/analysis`, { changes: changes.changes ?? changes, dry_run: !options.write });
      result.warnings?.forEach(w => note(`warning: ${w}`));
      if (!options.write) note("Dry run: add --write to apply (this retires the script and captions built on the old regions).");
      const { project, ...report } = result;
      return print(report);
    }
    case "story": {
      const [ws, projectId, kind, file] = rest;
      if (!["brief", "script"].includes(kind) || !file) throw new Error("story <ws> <project> brief|script <file.json> [--write]");
      const client = await clientFor(ws);
      const pack = await client.get(`/api/projects/${projectId}/evidence`);
      const input = readBody(`@${file}`);
      const body = kind === "brief" ? resolveBrief(pack, input) : resolveScript(pack, input);
      let result;
      try { result = await client.put(`/api/projects/${projectId}/story/${kind}`, { ...body, dry_run: !options.write }); }
      catch (error) { if (error instanceof StudioError && error.status === 422 && error.data) result = error.data; else throw error; }
      const { project, ...report } = result;
      report.issues?.forEach(issue => note(`ISSUE: ${issue}`));
      report.preferences?.forEach(item => note(`wish: ${item}`));
      if (kind === "script" && report.words !== undefined) {
        // Measured on delivered Shorts: the ElevenLabs Joseff takes speak about 2.9 words per second.
        const wps = Number(options.wps) || 2.9;
        note(`${report.words} words (app target ${report.word_target?.minimum}-${report.word_target?.maximum}), ~${(report.words / wps).toFixed(1)} s at ${wps} words/s (+1.5 s ending), turn at ${report.turn_position}`);
        for (const beat of report.camera || []) {
          note(`#${beat.beat} ${String(beat.role).padEnd(7)} ${beat.region_id} (${beat.region_label})`);
          for (const sentence of beat.sentences) note(`     ${sentence.names ? "-> " + sentence.names.label : "   "} | ${sentence.text}`);
        }
      }
      if (!report.saved) note(options.write ? "Not saved." : "Dry run: add --write to save.");
      if (options.out) fs.writeFileSync(options.out, JSON.stringify(body, null, 2), "utf8");
      if (!report.saved && report.issues?.length) process.exitCode = 2;
      if (!options.json) delete report.camera; // already printed above; --json keeps it
      return print(report);
    }
    case "proof": {
      const [ws, projectId] = rest;
      const client = await clientFor(ws);
      const report = await client.post(`/api/projects/${projectId}/proof`, {});
      const sheet = await client.request("GET", report.sheet, { raw: true });
      const output = path.join(workspacePaths(resolveWorkspace(ws)).proof, `proof-${String(report.render_id || "render").slice(0, 8)}.png`);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, sheet.body);
      note(`first strong change by ${report.first_strong_change_by_seconds ?? "-"} s, longest still ${report.longest_still_seconds} s, ${report.duration_seconds} s`);
      report.warnings?.forEach(warning => note(`warning: ${warning}`));
      return print({ sheet: output, first_strong_change_by_seconds: report.first_strong_change_by_seconds, longest_still_seconds: report.longest_still_seconds,
        duration_seconds: report.duration_seconds, warnings: report.warnings, strong_changes: report.strong_changes, still_stretches: report.still_stretches });
    }
    case "ledger": return ledgerCommand(rest, options);
    case "analytics": return analyticsCommand(rest, options);
    default: process.stdout.write(USAGE + "\n"); if (command && command !== "help") process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch(error => {
  note(error instanceof StudioError ? error.message : (error?.message || String(error)));
  process.exitCode = 1;
});
