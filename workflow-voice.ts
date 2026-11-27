import { randomInt, randomUUID } from "node:crypto";
import { MyVoiceProvider, myVoiceRequestPayloadSHA256 } from "./myvoice-provider.js";
import { VoiceMediaStore, type VoiceMediaDependencies } from "./voice-media.js";
import { voiceTextSHA256 } from "./voice-manifest.js";
import { inspectMyVoiceInstallation } from "./myvoice-installation.js";
import { inputError } from "./studio-core.js";
import { preparePronunciation } from "./pronunciation.js";
import { pronunciationCurrent } from "./voice-pronunciation.js";
import { compileVoiceDirection, DEFAULT_DIRECTION_INTENSITY, JOSEFF_VOICE_ID } from "./voice-director.js";
import { voiceJobMatchesIntent } from "./voice-revision-intent.js";
type Provider = Pick<MyVoiceProvider, "status" | "plan" | "gpuPreflight" | "releaseRuntime" | "submit" | "job" | "audio" | "cancel">;
type Dependencies = { configuration: () => { root: string; voiceId: string }; loadProject: (id: string) => any;
  saveProject: (project: any) => void; projectDirectory: (id: string) => string;
  providerFactory?: (configuration: any) => Provider;
  mediaFactory?: (dependencies: VoiceMediaDependencies) => Pick<VoiceMediaStore, "prepare" | "stageForPreview">;
  inspectInstallation?: typeof inspectMyVoiceInstallation;
  waitForPoll?: (signal: AbortSignal) => Promise<void> };
const pause = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(inputError("Workflow voice waiting cancelled.", 409));
  const abort = () => { clearTimeout(timer); reject(inputError("Workflow voice waiting cancelled.", 409)); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 1500); signal.addEventListener("abort", abort, { once: true });
});
export function workflowVoiceServices(deps: Dependencies) {
  const createProvider = deps.providerFactory ?? (config => new MyVoiceProvider(config));
  const expected = (operation: any) => createProvider({ ...deps.configuration(), expectedDataRootId: operation.data_root_id,
    expectedReferenceSha256: operation.voice.reference_sha256 });
  const verifySource = async (operation: any, signal?: AbortSignal) => {
    const config = deps.configuration(), status = await expected(operation).status(signal);
    const installation = await (deps.inspectInstallation ?? inspectMyVoiceInstallation)({ root: config.root, voiceId: config.voiceId, checkEngines: false, signal });
    return { voice_id: status.voice.id, reference_sha256: status.voice.reference_sha256, data_root_id: status.identity.data_root_id,
      catalog_sha256: status.catalog_sha256, source_sha256: installation.identity?.source_sha256 };
  };
  const media = deps.mediaFactory ? deps.mediaFactory({ ...deps, verifySource }) : new VoiceMediaStore({ ...deps, verifySource });
  const wait = deps.waitForPoll ?? pause;
  return {
    /** `slot` names the durable operation record: a hook variant synthesizes its
     * new hook in its own slot, so the run's full-voice slot stays free. */
    async run({ record, project, signal, checkpoint }: any, slot: "voice_operation" | "variant_hook_operation" = "voice_operation") {
      if (slot === "voice_operation" && record.mode === "approved-continuation" && project.audio_filename
        && (!project.voice_manifest || (project.voice_manifest.script_sha256 === voiceTextSHA256(project.package?.script || "")
          && pronunciationCurrent(project, project.voice_manifest.pronunciation)))) return;
      if (typeof project.package?.script !== "string" || !project.package.script.trim() || Array.from(project.package.script).length > 2000) throw inputError("Edit the complete draft to fit the 2,000-character voice limit; it will not be truncated.");
      if (project.package.script !== project.package.script.trim()) throw inputError("Remove leading and trailing whitespace from the complete script before local voice planning.");
      const pronunciation = preparePronunciation(project.package.script, project.pronunciation?.entries ?? []);
      const config = { ...deps.configuration() }; let operation = record[slot];
      const variantVoice = project.hook_variant?.control?.voice_request as { seed?: number | null; speed?: number | null } | undefined;
      if (operation && (voiceTextSHA256(project.package.script) !== operation.script_sha256 || !pronunciationCurrent(project, operation.pronunciation)
        || config.root !== operation.configuration.root || config.voiceId !== operation.configuration.voiceId
        || operation.payload?.text !== pronunciation.spoken_text || operation.payload?.voice_id !== config.voiceId || operation.payload?.engine !== "indextts"
        || operation.payload.external_request_id !== `studio:${project.id}:${operation.operation_id}`
        || myVoiceRequestPayloadSHA256(JSON.stringify(operation.payload)) !== operation.payload_sha256
        || (operation.pronunciation && operation.spoken_sha256 !== pronunciation.spoken_sha256))) throw inputError("The workflow voice dependencies or frozen request changed. Start a new run.", 409);
      if (!operation) {
        const provider = createProvider(config), status = await provider.status(signal);
        let gpu = await provider.gpuPreflight("indextts", signal);
        if (!gpu.ready && gpu.code === "runtime_release_required") { await provider.releaseRuntime(signal); gpu = await provider.gpuPreflight("indextts", signal); }
        if (!gpu.ready) throw inputError("The GPU is not ready for this local voice run. Free GPU memory and resume the saved run.", 409);
        const canonicalPlan = await provider.plan({ text: pronunciation.spoken_text, engine: "indextts", mode: "manual" }, signal);
        const beats = Array.isArray(project.package.story?.narrative_beats) ? project.package.story.narrative_beats.map((beat: any) => ({
          role: beat.role, excerpt: preparePronunciation(beat.excerpt, project.pronunciation?.entries ?? []).spoken_text,
        })) : undefined;
        // An unattended run cannot ask for an emotional style, so it keeps the
        // native delivery; accents remain an explicit choice in the voice panel.
        const compiled = compileVoiceDirection({ text: pronunciation.spoken_text, canonicalPlan, profiles: status.profiles, catalog_sha256: status.catalog_sha256,
          beats, profile_id: status.voice.id === JOSEFF_VOICE_ID ? "joseff_documentary_v1" : "documentary_v1", intensity: DEFAULT_DIRECTION_INTENSITY });
        const plan = compiled.plan;
        const operationId = randomUUID();
        operation = { version: 1, project_id: project.id, operation_id: operationId, plan_id: randomUUID(), status: "submitting",
          script_sha256: voiceTextSHA256(project.package.script), configuration: config, voice: status.voice, data_root_id: status.identity.data_root_id,
          pronunciation, spoken_sha256: pronunciation.spoken_sha256, planning_mode: "narrative", direction: compiled.direction, catalog_sha256: status.catalog_sha256,
          submission_attempted: false,
          created_at: new Date().toISOString(), provenance: { catalog_sha256: status.catalog_sha256 },
          payload: { external_request_id: `studio:${project.id}:${operationId}`, text: pronunciation.spoken_text, voice_id: status.voice.id,
            engine: "indextts", direction_mode: plan.mode, paragraphs: plan.paragraphs, plan_source: plan.source,
            // A hook variant keeps the approved take's seed and speed, so only the words change.
            speed: variantVoice?.speed ?? 1, cleanup: false, seed: variantVoice?.seed ?? randomInt(2 ** 31) } };
        operation.provenance = await verifySource(operation, signal);
        if (operation.provenance.catalog_sha256 !== status.catalog_sha256) throw inputError("The native voice catalog changed during planning. Prepare a new production run.", 409);
        operation.payload_sha256 = myVoiceRequestPayloadSHA256(JSON.stringify(operation.payload));
        record[slot] = operation; checkpoint(); // Exact intent is durable before submit.
      }
      const provider = expected(operation);
      if (!operation.job) {
        if (!operation.submission_attempted) {
          const status = await provider.status(signal);
          if (operation.catalog_sha256 && status.catalog_sha256 !== operation.catalog_sha256) throw inputError("The voice catalog changed before synthesis. Prepare a new production run.", 409);
        }
        operation.submission_attempted = true; operation.status = "submitting"; checkpoint();
        try {
          const submitted = await provider.submit(operation.payload, signal);
          if (!voiceJobMatchesIntent(submitted, operation)) throw inputError("The native job identity changed.", 409);
          operation.job = submitted; operation.status = operation.job.status; checkpoint();
        } catch (error) { operation.status = "submission_unknown"; checkpoint(); throw error; }
      }
      const reconciled = await provider.job(operation.job.id, signal);
      if (!voiceJobMatchesIntent(reconciled, operation)) throw inputError("The native job identity changed.", 409);
      operation.job = reconciled; operation.status = reconciled.status; checkpoint();
      const deadline = Date.now() + 45 * 60 * 1000;
      while (["queued", "running", "cancel_requested"].includes(operation.job.status)) {
        if (Date.now() > deadline) throw inputError("The native synthesis is still pending. Resume this run to reconcile the same job.", 504);
        await wait(signal); const job = await provider.job(operation.job.id, signal);
        if (!voiceJobMatchesIntent(job, operation)) throw inputError("The native job identity changed.", 409);
        operation.job = job; operation.status = job.status; checkpoint();
      }
      if (operation.job.status !== "completed") throw inputError(`The native voice job is ${operation.job.status}. Its previous audio was preserved.`, 409);
      if (!operation.take_id) { const take = await media.prepare(project.id, operation, await provider.audio(operation.job.id, signal), { signal }); operation.take_id = take.take_id; checkpoint(); }
      await media.stageForPreview(project.id, operation.take_id, { signal });
    },
    async cancel(record: any) {
      // A hook variant may be synthesizing its new hook in its own slot.
      const pending = (op: any) => op && (!op.job ? op.submission_attempted !== false : ["queued", "running", "cancel_requested"].includes(op.job.status));
      const slot = !pending(record.voice_operation) && pending(record.variant_hook_operation) ? "variant_hook_operation" : "voice_operation";
      const operation = record[slot];
      if (operation && !operation.job && operation.submission_attempted !== false) throw inputError("Synthesis submission is uncertain. Its exact saved intent must be reconciled in MyVoice; cancellation is unconfirmed.", 409);
      if (!operation?.job || !["queued", "running", "cancel_requested"].includes(operation.job.status)) return;
      const provider = expected(operation), signal = AbortSignal.timeout(45000);
      let job = await provider.cancel(operation.job.id, operation.payload.external_request_id, signal);
      while (job.status === "cancel_requested" || job.status === "running") { await wait(signal); job = await provider.job(job.id, signal); }
      if (!["cancelled", "completed", "failed"].includes(job.status)) throw inputError("Native synthesis cancellation could not be confirmed. Inspect the saved MyVoice job.", 409);
      if (!voiceJobMatchesIntent(job, operation)) throw inputError("The native job identity changed during cancellation.", 409);
      return { job, slot };
    },
  };
}
