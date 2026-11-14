import { parseArgs } from "node:util";
import { DEFAULT_MYVOICE_ROOT, DEFAULT_MYVOICE_VOICE_ID, inspectMyVoiceInstallation } from "../myvoice-installation.js";

const { values } = parseArgs({ options: {
  root: { type: "string" }, voice: { type: "string" },
  "files-only": { type: "boolean", default: false }, help: { type: "boolean", default: false },
} });
if (values.help) {
  console.log("Check MyVoice without synthesis or downloads.\nUsage: npm run voice:check -- [--root D:/MyVoice] [--voice UUID] [--files-only]\nDefault: files, reference fingerprint and offline CPU import checks. Output: JSON; exit 0 when ready, 1 when attention is needed.");
} else {
  const result = await inspectMyVoiceInstallation({
    root: values.root ?? process.env.ART_VIDEO_MYVOICE_DIR ?? DEFAULT_MYVOICE_ROOT,
    voiceId: values.voice ?? process.env.ART_VIDEO_MYVOICE_VOICE_ID ?? DEFAULT_MYVOICE_VOICE_ID,
    checkEngines: !values["files-only"],
  });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ready ? 0 : 1;
}
