import { randomUUID } from "node:crypto";
import { generateText, streamText, stepCountIs, type LanguageModel, type ModelMessage } from "ai";
import type { KnowledgeBase } from "../okf/index.js";
import {
  createModel,
  resolveFallbackConfig,
  resolveModelConfig,
  type ModelConfig,
} from "../providers/index.js";
import { withFallback } from "../providers/fallback.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { buildReadTools, buildWriteTools, formatTree } from "./tools.js";
import { TraceRecorder, TraceStore, type TraceUsage } from "./trace.js";
import { RunContext } from "./run-context.js";
import { clearHotMemory } from "./hot-memory.js";
import { parseDuration } from "../util/duration.js";

const DEFAULT_MAX_STEPS = 12;

export interface AgentOptions {
  model?: string;
  /** Cancel the model run when the caller disconnects or explicitly aborts. */
  abortSignal?: AbortSignal;
  /** Total deadline for the model run. Defaults to LLM_TIMEOUT; no deadline when neither is set. */
  timeoutMs?: number;
  /** Origin label recorded in the mutation history (e.g. "web-ui", "dream", "mcp-http"). */
  actor?: string;
  /** Profile this run serves, when the KB is profile-scoped. */
  profile?: string | null;
  /** Reuse an existing run id (e.g. to correlate a retry); a fresh one otherwise. */
  runId?: string;
}

export interface QueryResult {
  answer: string;
  steps: number;
  traceId: string;
  /** True when the run used every step without reaching an answer; `answer` then says so. */
  stepLimited?: boolean;
}

export interface MutationResult {
  summary: string;
  filesChanged: string[];
  steps: number;
  traceId: string;
  /** Correlation id for this run's mutation history and rollback. */
  runId: string;
}

export type MutationOutcome =
  | { ok: true; result: MutationResult }
  | { ok: false; status: "partial"; filesChanged: string[]; error: string; traceId?: string; runId: string }
  | { ok: false; status: "failed"; error: string; runId: string };

interface ResolvedAgentModel {
  model: LanguageModel;
  modelChain: string[];
}

async function promptContext(kb: KnowledgeBase, mode: "query" | "mutate" | "chat") {
  const [types, tree] = await Promise.all([kb.listTypes(), kb.listTree()]);
  return { existingTypes: types, treeSummary: formatTree(tree), mode };
}

async function resolveAgentModel(
  options: AgentOptions,
  mode: "query" | "mutate" | "chat",
  env: NodeJS.ProcessEnv = process.env
): Promise<ResolvedAgentModel> {
  const primaryConfig = withModelOverride(resolveModelConfig(env), options.model);
  const primary = await createModel(primaryConfig);
  const fallbackConfig = resolveFallbackConfig(env);

  if (!fallbackConfig) {
    return { model: primary, modelChain: [modelLabel(primaryConfig)] };
  }

  const allowFor = resolveAllowFor(env.LLM_FALLBACK_ALLOW_FOR);
  if (allowFor && !allowFor.has(mode)) {
    return { model: primary, modelChain: [modelLabel(primaryConfig)] };
  }

  const fallback = await createModel(fallbackConfig);
  return {
    model: withFallback(primary, fallback, {
      retry429: env.LLM_FALLBACK_RETRY_429 === "true",
    }),
    modelChain: [modelLabel(primaryConfig), modelLabel(fallbackConfig)],
  };
}

function resolveAllowFor(raw: string | undefined): Set<string> | null {
  if (!raw || raw === "*") return null;
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

function withModelOverride(config: ModelConfig, model: string | undefined): ModelConfig {
  return model ? { ...config, model } : config;
}

// No baseURL here by design: traces persist under <bundle>/.traces/, and a
// published bundle would otherwise leak internal hostnames/IPs/ports.
function modelLabel(config: ModelConfig): string {
  return `${config.format}:${config.model || "auto"}`;
}

function traceStore(kb: KnowledgeBase): TraceStore {
  return new TraceStore(kb.bundle.root);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The configured total deadline for one model run, from LLM_TIMEOUT
 * ("10m", "2h", ...). There is no deadline unless one is configured: healthy
 * runs on local hardware routinely take many minutes, so any default would
 * abort working setups. An unparseable value means no deadline plus a
 * warning, never a silent fallback.
 */
export function resolveLlmTimeout(env: NodeJS.ProcessEnv = process.env): {
  ms: number | null;
  warning?: string;
} {
  const raw = env.LLM_TIMEOUT;
  if (raw === undefined || raw.trim() === "") return { ms: null };
  const ms = parseDuration(raw);
  if (ms === null || ms <= 0) {
    return {
      ms: null,
      warning: `LLM_TIMEOUT="${raw}" is not a positive duration (use e.g. 300s, 10m, 2h) — no deadline applied`,
    };
  }
  return { ms };
}

/**
 * How many model steps one agent run may take, from AGENT_MAX_STEPS. A step
 * is one model call plus the tool calls it asks for. An unusable value means
 * the default plus a warning, never a silent fallback.
 */
export function resolveMaxSteps(env: NodeJS.ProcessEnv = process.env): {
  steps: number;
  warning?: string;
} {
  const raw = env.AGENT_MAX_STEPS;
  if (raw === undefined || raw.trim() === "") return { steps: DEFAULT_MAX_STEPS };
  const steps = Number(raw);
  if (!Number.isInteger(steps) || steps < 1) {
    return {
      steps: DEFAULT_MAX_STEPS,
      warning: `AGENT_MAX_STEPS="${raw}" is not a positive whole number — using ${DEFAULT_MAX_STEPS}`,
    };
  }
  return { steps };
}

/**
 * A run that used every step and whose last step still asked for tools was
 * cut off by the budget. It did not finish, whatever it wrote on the way.
 */
function hitStepLimit(
  result: { steps: ReadonlyArray<unknown>; finishReason: string },
  maxSteps: number
): boolean {
  return result.steps.length >= maxSteps && result.finishReason === "tool-calls";
}

/** Finish reasons that mean the run did NOT complete — its writes are suspect. */
function incompleteFinish(reason: string): boolean {
  return reason === "length" || reason === "content-filter" || reason === "error";
}

/**
 * Undo everything one incomplete run changed. Called when a mutation run ends
 * abnormally (step limit, truncation, content filter, provider error, abort).
 * Best-effort by design: a rollback problem must never mask the run's own
 * outcome, so failures are logged, not thrown.
 */
async function rollbackIncompleteRun(
  kb: KnowledgeBase,
  runId: string,
  changedCount: number
): Promise<string | null> {
  if (changedCount === 0) return null;
  try {
    const report = await kb.rollbackRun(runId);
    if (report.restored.length > 0) {
      // The rolled-back writes poisoned the short-term working set.
      clearHotMemory(kb);
      return `Reverted ${report.restored.length} file(s) from the incomplete run`;
    }
    if (report.conflicts.length > 0) {
      return `Some files changed after the run and were left untouched (${report.conflicts.length} conflict(s))`;
    }
    return null;
  } catch (err) {
    console.error(`[understory] rollback of run ${runId} failed: ${errorMessage(err)}`);
    return null;
  }
}

/**
 * Abort signal for a model run: fires when the caller cancels (always
 * honored) or when the configured deadline expires (opt-in). Undefined when
 * neither applies.
 */
export function modelAbortSignal(
  options: AgentOptions,
  env: NodeJS.ProcessEnv = process.env
): AbortSignal | undefined {
  const timeoutMs = options.timeoutMs ?? resolveLlmTimeout(env).ms;
  const signals: AbortSignal[] = [];
  if (options.abortSignal) signals.push(options.abortSignal);
  if (timeoutMs != null) signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length === 0) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

/** Sum token usage across the run's steps (issue #15). Undefined when the provider reports none. */
function sumStepsUsage(
  steps: ReadonlyArray<{ usage?: { inputTokens?: number; outputTokens?: number } }>
): TraceUsage | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let reported = false;
  for (const step of steps) {
    const u = step.usage;
    if (!u || (u.inputTokens == null && u.outputTokens == null)) continue;
    reported = true;
    inputTokens += u.inputTokens ?? 0;
    outputTokens += u.outputTokens ?? 0;
  }
  return reported ? { inputTokens, outputTokens } : undefined;
}

/** Read-only Q&A over the bundle. */
export async function runQuery(
  kb: KnowledgeBase,
  question: string,
  options: AgentOptions = {}
): Promise<QueryResult> {
  const ctx = await promptContext(kb, "query");
  const recorder = new TraceRecorder();
  const maxSteps = resolveMaxSteps().steps;
  let modelChain: string[] = [];
  try {
    const resolved = await resolveAgentModel(options, "query");
    modelChain = resolved.modelChain;
    const result = await generateText({
      model: resolved.model,
      abortSignal: modelAbortSignal(options),
      system: buildSystemPrompt(ctx),
      prompt: question,
      tools: buildReadTools(kb, recorder),
      stopWhen: stepCountIs(maxSteps),
    });
    if (hitStepLimit(result, maxSteps)) {
      const answer = `The search used all ${maxSteps} steps without reaching an answer. Raise AGENT_MAX_STEPS to let it look further.`;
      const trace = recorder.finalize("query", question, answer, "step-limit", modelChain, sumStepsUsage(result.steps));
      await traceStore(kb).save(trace);
      return { answer, steps: result.steps.length, traceId: trace.id, stepLimited: true };
    }
    const trace = recorder.finalize("query", question, result.text, "success", modelChain, sumStepsUsage(result.steps));
    await traceStore(kb).save(trace);
    return { answer: result.text, steps: result.steps.length, traceId: trace.id };
  } catch (err) {
    const trace = recorder.finalize("query", question, errorMessage(err), "failed", modelChain);
    await traceStore(kb).save(trace);
    throw err;
  }
}

/** Knowledge add/update — full toolset, low temperature. */
export async function runMutation(
  kb: KnowledgeBase,
  instruction: string,
  options: AgentOptions = {}
): Promise<MutationOutcome> {
  const ctx = await promptContext(kb, "mutate");
  const recorder = new TraceRecorder();
  const filesChanged = new Set<string>();
  const run = new RunContext(kb, {
    actor: options.actor ?? "agent",
    profile: options.profile ?? null,
    runId: options.runId,
  });
  const maxSteps = resolveMaxSteps().steps;
  let modelChain: string[] = [];
  try {
    const resolved = await resolveAgentModel(options, "mutate");
    modelChain = resolved.modelChain;
    const result = await generateText({
      model: resolved.model,
      abortSignal: modelAbortSignal(options),
      system: buildSystemPrompt(ctx),
      prompt: instruction,
      tools: { ...buildReadTools(kb, recorder, run), ...buildWriteTools(kb, filesChanged, recorder, run) },
      stopWhen: stepCountIs(maxSteps),
      temperature: 0.2,
    });
    const truncated = incompleteFinish(result.finishReason);
    if (hitStepLimit(result, maxSteps) || truncated) {
      const files = [...filesChanged].sort();
      const rollbackNote = await rollbackIncompleteRun(kb, run.runId, files.length);
      const reason = hitStepLimit(result, maxSteps)
        ? `used all ${maxSteps} steps without finishing`
        : `ended unexpectedly (finishReason: ${result.finishReason}) — the response was incomplete`;
      const message =
        `The run ${reason}; a mutation run that does not finish cleanly is treated as unreliable` +
        (files.length > 0 ? ` and its ${files.length} change(s) were reverted` : " and changed no file") +
        (rollbackNote ? `. ${rollbackNote}` : "") +
        `. Raise AGENT_MAX_STEPS to give it more room.`;
      const trace = recorder.finalize(
        "mutation",
        instruction,
        message,
        hitStepLimit(result, maxSteps) ? "step-limit" : "failed",
        modelChain,
        sumStepsUsage(result.steps)
      );
      await traceStore(kb).save(trace);
      return {
        ok: false,
        status: files.length > 0 ? "partial" : "failed",
        filesChanged: files,
        error: message,
        traceId: trace.id,
        runId: run.runId,
      };
    }
    // A run that wrote nothing AND said nothing is a stalled/flaked model.
    // Writing nothing while explaining why (knowledge already present,
    // nothing genuinely related to link) is a legitimate outcome.
    if (filesChanged.size === 0 && result.text.trim() === "") {
      const message = "Mutation returned an empty response without changing any files.";
      const trace = recorder.finalize("mutation", instruction, message, "failed", modelChain, sumStepsUsage(result.steps));
      await traceStore(kb).save(trace);
      return { ok: false, status: "failed", error: message, runId: run.runId };
    }
    const trace = recorder.finalize("mutation", instruction, result.text, "success", modelChain, sumStepsUsage(result.steps));
    await traceStore(kb).save(trace);
    return {
      ok: true,
      result: {
        summary: result.text,
        filesChanged: [...filesChanged].sort(),
        steps: result.steps.length,
        traceId: trace.id,
        runId: run.runId,
      },
    };
  } catch (err) {
    // Abort, timeout or provider error: anything the run already wrote is
    // incomplete by definition — put the bundle back.
    const files = [...filesChanged].sort();
    const rollbackNote = await rollbackIncompleteRun(kb, run.runId, files.length);
    const message = rollbackNote ? `${errorMessage(err)} (${rollbackNote})` : errorMessage(err);
    const trace = recorder.finalize(
      "mutation",
      instruction,
      files.length > 0 ? `Partial mutation reverted: ${message}` : message,
      files.length > 0 ? "partial" : "failed",
      modelChain
    );
    await traceStore(kb).save(trace);
    return files.length > 0
      ? { ok: false, status: "partial", filesChanged: files, error: message, traceId: trace.id, runId: run.runId }
      : { ok: false, status: "failed", error: message, runId: run.runId };
  }
}

/**
 * Interactive chat — full toolset, streaming. Caller converts to a UI stream
 * response. Abnormal endings (step limit, truncation, abort, provider error)
 * trigger the same per-run rollback as runMutation; the rollback runs inside
 * onFinish, after the response stream has ended.
 */
export async function streamChat(
  kb: KnowledgeBase,
  messages: ModelMessage[],
  options: AgentOptions = {}
) {
  const ctx = await promptContext(kb, "chat");
  const recorder = new TraceRecorder();
  const filesChanged = new Set<string>();
  const run = new RunContext(kb, {
    actor: options.actor ?? "web-ui",
    profile: options.profile ?? null,
    runId: options.runId,
  });
  const maxSteps = resolveMaxSteps().steps;
  let modelChain: string[] = [];
  // The user turn that started this run, for the trace record.
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const input =
    typeof lastUser?.content === "string"
      ? lastUser.content
      : lastUser?.content
          ?.map((part) => (part.type === "text" ? part.text : ""))
          .join(" ")
          .trim() ?? "(chat)";

  try {
    const resolved = await resolveAgentModel(options, "chat");
    modelChain = resolved.modelChain;
    const result = streamText({
      model: resolved.model,
      abortSignal: modelAbortSignal(options),
      system: buildSystemPrompt(ctx),
      messages,
      tools: { ...buildReadTools(kb, recorder, run), ...buildWriteTools(kb, filesChanged, recorder, run) },
      stopWhen: stepCountIs(maxSteps),
      onFinish: async ({ text, totalUsage, steps, finishReason }) => {
        const usage =
          totalUsage && (totalUsage.inputTokens != null || totalUsage.outputTokens != null)
            ? { inputTokens: totalUsage.inputTokens ?? 0, outputTokens: totalUsage.outputTokens ?? 0 }
            : undefined;
        const stepLimited = hitStepLimit({ steps, finishReason }, maxSteps);
        const incomplete = stepLimited || incompleteFinish(String(finishReason));
        if (incomplete && filesChanged.size > 0) {
          await rollbackIncompleteRun(kb, run.runId, filesChanged.size);
        }
        // Persist only turns that actually touched the bundle.
        if (recorder.steps.length > 0) {
          const outcome = incomplete
            ? stepLimited
              ? "step-limit"
              : "failed"
            : "success";
          await traceStore(kb).save(
            recorder.finalize("chat", input, text, outcome, modelChain, usage)
          );
        }
      },
    });
    return { result, filesChanged, runId: run.runId };
  } catch (err) {
    const outcome = filesChanged.size > 0 ? "partial" : "failed";
    await traceStore(kb).save(recorder.finalize("chat", input, errorMessage(err), outcome, modelChain));
    throw err;
  }
}
