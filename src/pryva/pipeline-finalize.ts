/**
 * Finalize gate — before_agent_finalize.
 *
 * One deterministic gate runs here, forcing at most ONE model rewrite: zero-tool stalling,
 * where the draft promises a deliverable the run never started (see stalling.ts). Cortex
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
import { STALL_REVISE_INSTRUCTION, isStallingTurn } from "./stalling.js";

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
  const gate = isStallingTurn(runId, draft)
    ? {
        reason: "empty_promise",
        summary: "pryva: draft promised work the run never started — forcing one rewrite",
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
