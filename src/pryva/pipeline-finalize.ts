/**
 * Finalize gate — before_agent_finalize.
 *
 * One deterministic gate runs here, forcing at most ONE model rewrite: zero-tool stalling,
 * where the Ear plan said the request needs tools and the run called none (see stalling.ts). Cortex
 * cannot catch this — its payload carries no tool-call information and its "block" verdict
 * never cancels a send — so the gate lives here, where the run's tool history is known and
 * the harness can force another pass.
 *
 * Persona integrity (the draft calling itself an AI / bot) is NOT checked here. It is
 * Cortex's typed `role_break` issue, acted on in pipeline-outbound.ts; no text match of
 * persona wording lives in this fork.
 *
 * `maxAttempts: 1` + a RUN-STABLE `idempotencyKey` means the harness enforces at most ONE
 * rewrite per run. `idempotencyKey` must NOT vary per attempt (e.g. turnId), or the harness
 * retry budget would reset and loop (see lifecycle-hook-helpers.ts: budget keyed by
 * runId→idempotencyKey→count).
 */

import type {
  PluginHookAgentContext,
  PluginHookBeforeAgentFinalizeEvent,
  PluginHookBeforeAgentFinalizeResult,
} from "../plugins/types.js";
import { logFlowStep, type PryvaPipeline } from "./pipeline.js";
import { STALL_REVISE_INSTRUCTION, getToolCallsCount } from "./stalling.js";

/** Run-stable key so the harness caps the enforced rewrite at one per run. */
const STALL_RETRY_KEY = "pryva-empty-promise";

export async function onBeforeAgentFinalize(
  pipeline: PryvaPipeline,
  event: PluginHookBeforeAgentFinalizeEvent,
  ctx: PluginHookAgentContext,
): Promise<PluginHookBeforeAgentFinalizeResult | void> {
  const draft = typeof event?.lastAssistantMessage === "string" ? event.lastAssistantMessage : "";
  if (!draft.trim()) {
    return;
  }

  const runId = event?.runId ?? ctx?.runId;
  // The Ear's typed `needs_tools` says the request needed tools; a run that called none is the
  // stall. The plan is the inbound's, found through the run's flow binding. A run with no known id
  // or no bound plan is never accused.
  const flowId = pipeline.registry.resolve(
    runId,
    event?.sessionId,
    event?.sessionKey ?? ctx?.sessionKey,
  )?.flowId;
  let needsTools = false;
  if (runId && flowId) {
    for (const [, inbound] of pipeline.ctxStore.entries()) {
      if (inbound.flowId === flowId && inbound.earPlan?.needs_tools === true) {
        needsTools = true;
        break;
      }
    }
  }
  const gate =
    needsTools && getToolCallsCount(runId) === 0
      ? {
          reason: "empty_promise",
          summary: "pryva: the Ear expected tools and the run called none — forcing one rewrite",
          instruction: STALL_REVISE_INSTRUCTION,
          key: STALL_RETRY_KEY,
        }
      : null;
  if (!gate) {
    return;
  }

  // Trace the enforced rewrite so operators can see the gate fired and why.
  logFlowStep(
    pipeline,
    {
      runId,
      sessionId: event?.sessionId,
      sessionKey: event?.sessionKey ?? ctx?.sessionKey,
    },
    {
      step_name: "ocw_finalize_revise",
      step_type: "internal",
      status: "ok",
      input_text: draft.slice(0, 500),
      metadata: {
        reason: gate.reason,
        provider: event?.provider ?? null,
        model: event?.model ?? null,
      },
    },
  );

  return {
    action: "revise",
    reason: gate.summary,
    retry: {
      instruction: gate.instruction,
      idempotencyKey: gate.key,
      maxAttempts: 1,
    },
  };
}
