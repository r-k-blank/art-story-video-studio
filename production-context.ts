import { AsyncLocalStorage } from "node:async_hooks";
export type ProductionStepContext = { id: string; intent_id: string; input_hash: string; ai_call_index: number; retry_epoch: number };
type Context = { projectId: string; directory: string; runId: string; purpose: "draft-preview" | "approved-continuation"; signal: AbortSignal;
  step?: ProductionStepContext };
const context = new AsyncLocalStorage<Context>();
export function inProductionRun<T>(value: Context, action: () => Promise<T>): Promise<T> { return context.run(value, action); }
export const productionContext = () => context.getStore();
export function isProductionSnapshot(project: any): boolean {
  const current = context.getStore();
  return !!current && current.projectId === project.id && project.workflow_origin?.run_id === current.runId;
}
export function isDraftPreview(project: any): boolean {
  const current = context.getStore();
  return current?.purpose === "draft-preview" && current.projectId === project.id && project.production_purpose === "draft-preview"
    && project.workflow_origin?.run_id === current.runId;
}
