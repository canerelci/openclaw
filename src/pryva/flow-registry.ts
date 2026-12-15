/**
 * Structural flow registry — the single source of truth for flow identity.
 *
 * A "flow" is the complete tree of work caused by exactly ONE trigger (an inbound
 * channel message, a heartbeat tick, a cron job, …). Flow identity here is
 * STRUCTURAL, not heuristic: the instant a trigger creates a flow, its id is
 * bound to the run's structural identifiers (runId / sessionKey / sessionId),
 * and every later step — LLM turn, tool call, outbound message — resolves back
 * to that SAME id through the identifiers already on its own event. There is no
 * "most recent flow in the last 5 minutes" guessing (that roulette is the bug
 * this replaces; see `_docs/_plans/flawless-flow.md` RC1).
 *
 * Minting a flow id (`generateFlowId`) is allowed in EXACTLY two places, both in
 * pipeline-inbound.ts:
 *   1. `onMessageReceived` — every inbound channel message.
 *   2. `onBeforeAgentStart` — non-message-triggered runs (heartbeat / cron /
 *      system / followup), OR a continuation of an externally-supplied flow
 *      (NCW completion, D5).
 * Plus `bindExternalFlow` (C1) for a run that carries an externally-supplied
 * `pryvaFlowId`. Nowhere else mints.
 *
 * A step that cannot be structurally bound is logged under the reserved id
 * `fl-unbound` with `metadata.unbound=true` + a WARN. `fl-unbound` is an ALARM,
 * not a flow: its target count is ZERO. It exists so a missing binding path is
 * LOUD instead of hidden behind a freshly-minted fake id. Never paper over an
 * unbound step by minting a real-looking flow — fix the binding path.
 */

import { generateFlowId } from "./flow.js";

/** What kind of trigger started (or resumed) a flow. §0 of flawless-flow.md. */
export type FlowSource =
  | "owner_message"
  | "contact_message"
  | "internal_chat"
  | "heartbeat"
  | "cron"
  | "followup"
  | "system"
  // `inner_voice` = the agent waking ITSELF with a self-originated thought (no
  // inbound from anyone). Mechanically a self-wake like heartbeat/cron, but framed
  // as the assistant's own first-person monologue. Minted (never resumed) at
  // before_agent_start when the scheduled self-wake fires — see inner-voice.ts.
  | "inner_voice"
  // `scheduled_todo` = a due/recurring item from the agent's own todo queue firing
  // a turn at its scheduled time. The backend owns the timer and wakes the main
  // session via the gateway `sessions.send` seam (pryvaFlowId → attached as an
  // external flow, like NCW continuation), with the todo brief framed as an
  // inner-voice thought. A genuine new trigger — distinct from `inner_voice` only
  // so the flow log can tell "self-originated thought" from "a scheduled work item".
  | "scheduled_todo"
  // `platform` = a Pryva-platform → assistant announcement (an admin/system broadcast the backend
  // surfaces to the tenant). The backend MINTS the flow id and logs its own flow_start(source=platform),
  // then routes the announcement through the gateway sessions.send innerVoice self-turn seam carrying
  // pryvaFlowId. Like `ncw_completion`/`subagent` it is a flow_resume source ONLY: the assistant's turn
  // RE-ENTERS the backend's flow (one shared id) rather than minting a child, so backend hops and the
  // fork's turn/telemetry stay in ONE flow — see inner-voice.ts scheduleSelfWake (resume branch) →
  // onBeforeAgentStart step 2 (flow_resume). Never a fresh trigger the fork mints.
  | "platform"
  // `ncw_completion` is only ever a flow_resume source (an NCW agent finishing
  // re-enters the SAME flow — it is never a new trigger).
  | "ncw_completion"
  // `subagent` is only ever a flow_resume source: an OCW subagent (sessions_spawn)
  // re-enters its PARENT (requester) flow so its work joins the same tree. Never a
  // new trigger. (Distinct from `ncw_completion`, which is a backend job.)
  | "subagent"
  // `tool_completion` = a detached media/tool task (image_generate etc.) finishing and
  // waking the requester session. Always a flow_resume of the parent turn that launched
  // the tool — never a new source=system flow (H4).
  | "tool_completion"
  // `group_listener` = the backend judged a batch of unmentioned group messages worth a
  // turn. The backend already minted the flow and logged flow_start. The wake RE-ENTERS
  // that id (see FLOW_RESUME_SELF_TURN_SOURCES). Never a child the fork mints.
  | "group_listener"
  // `group_gate` = a held group post is being asked of the owner on their direct session.
  // A child of the turn that tried to post. The fork does not resume it.
  | "group_gate";

/** A flow's structural binding to a run/session. */
export type FlowBinding = {
  flowId: string;
  source: FlowSource;
  channel?: string;
  sender?: string;
  startedAt: number;
  parentFlowId?: string;
};

/** A pending external-flow attachment for a run not yet bound (D5 NCW continuation). */
type PendingExternal = {
  flowId: string;
  source: FlowSource;
  parentFlowId?: string;
  /** NCW agent name + job id, surfaced on the `flow_resume` step (C2). */
  agent?: string;
  jobId?: string;
};

/** Reserved id for steps that could not be structurally bound (an ALARM, not a flow). */
export const UNBOUND_FLOW_ID = "fl-unbound";

const TTL_MS = 90 * 60 * 1000; // GC only — NEVER consulted by resolution.
const GC_INTERVAL_MS = 10 * 60 * 1000;

/**
 * The flow registry. One instance lives on the PryvaPipeline and is published
 * read-only on `globalThis.__pryvaFlowRegistry` (C1) so per-flavor extensions
 * can READ the flow for a session without ever minting their own id.
 */
export class FlowRegistry {
  /** runId → binding (per-turn exact). */
  private readonly runs = new Map<string, FlowBinding>();
  /** sessionKey → binding (inbound-minted flows; survives the pre-run window). */
  private readonly sessionBindings = new Map<string, FlowBinding>();
  /** sessionId → binding (telemetry resolution fallback). */
  private readonly sessionIdBindings = new Map<string, FlowBinding>();
  /** runId → externally-supplied flow, consumed at before_agent_start (D5). */
  private readonly pendingExternal = new Map<string, PendingExternal>();
  /** runId → forced source, consumed at before_agent_start (D6 followup drain). */
  private readonly sourceHints = new Map<string, FlowSource>();
  /**
   * sessionKey → externally-supplied flow, consumed at before_agent_start (D5).
   * Used when the caller knows the SESSION but not the runId yet — e.g. a
   * gateway `sessions.send`/`sessions.steer` carrying `pryvaFlowId`: the run is
   * started for that session and its before_agent_start re-enters the flow.
   */
  private readonly pendingExternalBySession = new Map<string, PendingExternal>();
  /** sessionKey → forced source (+ parent, + trigger tag) for the next run on that session
   *  (D6 followup defer; inner-voice self-wake). */
  private readonly pendingSourceHintBySession = new Map<
    string,
    { source: FlowSource; parentFlowId?: string; trigger?: string }
  >();
  /** runId → the prompt that started the run (T2014): what a proactive turn's Cortex review
   *  holds as ledger [1]. First write wins; GC'd with the run bindings. */
  private readonly runTriggers = new Map<string, { text: string; at: number }>();
  private lastGc = Date.now();

  /**
   * Bind a flow id to a run/session. The primary bind primitive — call this
   * immediately after minting (or when binding an external flow). Indexes the
   * binding under every structural identifier supplied so resolution can find it
   * from any of them.
   */
  bindFlow(
    flowId: string,
    source: FlowSource,
    opts: {
      runId?: string;
      sessionKey?: string;
      sessionId?: string;
      channel?: string;
      sender?: string;
      parentFlowId?: string;
    } = {},
  ): FlowBinding {
    const binding: FlowBinding = {
      flowId,
      source,
      ...(opts.channel ? { channel: opts.channel } : {}),
      ...(opts.sender ? { sender: opts.sender } : {}),
      ...(opts.parentFlowId ? { parentFlowId: opts.parentFlowId } : {}),
      startedAt: Date.now(),
    };
    if (opts.runId) this.runs.set(opts.runId, binding);
    if (opts.sessionKey) this.sessionBindings.set(opts.sessionKey, binding);
    if (opts.sessionId) this.sessionIdBindings.set(opts.sessionId, binding);
    this.maybeGc();
    return binding;
  }

  /** Attach an externally-supplied flow to a run before/when it starts (D5). */
  attachExternalFlow(
    runId: string,
    flowId: string,
    source: FlowSource,
    parentFlowId?: string,
    agent?: string,
    jobId?: string,
  ): void {
    this.pendingExternal.set(runId, { flowId, source, parentFlowId, agent, jobId });
  }

  /** Attach an external flow keyed by SESSION (D5) — for callers that know the
   *  session but not the runId (gateway sessions.send/steer with pryvaFlowId). */
  attachExternalFlowBySession(
    sessionKey: string,
    flowId: string,
    source: FlowSource,
    parentFlowId?: string,
    agent?: string,
    jobId?: string,
  ): void {
    this.pendingExternalBySession.set(sessionKey, { flowId, source, parentFlowId, agent, jobId });
  }

  /** Take + clear a session-keyed external-flow attachment, if any (idempotent). */
  consumeExternalFlowBySession(sessionKey: string | undefined): PendingExternal | undefined {
    if (!sessionKey) return undefined;
    const p = this.pendingExternalBySession.get(sessionKey);
    if (p) this.pendingExternalBySession.delete(sessionKey);
    return p;
  }

  /** Force the source a fresh run will be minted with (D6 followup drain). */
  setSourceHint(runId: string, source: FlowSource): void {
    this.sourceHints.set(runId, source);
  }

  /** Force the source (+ parent flow, + trigger tag) a fresh run for a SESSION will be minted with:
   *  when the queue defers an unrelated message as a followup (D6), or a scheduled inner-voice
   *  self-wake fires (inner-voice.ts), the NEXT run on that session must mint a NEW flow with
   *  `source` (and the parent flow it hangs off) — NOT fold into the parent via the session bridge.
   *  `trigger` overrides the logged trigger tag (e.g. `first_contact_followup`) so the flow's origin
   *  is named beyond the coarse source. Consumed at before_agent_start ahead of the bridge. */
  setSourceHintBySession(
    sessionKey: string,
    source: FlowSource,
    parentFlowId?: string,
    trigger?: string,
  ): void {
    this.pendingSourceHintBySession.set(sessionKey, { source, parentFlowId, trigger });
  }

  consumeSourceHintBySession(
    sessionKey: string | undefined,
  ): { source: FlowSource; parentFlowId?: string; trigger?: string } | undefined {
    if (!sessionKey) return undefined;
    const h = this.pendingSourceHintBySession.get(sessionKey);
    if (h) this.pendingSourceHintBySession.delete(sessionKey);
    return h;
  }

  /** Drop a pending session source hint that will no longer fire (cancel-on-inbound for a scheduled
   *  inner-voice wake whose owner re-engaged before it ran). Idempotent — no-op if none pending. */
  clearSourceHintBySession(sessionKey: string | undefined): void {
    if (!sessionKey) return;
    this.pendingSourceHintBySession.delete(sessionKey);
  }

  /** Take + clear a pending external-flow attachment, if any (idempotent). */
  consumeExternalFlow(runId: string): PendingExternal | undefined {
    const p = this.pendingExternal.get(runId);
    if (p) this.pendingExternal.delete(runId);
    return p;
  }

  /** Take + clear a forced source hint, if any (idempotent). */
  consumeSourceHint(runId: string): FlowSource | undefined {
    const s = this.sourceHints.get(runId);
    if (s) this.sourceHints.delete(runId);
    return s;
  }

  /** Bind a run to an EXISTING externally-supplied flow (C1 public surface, D5). */
  bindExternalFlow(runId: string, flowId: string, source: FlowSource, parentFlowId?: string): void {
    this.bindFlow(flowId, source, { runId, parentFlowId });
  }

  /** Remember the prompt that started a run. Idempotent: the first non-empty text wins, so the
   *  second hook phase (prompt-build, which may carry a rebuilt prompt) never replaces it. */
  noteRunTrigger(runId: string, text: string | undefined): void {
    if (!text || !text.trim() || this.runTriggers.has(runId)) return;
    this.runTriggers.set(runId, { text, at: Date.now() });
  }

  getRunTrigger(runId: string | undefined): string | undefined {
    return runId ? this.runTriggers.get(runId)?.text : undefined;
  }

  getFlowForRun(runId: string): FlowBinding | null {
    return this.runs.get(runId) ?? null;
  }

  /** C1 surface: the flow bound to a session (read by flavor extensions). */
  getFlowForSession(sessionKey: string): { flowId: string; source: FlowSource } | null {
    const b = this.sessionBindings.get(sessionKey);
    return b ? { flowId: b.flowId, source: b.source } : null;
  }

  getFlowForSessionId(sessionId: string): FlowBinding | null {
    return this.sessionIdBindings.get(sessionId) ?? null;
  }

  /**
   * Structural resolution for a telemetry/outbound step. `runId` is per-turn-exact
   * and always wins. Between the two SESSION-scoped fallbacks, the FRESHEST binding
   * (larger `startedAt`) wins — NOT a fixed sessionId-before-sessionKey order.
   *
   * WHY FRESHEST, NOT FIXED ORDER: the two session maps are refreshed at DIFFERENT
   * moments. `onMessageReceived` rebinds `sessionKey` on EVERY inbound, but
   * `sessionId` is only (re)bound later at `before_agent_start`. So between a new
   * message arriving and its agent run starting, the PRIOR turn's `sessionId`
   * binding is still present and STALE. A fixed "sessionId first" order made that
   * stale binding win over the current inbound's fresh `sessionKey` binding, so the
   * whole agent turn (and its telemetry) got attributed to the previous turn's flow
   * while the real inbound flow dead-ended — the fragmentation bug (flawless-flow
   * RC; observed on prod Mina 2026-07-08: fl-a08… stole a turn from fl-7eb…).
   * Preferring the freshest binding makes the current inbound win, and is a no-op
   * once before_agent_start rebinds both maps to the same flow for the live turn.
   * Returns null when nothing binds — the caller logs `fl-unbound` + WARN.
   */
  resolve(runId?: string, sessionId?: string, sessionKey?: string): FlowBinding | null {
    if (runId) {
      const b = this.runs.get(runId);
      if (b) return b;
    }
    const bySid = sessionId ? this.sessionIdBindings.get(sessionId) : undefined;
    const bySk = sessionKey ? this.sessionBindings.get(sessionKey) : undefined;
    if (bySid && bySk) {
      return bySid.startedAt >= bySk.startedAt ? bySid : bySk;
    }
    return bySid ?? bySk ?? null;
  }

  /** GC evictions — TTL only, NEVER consulted by resolution. */
  gc(): void {
    const now = Date.now();
    const cutoff = now - TTL_MS;
    for (const [runId, b] of this.runs) {
      if (b.startedAt < cutoff) this.runs.delete(runId);
    }
    for (const [sk, b] of this.sessionBindings) {
      if (b.startedAt < cutoff) this.sessionBindings.delete(sk);
    }
    for (const [sid, b] of this.sessionIdBindings) {
      if (b.startedAt < cutoff) this.sessionIdBindings.delete(sid);
    }
    for (const [runId, t] of this.runTriggers) {
      if (t.at < cutoff) this.runTriggers.delete(runId);
    }
    this.lastGc = now;
  }

  private maybeGc(): void {
    if (Date.now() - this.lastGc < GC_INTERVAL_MS) return;
    this.gc();
  }
}

/**
 * Map an agent-run trigger string to a flow source (D1.2 normalizeTrigger). Real
 * trigger strings observed in src/auto-reply + src/cron: "user", "heartbeat"
 * (via params.isHeartbeat), "cron", "budget", "memory", "diagnostics", "manual",
 * "export-trajectory". "user" with NO channel binding (no message_received) is an
 * unattributed run (a followup drain is tagged explicitly via setSourceHint, not
 * via trigger) → surface as `system` rather than masquerading as an owner message.
 */
export function normalizeTrigger(trigger: string | undefined): FlowSource {
  switch (trigger) {
    case "heartbeat":
      return "heartbeat";
    case "cron":
      return "cron";
    case "budget":
    case "memory":
    case "diagnostics":
    case "manual":
    case "export-trajectory":
      return "system";
    default:
      return "system";
  }
}

// ---- C1: read-only surface published on globalThis for flavor extensions ----

export type PryvaFlowRegistryGlobal = {
  getFlowForSession(sessionKey: string): { flowId: string; source: FlowSource } | null;
  getFlowForRun(runId: string): FlowBinding | null;
  /** Telemetry fallback used by gateway attribution (buildGatewayAttribution) when a call site
   *  only knows the session id. MUST stay on this surface: attribution duck-types the global on
   *  it, so dropping it silently degrades every gateway ledger row to task=unknown. */
  getFlowForSessionId(sessionId: string): FlowBinding | null;
  /** The prompt that started a run (extensions send it to Cortex on a proactive owner turn). */
  getRunTrigger(runId: string | undefined): string | undefined;
  bindExternalFlow(runId: string, flowId: string, source: FlowSource, parentFlowId?: string): void;
  /** D5: attach an external flow by SESSION so a gateway sessions.send/steer run
   *  re-enters that flow. Consumed at before_agent_start. */
  attachExternalFlowBySession(
    sessionKey: string,
    flowId: string,
    source: FlowSource,
    parentFlowId?: string,
  ): void;
  /** I1: bind a flow to a session IMMEDIATELY (no agent run involved) — for gateway
   *  RPC methods like `send` that deliver a message synchronously via the outbound
   *  pipeline (message_sending/message_sent hooks) without ever starting a turn, so
   *  there is no before_agent_start to consume a pending attachment. The outbound
   *  hooks resolve via `registry.resolve(runId, sessionId, sessionKey)`, which reads
   *  this binding directly. */
  bindFlowToSession(sessionKey: string, flowId: string, source: FlowSource): void;
  /** D6: tag the next run on this session with `source` (deferred behind parentFlowId); `trigger`
   *  optionally overrides the logged trigger tag. */
  setSourceHintBySession(
    sessionKey: string,
    source: FlowSource,
    parentFlowId?: string,
    trigger?: string,
  ): void;
};

const GLOBAL_KEY = "__pryvaFlowRegistry";
const INSTANCE_KEY = "__pryvaFlowRegistryInstance";

/**
 * Get the process-wide FlowRegistry, creating it once and REUSING it across
 * plugin hot-reloads.
 *
 * WHY THIS MUST BE A SINGLETON: `registerPryvaPipelineHooks()` runs on every
 * plugin (re)registration, and there are SEVERAL at boot as the entrypoint
 * writes config (apiToken, hooks, model, …), each triggering a hot-reload. A
 * fresh `new FlowRegistry()` per reload silently DROPS the runId→flow bindings
 * of any in-flight run: e.g. the first-boot identity-bootstrap turn binds its
 * run in registry A at before_agent_start, a reload then swaps in an empty
 * registry B, and the run's later after_tool_call / llm_output telemetry
 * resolves in B → NO binding → logged to `fl-unbound` (the D1/D8 alarm). Keeping
 * ONE registry for the whole process makes bindings survive reloads.
 *
 * Stored on globalThis (survives even a full module re-eval) and duck-typed on
 * read so a re-imported module's differing class identity can't defeat reuse.
 */
export function getOrCreateSharedFlowRegistry(): FlowRegistry {
  const g = globalThis as Record<string, unknown>;
  const existing = g[INSTANCE_KEY] as FlowRegistry | undefined;
  if (existing && typeof existing.getFlowForRun === "function") {
    return existing;
  }
  const registry = new FlowRegistry();
  try {
    g[INSTANCE_KEY] = registry;
  } catch {
    // locked-down runtime — fall back to this per-call instance (best effort).
  }
  return registry;
}

/**
 * Publish a read-only view of the registry on globalThis so per-flavor extensions
 * (which run in the same plugin process) can READ the flow for a session without
 * minting. The native pipeline resolves structurally regardless; this surface
 * only lets extensions stop minting duplicate ids (D2).
 */
export function publishFlowRegistry(registry: FlowRegistry): PryvaFlowRegistryGlobal {
  const surface: PryvaFlowRegistryGlobal = {
    getFlowForSession: (sessionKey: string) => registry.getFlowForSession(sessionKey),
    getFlowForRun: (runId: string) => registry.getFlowForRun(runId),
    getFlowForSessionId: (sessionId: string) => registry.getFlowForSessionId(sessionId),
    getRunTrigger: (runId) => registry.getRunTrigger(runId),
    bindExternalFlow: (runId, flowId, source, parentFlowId) =>
      registry.bindExternalFlow(runId, flowId, source, parentFlowId),
    attachExternalFlowBySession: (sessionKey, flowId, source, parentFlowId) =>
      registry.attachExternalFlowBySession(sessionKey, flowId, source, parentFlowId),
    bindFlowToSession: (sessionKey, flowId, source) =>
      void registry.bindFlow(flowId, source, { sessionKey }),
    setSourceHintBySession: (sessionKey, source, parentFlowId, trigger) =>
      registry.setSourceHintBySession(sessionKey, source, parentFlowId, trigger),
  };
  try {
    (globalThis as Record<string, unknown>)[GLOBAL_KEY] = surface;
  } catch {
    // globalThis assignment can fail in locked-down runtimes; non-fatal — the
    // native pipeline still resolves structurally, the extension just can't read.
  }
  return surface;
}

export function getGlobalFlowRegistry(): PryvaFlowRegistryGlobal | null {
  return ((globalThis as Record<string, unknown>)[GLOBAL_KEY] as PryvaFlowRegistryGlobal) ?? null;
}

export { generateFlowId };
