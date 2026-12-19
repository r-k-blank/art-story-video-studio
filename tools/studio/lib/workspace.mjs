// Durable production workspaces and the isolated Studio server that runs in each.
// Layout: <home>/productions/<slug>/{data,src,proof,notes.md,server.json,server.log}
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rawRequest } from "./client.mjs";

// tools/studio/lib → repository root
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const SLUG = /^[a-z0-9][a-z0-9-]{1,79}$/;

/** Root of all productions and the ledger. ARTMINDS_HOME overrides it (tests use a temp dir). */
export function artMindsHome(env = process.env) {
  return path.resolve(env.ARTMINDS_HOME || path.join(env.USERPROFILE || os.homedir(), "Videos", "ArtMinds"));
}

/** Settings of the installed app, copied once so a workspace can use the saved (DPAPI) keys of the same Windows user. */
export function installedSettingsPath(env = process.env) {
  return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "studio.artstory.video", "settings.json");
}

/** Turns "Jacques-Louis David: Napoleon" into "jacques-louis-david-napoleon". */
export function slugify(text) {
  return String(text).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "");
}

/** Accepts a slug (resolved under <home>/productions) or an existing directory path. */
export function resolveWorkspace(name, env = process.env) {
  if (!name) throw new Error("Name the workspace: a slug such as 2026-12-17-bruegel-census, or a directory.");
  const text = String(name);
  if (/[\\/]/.test(text) || path.isAbsolute(text)) return path.resolve(text);
  if (!SLUG.test(text)) throw new Error(`"${text}" is not a workspace slug (lowercase letters, digits and dashes).`);
  return path.join(artMindsHome(env), "productions", text);
}

export function workspacePaths(dir) {
  return { dir, data: path.join(dir, "data"), src: path.join(dir, "src"), proof: path.join(dir, "proof"),
    notes: path.join(dir, "notes.md"), server: path.join(dir, "server.json"), log: path.join(dir, "server.log") };
}

export function ensureWorkspace(dir, { settingsFrom } = {}) {
  const paths = workspacePaths(dir);
  for (const folder of [paths.data, paths.src, paths.proof]) fs.mkdirSync(folder, { recursive: true });
  if (!fs.existsSync(paths.notes)) fs.writeFileSync(paths.notes, `# ${path.basename(dir)}\n\nCreated ${new Date().toISOString().slice(0, 10)}.\n`, "utf8");
  const settingsTarget = path.join(paths.data, "settings.json");
  let copiedSettings = false;
  if (settingsFrom && !fs.existsSync(settingsTarget) && fs.existsSync(settingsFrom)) {
    fs.copyFileSync(settingsFrom, settingsTarget); // read-only use of the source; never written back
    copiedSettings = true;
  }
  return { ...paths, copiedSettings };
}

export function readServerInfo(dir) {
  try { return JSON.parse(fs.readFileSync(workspacePaths(dir).server, "utf8")); } catch { return null; }
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

/** True when the port answers as a Studio whose data directory is this workspace. */
export async function serverHealthy(info, timeoutMs = 3000) {
  if (!info?.port) return false;
  try {
    const answer = await rawRequest({ port: info.port, route: "/desktop-ready", timeoutMs });
    return answer.status === 200 && answer.body.toString("utf8").startsWith("art-story-video-studio:")
      && (!info.instance_id || answer.body.toString("utf8").endsWith(`:${info.instance_id}`));
  } catch { return false; }
}

/**
 * Starts (or reuses) the workspace's Studio. The server runs as one node process
 * (node --import tsx server.ts) so stop() can end it without a process tree.
 */
export async function startServer(dir, { port, settingsFrom = installedSettingsPath(), env = process.env, waitMs = 90000, node = process.execPath } = {}) {
  const paths = ensureWorkspace(dir, { settingsFrom });
  const previous = readServerInfo(dir);
  if (previous && processAlive(previous.pid) && await serverHealthy(previous)) return { ...previous, reused: true, copiedSettings: paths.copiedSettings };
  const chosenPort = port || await freePort();
  const instanceId = `workspace-${path.basename(dir)}-${Date.now().toString(36)}`;
  const log = fs.openSync(paths.log, "a");
  const child = spawn(node, ["--import", "tsx", "server.ts"], {
    cwd: REPO_ROOT, detached: true, windowsHide: true, stdio: ["ignore", log, log],
    env: { ...env, PORT: String(chosenPort), ART_VIDEO_DATA_DIR: paths.data, ART_VIDEO_INSTANCE_ID: instanceId },
  });
  child.unref();
  fs.closeSync(log);
  const info = { pid: child.pid, port: chosenPort, instance_id: instanceId, data_dir: paths.data, repo: REPO_ROOT, started_at: new Date().toISOString() };
  fs.writeFileSync(paths.server, JSON.stringify(info, null, 2), "utf8");
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!processAlive(child.pid)) throw new Error(`The Studio server exited during start. See ${paths.log}.`);
    if (await serverHealthy(info, 2000)) return { ...info, reused: false, copiedSettings: paths.copiedSettings };
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`The Studio server did not answer within ${Math.round(waitMs / 1000)} s. See ${paths.log}.`);
}

/** Stops only the server this workspace started (its recorded pid and instance id). */
export async function stopServer(dir) {
  const info = readServerInfo(dir);
  if (!info) return { stopped: false, reason: "No server was started in this workspace." };
  if (!processAlive(info.pid)) { fs.rmSync(workspacePaths(dir).server, { force: true }); return { stopped: false, reason: "The recorded server had already exited." }; }
  if (!await serverHealthy(info)) return { stopped: false, reason: `Process ${info.pid} no longer answers as this workspace's Studio; it was left running.` };
  process.kill(info.pid);
  for (let i = 0; i < 40 && processAlive(info.pid); i++) await new Promise(resolve => setTimeout(resolve, 250));
  if (processAlive(info.pid)) return { stopped: false, reason: `Process ${info.pid} did not exit.` };
  fs.rmSync(workspacePaths(dir).server, { force: true });
  return { stopped: true, pid: info.pid };
}
