/**
 * Zero-tool stalling ("empty promise") support.
 *
 * The failure this exists to stop: the agent replies "I'm preparing it, it'll be there in a few
 * minutes" and then calls NO tool. Whether a reply promises anything is never decided here by
 * reading its words. Two typed signals decide, both outside this file:
 *  - the Ear plan's `needs_tools` (pipeline-finalize.ts forces one rewrite when it is true and the
 *    run called no work tool), and
 *  - Cortex's typed `zero_tool_stall` / `false_completion` issue (pipeline-outbound.ts acts on it
 *    when the run called no work tool).
 * This file keeps only the per-run tool tally those two read.
 */

/** Tools that deliver text rather than do the promised work — sending the promise is not doing it. */
const MESSAGING_TOOLS = new Set(["message"]);

/**
 * runId → last work-tool-call timestamp. Pruned by age rather than cleared wholesale:
 * `after_tool_call` fires during the run but `message_sending` fires AFTER `agent_end`
 * (the reply is delivered once `getReply` returns), so the tally must outlive the run.
 * An evicted entry reads as "no work", which can only ever matter for a reply that also
 * promises a deliverable — and by then the run is far older than any live turn.
 */
const workToolRuns = new Map<string, number>();
/** H3: per-run tool evidence for Cortex (name + short summary). Same TTL as workToolRuns. */
export type ToolEvidenceEntry = {
  name: string;
  summary: string;
  status: "ok" | "error";
};
const toolEvidenceByRun = new Map<string, { at: number; tools: ToolEvidenceEntry[] }>();
const WORK_TOOL_TTL_MS = 10 * 60 * 1000;
const MAX_EVIDENCE_PER_RUN = 24;

function pruneWorkToolRuns(now: number): void {
  if (workToolRuns.size < 256 && toolEvidenceByRun.size < 256) {
    return;
  }
  for (const [runId, at] of workToolRuns) {
    if (now - at > WORK_TOOL_TTL_MS) {
      workToolRuns.delete(runId);
      toolEvidenceByRun.delete(runId);
    }
  }
  for (const [runId, entry] of toolEvidenceByRun) {
    if (now - entry.at > WORK_TOOL_TTL_MS) {
      toolEvidenceByRun.delete(runId);
    }
  }
}

/** Record that `runId` called a tool that does real work (anything but pure messaging). */
export function noteToolCall(
  runId: string | undefined,
  toolName: string,
  opts?: { summary?: string; error?: string | null },
): void {
  if (!runId || MESSAGING_TOOLS.has(toolName)) {
    return;
  }
  const now = Date.now();
  pruneWorkToolRuns(now);
  workToolRuns.set(runId, now);
  const status: "ok" | "error" = opts?.error ? "error" : "ok";
  const summary =
    (opts?.summary && opts.summary.trim()) ||
    (opts?.error ? `error: ${String(opts.error).slice(0, 160)}` : "ok");
  const entry = toolEvidenceByRun.get(runId) ?? { at: now, tools: [] };
  entry.at = now;
  entry.tools.push({ name: toolName, summary: summary.slice(0, 220), status });
  if (entry.tools.length > MAX_EVIDENCE_PER_RUN) {
    entry.tools = entry.tools.slice(-MAX_EVIDENCE_PER_RUN);
  }
  toolEvidenceByRun.set(runId, entry);
}

/** Did this run actually do something beyond talking? Unknown/evicted run → false. */
export function runUsedWorkTools(runId: string | undefined): boolean {
  return Boolean(runId && workToolRuns.has(runId));
}

/** H3: tool evidence for Cortex payload. */
export function getToolEvidence(runId: string | undefined): ToolEvidenceEntry[] {
  if (!runId) {
    return [];
  }
  return toolEvidenceByRun.get(runId)?.tools ?? [];
}

export function getToolCallsCount(runId: string | undefined): number {
  return getToolEvidence(runId).length;
}

export const STALL_REVISE_INSTRUCTION =
  "The request needed tools, but this turn called none: nothing was created, delegated, " +
  "scheduled, or started. Never promise work you have not started. Either DO the work now by " +
  "calling the appropriate tool (generate/delegate/schedule), or reply honestly that you could " +
  "not do it right now and say what you need — no promise, no time estimate.";

// Do not assert that the work was not done — the gate cannot know that.
// A prior run may have completed the work; claiming otherwise is a lie.
const HONEST_TR =
  "Bu konuda bir güncelleme vermeye çalıştım ama emin değilim — lütfen kontrol eder misiniz?";
const HONEST_EN =
  "I tried to give you an update on this but I'm not sure of the status — could you check?";

/** The honest line, chosen by the Ear's response_language; English when it is absent. */
export function honestStallLine(responseLanguage?: string): string {
  const lang = responseLanguage?.trim().toLowerCase() ?? "";
  return lang.startsWith("tr") || lang.startsWith("tür") || lang.startsWith("tur")
    ? HONEST_TR
    : HONEST_EN;
}
