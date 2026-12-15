/**
 * Inbound pipeline hooks: message_received (mint flow id, run Ear analysis) and
 * before_prompt_build (inject current time + Ear action plan). Also the
 * before_agent_start mint point — the second of the ONLY two places a flow id is
 * minted (the first being message_received). Flavor-agnostic — flavor-specific
 * prompt context (brand kit, identity, persona) is injected by the per-flavor
 * extensions in their own before_prompt_build hooks, and conversation-message
 * logging stays in those extensions too.
 */

import fs from "node:fs";
import path from "node:path";
import type { PluginHookMessageContext } from "../plugins/hook-message.types.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforeAgentRunEvent,
  PluginHookBeforeAgentRunResult,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
  PluginHookMessageReceivedEvent,
} from "../plugins/types.js";
import { markFastAckSent } from "./ack.js";
import { pryvaFetch, pryvaFetchQuotaAware, type PryvaQuotaRefusal } from "./backend.js";
import type { PipelineInboundContext } from "./context.js";
import { generateFlowId, normalizeTrigger, type FlowSource } from "./flow-registry.js";
import { rememberGroupName } from "./group-listen.js";
import { cancelInnerVoice, parseInnerVoiceDirective, scheduleInnerVoice } from "./inner-voice.js";
import { logFlowStep, sleep, type PryvaPipeline } from "./pipeline.js";
import { isOutOfScopePlan, scopePlanDirective } from "./scope.js";
import { currentTimeContext } from "./time.js";

// Inbound dedup — REQUIRED, not an optimization. Two dispatch paths re-fire
// message_received for the SAME message: (a) the plugin loads in more than one
// runtime context, and (b) when the reply session is held by a slow prior turn,
// the Telegram ingress spooler retries the SAME update on a backoff of up to
// ~60s — each retry fires the hook again. Without this guard every retry minted
// a fresh flow id and re-ran Ear (observed live: 5 duplicate flows + 5 Ear LLM
// calls for one message). Keyed on channel:sender:content; the 5 min window
// covers the full spool backoff.
const DEDUP_WINDOW_MS = 5 * 60 * 1000;
const recentInbound = new Map<string, number>();

function seenRecently(key: string): boolean {
  const now = Date.now();
  if (recentInbound.size > 500) {
    for (const [k, t] of recentInbound) {
      if (now - t > DEDUP_WINDOW_MS) {
        recentInbound.delete(k);
      }
    }
  }
  const prev = recentInbound.get(key);
  if (prev !== undefined && now - prev < DEDUP_WINDOW_MS) {
    return true;
  }
  recentInbound.set(key, now);
  return false;
}

// RUN-level dedup for before_agent_run — the complement to the message_received
// guard above. `seenRecently` dedups the flow-mint + Ear + ack; this dedups the
// actual agent RUN. A spool retry that re-dispatches the SAME message can still
// start a second agent run even after message_received skipped its mint, and that
// duplicate run is the expensive part. Kept SEPARATE from `recentInbound` on
// purpose: the message_received guard cannot simply move here — removing it
// reintroduces the 5-duplicate-flow / 5-duplicate-Ear bug documented above.
const recentAgentRuns = new Map<string, number>();

/** Cheap stable hash for the run-dedup key (djb2 → base36). Not cryptographic. */
function hashPrompt(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) {
    h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function seenRunRecently(key: string): boolean {
  const now = Date.now();
  if (recentAgentRuns.size > 500) {
    for (const [k, t] of recentAgentRuns) {
      if (now - t > DEDUP_WINDOW_MS) {
        recentAgentRuns.delete(k);
      }
    }
  }
  const prev = recentAgentRuns.get(key);
  if (prev !== undefined && now - prev < DEDUP_WINDOW_MS) {
    return true;
  }
  recentAgentRuns.set(key, now);
  return false;
}

/**
 * before_agent_run input gate — blocks a DUPLICATE agent run for the same inbound
 * message (spool retry / re-dispatch), the run-level complement to the
 * message_received dedup. Scoped to genuine channel messages (senderId + channel +
 * prompt): heartbeat / cron / system runs carry no senderId and legitimately repeat
 * identical prompts, so they are NEVER gated. Same 5-min window + semantics as the
 * message_received guard (an exact channel:sender repeat within the window is
 * treated as a duplicate — matching existing behavior, not a new drop policy).
 */
export async function onBeforeAgentRun(
  pipeline: PryvaPipeline,
  event: PluginHookBeforeAgentRunEvent,
  ctx: PluginHookAgentContext,
): Promise<PluginHookBeforeAgentRunResult | void> {
  const prompt = (event?.prompt || "").trim();
  const sender = event?.senderId;
  const channel = event?.channelId;
  if (!prompt || !sender || !channel) {
    return;
  }
  const key = `${ctx?.sessionKey ?? `${channel}:${sender}`}|${hashPrompt(prompt)}`;
  if (seenRunRecently(key)) {
    pipeline.log.debug(`blocked duplicate inbound run (channel=${channel} sender=${sender})`);
    return {
      outcome: "block",
      reason: "pryva: duplicate inbound run (spool retry / re-dispatch)",
      category: "dedup",
    };
  }

  // Ear wait loop: wait for the ear to settle (earPlan OR quotaRefused) when an
  // ear run is EXPECTED (content present, ear not disabled). Enter on expectation,
  // not on earStarted — earStarted can still be false if this hook fires before
  // runEar sets it (race between fire-and-forget message_received and the agent
  // run scheduler). Terminate on EITHER outcome so a quota refusal (which never
  // sets earPlan) does not spin the full 15s.
  let entry = pipeline.ctxStore.findByRecipient(sender, channel);
  const earExpected = !!prompt && !pipeline.cfg.pipeline.disableEar;
  if (earExpected && entry && !entry.earPlan && !entry.quotaRefused) {
    for (let i = 0; i < 150 && entry && !entry.earPlan && !entry.quotaRefused; i++) {
      await sleep(100);
      entry = pipeline.ctxStore.findByRecipient(sender, channel);
    }
  }
  const isOutOfScope = isOutOfScopePlan(entry?.earPlan);
  if (isOutOfScope) {
    for (let i = 0; i < 30 && entry?.scopeReplyDelivered === undefined; i++) {
      await sleep(50);
    }
    if (entry?.scopeReplyDelivered === true) {
      pipeline.log.debug(`blocked out-of-scope inbound run (channel=${channel} sender=${sender})`);
      return {
        outcome: "block",
        reason: "pryva: Ear answered out-of-scope request directly",
        category: "scope",
      };
    }
  }

  // Quota gate (T366/T493): the ear returned 402 — block the agent run
  // unconditionally. A quota refusal is a deliberate decision to stop; timing out
  // on delivery confirmation is not evidence the decision was wrong. Fail CLOSED:
  // block on anything other than confirmed successful delivery, and log the
  // undelivered case as an alarm so it is never swallowed silently.
  if (entry?.quotaRefused) {
    for (let i = 0; i < 30 && entry.quotaRefused.delivered === undefined; i++) {
      await sleep(50);
    }
    const delivered = entry.quotaRefused.delivered === true;
    if (!delivered) {
      const reason = entry.quotaRefused.delivered === false ? "send_failed" : "timeout";
      pipeline.log.warn(
        `quota refusal NOT delivered (${reason}), blocking anyway (channel=${channel} sender=${sender})`,
      );
      logFlowStep(
        pipeline,
        { flowId: entry.flowId },
        {
          step_name: "quota_refusal_undelivered",
          step_type: "alarm",
          status: "error",
          metadata: { reason, channel, sender, quota_guard: true },
        },
      );
    }
    pipeline.log.debug(
      `blocked quota-refused inbound run (channel=${channel} sender=${sender} delivered=${delivered})`,
    );
    return {
      outcome: "block",
      reason: `pryva: quota exceeded — refusal ${delivered ? "delivered" : "undelivered"}`,
      category: "quota",
    };
  }
}

function isQuotaRefusal(result: unknown): result is PryvaQuotaRefusal {
  return (
    result !== null &&
    typeof result === "object" &&
    (result as PryvaQuotaRefusal).quotaRefused === true &&
    (result as PryvaQuotaRefusal).status === 402
  );
}

/** Run the Ear analysis stage and store the plan on the context. */
async function runEar(pipeline: PryvaPipeline, entry: PipelineInboundContext): Promise<void> {
  entry.earStarted = true;
  const result = await pryvaFetchQuotaAware(
    pipeline.cfg,
    "POST",
    "/pipeline/ear",
    {
      message: entry.originalMessage,
      sender_id: entry.from,
      channel: entry.channel,
      conversation_id: entry.conversationId,
    },
    { flowId: entry.flowId },
  );
  if (isQuotaRefusal(result)) {
    entry.quotaRefused = { detail: result.detail };
    return;
  }
  if (result && typeof result === "object") {
    entry.earPlan = result as Record<string, unknown>;
  }
}

/**
 * Deliver a native fast-ack (D3) via the channel layer's core `sendMessage` —
 * NOT by spawning the CLI. Lazy-imported so the inbound path never pays the
 * outbound-module load cost unless a fast-ack actually fires. Resolves the
 * gateway from the captured raw cfg. Fire-and-forget at every call site: a
 * delivery failure is logged at debug level and swallowed (best-effort) — the
 * ack is a courtesy greeting, never a load-bearing message.
 */
async function deliverFastAck(
  pipeline: PryvaPipeline,
  opts: {
    to: string;
    content: string;
    channel: string;
    accountId?: string;
    sessionKey?: string;
  },
): Promise<boolean> {
  if (!pipeline.rawCfg) {
    return false;
  }
  try {
    const { sendMessage } = await import("../infra/outbound/message.js");
    markFastAckSent(opts.to, opts.content);
    await sendMessage({
      to: opts.to,
      content: opts.content,
      channel: opts.channel,
      ...(opts.accountId ? { accountId: opts.accountId } : {}),
      // Carry the inbound session so this delivery's `message_sent` hook resolves
      // structurally to THIS flow (bound at message_received) instead of firing
      // hookless / unbound — otherwise the fast-ack's `ocw_outbound_delivered`
      // telemetry lands on `fl-unbound` (the flawless-flow I1 alarm).
      ...(opts.sessionKey ? { requesterSessionKey: opts.sessionKey } : {}),
      cfg: pipeline.rawCfg,
      bestEffort: true,
    });
    return true;
  } catch (err) {
    pipeline.log.debug(`fast-ack delivery failed: ${String(err)}`);
    return false;
  }
}

/**
 * Log a `flow_start` trigger marker (C2). Called once per mint — from
 * message_received for message-triggered flows, and from before_agent_start for
 * non-message-triggered runs (heartbeat/cron/system/followup).
 */
function logFlowStart(
  pipeline: PryvaPipeline,
  flowId: string,
  source: FlowSource,
  opts: {
    trigger?: string;
    runId?: string;
    sessionKey?: string;
    channel?: string;
    sender?: string;
    parentFlowId?: string;
  },
): string {
  return logFlowStep(
    pipeline,
    { flowId },
    {
      step_name: "flow_start",
      step_type: "trigger",
      status: "ok",
      metadata: {
        source,
        trigger: opts.trigger ?? null,
        channel: opts.channel ?? null,
        sender: opts.sender ?? null,
        ...(opts.runId ? { run_id: opts.runId } : {}),
        ...(opts.sessionKey ? { session_key: opts.sessionKey } : {}),
        ...(opts.parentFlowId ? { parent_flow_id: opts.parentFlowId } : {}),
      },
    },
  );
}

/**
 * Log a `flow_resume` marker (C2) — a run that RE-ENTERS an existing flow rather
 * than starting a new one. The only producer today is an NCW completion
 * (D5, source="ncw_completion"); the seam is generic so future same-flow
 * continuations reuse it.
 */
function logFlowResume(
  pipeline: PryvaPipeline,
  flowId: string,
  source: FlowSource,
  opts: {
    agent?: string;
    jobId?: string;
    runId?: string;
    sessionKey?: string;
    parentFlowId?: string;
  },
): string {
  return logFlowStep(
    pipeline,
    { flowId },
    {
      step_name: "flow_resume",
      step_type: "trigger",
      status: "ok",
      metadata: {
        source,
        ...(opts.agent ? { agent: opts.agent } : {}),
        ...(opts.jobId ? { job_id: opts.jobId } : {}),
        ...(opts.runId ? { run_id: opts.runId } : {}),
        ...(opts.sessionKey ? { session_key: opts.sessionKey } : {}),
        ...(opts.parentFlowId ? { parent_flow_id: opts.parentFlowId } : {}),
      },
    },
  );
}

export async function onMessageReceived(
  pipeline: PryvaPipeline,
  event: PluginHookMessageReceivedEvent,
  ctx: PluginHookMessageContext,
): Promise<void> {
  const channel = ctx?.channelId || "unknown";
  const from = event?.from || "";
  const content = event?.content || "";
  const groupSubject = event.metadata?.groupSubject;
  if (event.isGroup === true && event.groupId) {
    rememberGroupName(
      channel,
      event.groupId,
      typeof groupSubject === "string" ? groupSubject : undefined,
    );
  }
  if (!from && !content) {
    return;
  }

  // Same message re-dispatched (spool retry / dual runtime context) → the first
  // firing already minted the flow and ran Ear; the stored context serves the
  // eventual agent turn. Skip everything.
  if (content && seenRecently(`${channel}:${from}:${content}`)) {
    return;
  }

  const conversationId = ctx?.conversationId ?? null;
  // ctx.sessionKey is the SAME value the agent run sees as params.sessionKey
  // (hook-message.types.ts), so binding it here lets before_agent_start + every
  // telemetry/outbound step resolve back to THIS flow structurally.
  const sessionKey = ctx?.sessionKey ?? pipeline.ctxStore.key(conversationId, channel, from);
  const runId = ctx?.runId;

  // Cancel-on-inbound: the owner re-engaged, so any pending inner-voice self-wake for this session
  // is moot — drop the scheduled wake and its source hint. Cheap no-op unless one is actually armed.
  // Runs before we mint this message's flow (attributes the cancel to the parent/greeting flow).
  void cancelInnerVoice(pipeline, sessionKey);

  const flowId = generateFlowId();

  // Provisional source: internal channel → internal_chat; otherwise contact by
  // default and refine to owner_message after Ear resolves is_owner. Bind
  // IMMEDIATELY (before Ear) so the agent run — whenever it starts — resolves to
  // this flow. Both runId (populated for message_received) and sessionKey are
  // bound; message_received is fire-and-forget, so the runId binding may not win
  // every race, which is exactly why before_agent_start also bridges via
  // sessionKey (race-safe).
  const provisionalSource: FlowSource =
    channel === "internal" ? "internal_chat" : "contact_message";
  const binding = pipeline.registry.bindFlow(flowId, provisionalSource, {
    runId,
    sessionKey,
    channel,
    sender: from,
  });

  const entry: PipelineInboundContext = {
    from,
    channel,
    conversationId,
    flowId,
    originalMessage: content,
    earPlan: null,
    earStarted: false,
    timestamp: Date.now(),
  };
  pipeline.ctxStore.set(pipeline.ctxStore.key(conversationId, channel, from), entry);
  pipeline.ctxStore.cleanupStale();

  // Fast-ack is now Ear-DRIVEN (owner 2026-07-11): the Ear already analyzes the message and
  // emits a contextual `ack_text` in the sender's own register ("olur, bir bakayım" /
  // "tamam, hazırlıyorum"). A deterministic canned pool produced context-blind, robotic acks
  // (it answered a directive with "Hemen bakıyorum…"). So we no longer send a canned ack here;
  // the ack is delivered from the Ear-settle block below using earPlan.ack_text. Trade-off the
  // owner accepted: the ack now lands after Ear (~1-3 s) instead of <1 s, but is always in-context.

  // D6 (safe steering): let the backend abort any in-flight NCW work this message invalidates
  // (e.g. "make it tiktok not instagram" while an instagram plan is generating). Fire-and-forget —
  // the backend is a cheap DB-gated no-op when nothing is running, and this NEVER blocks the turn
  // or changes queue routing (the message still steers into the active run via OCW's queue).
  if (content) {
    void pryvaFetch(
      pipeline.cfg,
      "POST",
      "/pipeline/steer-check",
      { session_key: sessionKey, new_message: content },
      { flowId },
    ).catch(() => {});
  }

  // flow_start finalizer (C2): the flow is ALREADY bound structurally (above), so
  // nothing is orphaned during the Ear window. We log the flow_start STEP after
  // Ear so `source` reflects is_owner — but ALWAYS log it (finally), even if Ear
  // throws/times out, so a flow can never end up without its trigger marker.
  const finalizeFlowStart = (refineFromEar: boolean) => {
    if (refineFromEar && channel !== "internal") {
      binding.source = entry.earPlan?.is_owner === true ? "owner_message" : "contact_message";
    }
    logFlowStart(pipeline, flowId, binding.source, {
      trigger: "user",
      runId,
      sessionKey,
      channel,
      sender: from,
    });
  };

  // Ear is FIRE-AND-FORGET (D3): before_prompt_build has its own wait-loop for the
  // plan, so message_received must not block on Ear latency. flow_start is logged
  // when Ear settles (finally); if Ear is disabled/empty, log it immediately.
  if (content && !pipeline.cfg.pipeline.disableEar) {
    void (async () => {
      try {
        await runEar(pipeline, entry);

        if (entry.quotaRefused) {
          logFlowStep(
            pipeline,
            { flowId },
            {
              step_name: "quota_refused",
              step_type: "action",
              status: "ok",
              output_text: entry.quotaRefused.detail.slice(0, 200),
              metadata: { quota_guard: true, channel, sender: from },
            },
          );
          entry.quotaRefused.delivered = await deliverFastAck(pipeline, {
            to: from,
            content: entry.quotaRefused.detail,
            channel,
            sessionKey,
          });
          return;
        }

        const intent = typeof entry.earPlan?.intent === "string" ? entry.earPlan.intent : "";
        pipeline.log.debug(`ear intent=${intent} [${flowId}]`);

        // Ear-driven ack (replaces the old canned fast-ack). The Ear sets a short, contextual
        // ack_text (sender's language + register) for any non-trivial turn, and null for a
        // short_circuit (trivial greeting/thanks — those need no ack). Deliver it now, before the
        // agent turn's real reply. Fire-and-forget, best-effort — a courtesy, never load-bearing.
        const ackText =
          typeof entry.earPlan?.ack_text === "string" ? entry.earPlan.ack_text.trim() : "";
        if (ackText && entry.earPlan?.short_circuit !== true) {
          logFlowStep(
            pipeline,
            { flowId },
            {
              step_name: "fast_ack",
              step_type: "outbound",
              status: "ok",
              output_text: ackText,
              metadata: {
                pryva_ack: true,
                ear_driven: true,
                channel,
                sender: from,
              },
            },
          );
          void deliverFastAck(pipeline, {
            to: from,
            content: ackText,
            channel,
            sessionKey,
          });
        }
        // A longer out-of-scope request skipped the pre-agent quick-reply probe. Ear owns the
        // same behavior here: deliver its generated one-sentence rejection, then let
        // before_agent_run block the main LLM only after delivery succeeds.
        const scopeReply =
          isOutOfScopePlan(entry.earPlan) && typeof entry.earPlan?.direct_reply === "string"
            ? entry.earPlan.direct_reply.trim()
            : "";
        if (scopeReply) {
          logFlowStep(
            pipeline,
            { flowId },
            {
              step_name: "ear_scope_rejection",
              step_type: "outbound",
              status: "ok",
              input_text: content.slice(0, 500),
              output_text: scopeReply.slice(0, 500),
              metadata: {
                scope_rejection: true,
                ear_direct: true,
                channel,
                sender: from,
              },
            },
          );
          entry.scopeReplyDelivered = await deliverFastAck(pipeline, {
            to: from,
            content: scopeReply,
            channel,
            sessionKey,
          });
        }
        // Ear-path inner-voice directive (first-contact greeting that reached the Ear instead of
        // being claimed): schedule the same self-wake. Mutually exclusive with the claim path per
        // inbound. Fail-open — absent/invalid → nothing scheduled.
        const directive = parseInnerVoiceDirective(entry.earPlan?.inner_voice);
        if (directive) {
          void scheduleInnerVoice(pipeline, {
            sessionKey,
            directive,
            parentFlowId: flowId,
            channel,
          });
        }
      } catch (err) {
        pipeline.log.debug(`ear failed: ${String(err)}`);
      } finally {
        finalizeFlowStart(true);
      }
    })();
  } else {
    finalizeFlowStart(false);
  }
}

const BRIDGE_FLOW_SOURCES = new Set<string>(["internal_chat", "inner_voice", "system"]);

function bridgeFlowSource(value: unknown): FlowSource {
  return typeof value === "string" && BRIDGE_FLOW_SOURCES.has(value)
    ? (value as FlowSource)
    : "internal_chat";
}

function sessionKeysMatch(written: string, runKey: string): boolean {
  if (!written || !runKey) return false;
  if (written === runKey) return true;
  // The bridge names the chat key; the gateway run key is agent:<id>:<chat key>.
  return runKey.endsWith(`:${written}`) || written.endsWith(`:${runKey}`);
}

/** Flow id the agent bridge wrote. The gateway process does not see the CLI env. */
function takeBridgeFlowFile(
  sessionKey: string | undefined,
): { flowId: string; source: FlowSource } | undefined {
  if (!sessionKey) return undefined;
  const dir = process.env.PRYVA_AGENT_FLOW_DIR || "/tmp/pryva-agent-flow";
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const now = Date.now();
  let best: { flowId: string; source: FlowSource; mtime: number; file: string } | undefined;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > 15 * 60 * 1000) {
        fs.unlinkSync(file);
        continue;
      }
      const body = JSON.parse(fs.readFileSync(file, "utf8")) as {
        flowId?: unknown;
        source?: unknown;
        sessionKey?: unknown;
      };
      const flowId = typeof body.flowId === "string" ? body.flowId.trim() : "";
      const written = typeof body.sessionKey === "string" ? body.sessionKey : "";
      if (!flowId || !sessionKeysMatch(written, sessionKey)) continue;
      if (!best || stat.mtimeMs >= best.mtime) {
        best = {
          flowId,
          source: bridgeFlowSource(body.source),
          mtime: stat.mtimeMs,
          file,
        };
      }
    } catch {
      continue;
    }
  }
  if (!best) return undefined;
  try {
    fs.unlinkSync(best.file);
  } catch {
    // A missing file on the next read still leaves this run bound.
  }
  return { flowId: best.flowId, source: best.source };
}

/** What both replacement phases carry of the retired before_agent_start event. */
type BeforeAgentStartPhaseEvent = { prompt: string; runId?: string };

/**
 * The second mint point (parent §D1.2). Fires at run start with the run's full
 * structural ctx (runId + sessionKey + trigger). Binds every non-message-triggered
 * run to a flow, and consumes external-flow attachments (D5 NCW continuation) /
 * source hints (D6 followup drain). Idempotent across the phases that replaced the
 * retired before_agent_start hook (model-resolve + prompt-build) via the
 * "already bound → no-op" guard.
 */
export async function onBeforeAgentStart(
  pipeline: PryvaPipeline,
  event: BeforeAgentStartPhaseEvent,
  ctx: PluginHookAgentContext,
): Promise<void> {
  const runId = ctx?.runId ?? event?.runId;
  // Without a runId we cannot bind structurally, and minting an unattributable
  // flow would only hide the gap — leave it; the run's telemetry resolves via
  // sessionKey or surfaces honestly as fl-unbound.
  if (!runId) {
    return;
  }

  // T2014: keep the prompt that started the run. A proactive owner turn has no inbound, and the
  // outbound Cortex review needs this text as its ledger [1] (`trigger_text`).
  pipeline.registry.noteRunTrigger(runId, event?.prompt);

  // 1. Already bound (message_received bound this run, or an earlier fire of
  //    this same hook did) → nothing to do. This is the idempotent guard.
  if (pipeline.registry.getFlowForRun(runId)) {
    return;
  }

  const sessionKey = ctx?.sessionKey;
  const sessionId = ctx?.sessionId;
  const channel = ctx?.channel;
  const sender = ctx?.senderId;

  // 1b. External flow via ENV (D4 internal chat / any backend-driven `openclaw agent --local`
  //     subprocess): the backend sets PRYVA_FLOW_ID (+ PRYVA_FLOW_SOURCE) in the subprocess env so
  //     this run RE-ENTERS that flow instead of minting a new one. CONSUME-ONCE (delete after read)
  //     so at most one run per process can pick it up — the long-lived gateway process never has
  //     these set (verified: not in the container/supervisor env), so this only ever fires for a
  //     backend-spawned local subprocess that carries exactly one run.
  const envFlowId = process.env.PRYVA_FLOW_ID;
  if (envFlowId) {
    delete process.env.PRYVA_FLOW_ID;
    const envSource = (process.env.PRYVA_FLOW_SOURCE as FlowSource) || "internal_chat";
    delete process.env.PRYVA_FLOW_SOURCE;
    pipeline.registry.bindFlow(envFlowId, envSource, {
      runId,
      sessionKey,
      sessionId,
    });
    logFlowResume(pipeline, envFlowId, envSource, { runId, sessionKey });
    return;
  }

  // 2. External flow attached (D5 NCW continuation): bind the EXISTING parent
  //    flow to this run and log a flow_resume — never a new flow (invariant I4).
  //    Runs started via gateway sessions.send/steer carrying pryvaFlowId attach
  //    it by SESSION (runId unknown at call time), so fall through to that map.
  //    This wins over a leftover bridge file: a CLI that never reached the gateway
  //    must not bind the next sessions.send to the old flow.
  const external =
    pipeline.registry.consumeExternalFlow(runId) ??
    pipeline.registry.consumeExternalFlowBySession(sessionKey);
  if (external) {
    pipeline.registry.bindFlow(external.flowId, external.source, {
      runId,
      sessionKey,
      sessionId,
      ...(external.parentFlowId ? { parentFlowId: external.parentFlowId } : {}),
    });
    logFlowResume(pipeline, external.flowId, external.source, {
      agent: external.agent,
      jobId: external.jobId,
      runId,
      sessionKey,
      parentFlowId: external.parentFlowId,
    });
    return;
  }

  // Gateway web chat: the bridge writes the caller's flow id. This process
  // does not inherit the CLI's PRYVA_FLOW_ID. Read it only when no explicit id was attached.
  const bridged = takeBridgeFlowFile(sessionKey);
  if (bridged) {
    pipeline.registry.bindFlow(bridged.flowId, bridged.source, {
      runId,
      sessionKey,
      sessionId,
    });
    logFlowResume(pipeline, bridged.flowId, bridged.source, {
      runId,
      sessionKey,
    });
    return;
  }

  // 3. Forced source hint (D6 followup drain): mint a NEW flow tagged followup,
  //    ahead of any session bridge, so a queued followup in the same
  //    conversation does NOT silently fold into the original message's flow.
  const hint = pipeline.registry.consumeSourceHint(runId);
  if (hint) {
    const flowId = generateFlowId();
    pipeline.registry.bindFlow(flowId, hint, {
      runId,
      sessionKey,
      sessionId,
      channel,
      sender,
    });
    logFlowStart(pipeline, flowId, hint, {
      trigger: ctx?.trigger,
      runId,
      sessionKey,
      channel,
      sender,
    });
    return;
  }

  // 3b. Session-keyed source hint: a NEW flow must be minted for the next run on this session,
  //     ahead of the bridge so it does NOT fold into the parent flow. Two producers today: the
  //     queue deferring an UNRELATED message as a `followup` (D6), and a scheduled inner-voice
  //     self-wake firing (source `inner_voice`). The hint's `trigger` (e.g. `first_contact_followup`)
  //     names the origin beyond the coarse source; falls back to the run's own trigger.
  const sessionHint = pipeline.registry.consumeSourceHintBySession(sessionKey);
  if (sessionHint) {
    const flowId = generateFlowId();
    pipeline.registry.bindFlow(flowId, sessionHint.source, {
      runId,
      sessionKey,
      sessionId,
      channel,
      sender,
      ...(sessionHint.parentFlowId ? { parentFlowId: sessionHint.parentFlowId } : {}),
    });
    logFlowStart(pipeline, flowId, sessionHint.source, {
      trigger: sessionHint.trigger ?? ctx?.trigger,
      runId,
      sessionKey,
      channel,
      sender,
      ...(sessionHint.parentFlowId ? { parentFlowId: sessionHint.parentFlowId } : {}),
    });
    return;
  }

  // 4. Race-safe bridge: message_received is fire-and-forget and may not have
  //    bound this runId yet, but it DID bind the sessionKey (same value the run
  //    sees). If a binding exists for this run/session, this turn belongs to it
  //    — bridge runId onto it, no mint, no new flow_start (invariant I2).
  //    The bridge exists ONLY for that inbound-message race. A heartbeat / cron / system
  //    run has no inbound message and is by definition a NEW trigger: bridging it onto whatever
  //    flow last touched the session (and refreshing that binding's startedAt so GC never
  //    evicts it) made ONE flow absorb 7 days of heartbeats on prod Defne (fl-2da7d80caac4,
  //    1297 steps, 210 turns). Self-wakes that must re-enter a flow are consumed above (steps
  //    1b/2/3b) before we get here, so skipping the bridge for these triggers is safe.
  //    Guard: heartbeat/cron/system have an explicit trigger ≠ "user" and are skipped outright.
  //    Cron-scheduled self-turns (scheduleSessionTurn) arrive with trigger undefined, BUT they
  //    always leave a consume-once marker (inner-voice.ts:252-261 → attachExternalFlowBySession
  //    or setSourceHintBySession) consumed by steps 2/3b BEFORE reaching this bridge. Today only
  //    inner-voice.ts:206 calls scheduleSessionTurn in product code, but the API is public
  //    (plugin SDK), so the marker invariant is convention, not enforced. A marker-less self-turn
  //    that reaches step 4 bridges silently — the warn below makes that visible.
  const selfWakeTrigger = ctx?.trigger !== undefined && ctx?.trigger !== "user";
  const existing = selfWakeTrigger ? null : pipeline.registry.resolve(runId, sessionId, sessionKey);
  if (existing) {
    if (!channel && !sender) {
      pipeline.log.warn(
        `bridge: binding run to existing flow without inbound evidence ` +
          `(flowId=${existing.flowId} source=${existing.source} sessionKey=${sessionKey} runId=${runId}) — ` +
          `possible marker-less self-turn; check steps 2/3b consume-once markers`,
      );
    }
    pipeline.registry.bindFlow(existing.flowId, existing.source, {
      runId,
      sessionKey,
      sessionId,
      ...(existing.parentFlowId ? { parentFlowId: existing.parentFlowId } : {}),
    });
    return;
  }

  // 5. Genuine non-message-triggered run (heartbeat / cron / system) → mint a
  //    new flow with the normalized trigger source.
  const source = normalizeTrigger(ctx?.trigger);
  const flowId = generateFlowId();
  pipeline.registry.bindFlow(flowId, source, {
    runId,
    sessionKey,
    sessionId,
    channel,
    sender,
  });
  logFlowStart(pipeline, flowId, source, {
    trigger: ctx?.trigger,
    runId,
    sessionKey,
    channel,
    sender,
  });
}

export function buildEarPlanBlock(entry: PipelineInboundContext): string | null {
  const earPlan = entry.earPlan;
  if (!earPlan || earPlan.fallback === true) {
    return null;
  }
  const lines: string[] = ["[Action Plan (from message analysis):"];
  if (typeof earPlan.intent === "string") {
    lines.push(`  Intent: ${earPlan.intent}`);
  }
  if (typeof earPlan.urgency === "string" && earPlan.urgency !== "normal") {
    lines.push(`  Urgency: ${earPlan.urgency}`);
  }
  if (earPlan.short_circuit === true) {
    lines.push("  Note: Simple message — respond briefly, no tools needed.");
  }
  const scopeDirective = scopePlanDirective(earPlan);
  if (scopeDirective) {
    lines.push(scopeDirective);
  }
  if (typeof earPlan.response_language === "string") {
    lines.push(`  Response language: ${earPlan.response_language}`);
  }
  if (typeof earPlan.response_style === "string") {
    lines.push(`  Response style: ${earPlan.response_style}`);
  }
  if (Array.isArray(earPlan.key_points) && earPlan.key_points.length > 0) {
    lines.push("  Key points to address:");
    for (const kp of earPlan.key_points) {
      lines.push(`    - ${String(kp)}`);
    }
  }
  if (Array.isArray(earPlan.warnings) && earPlan.warnings.length > 0) {
    lines.push("  Warnings:");
    for (const w of earPlan.warnings) {
      lines.push(`    - ${String(w)}`);
    }
  }
  const schedule = earPlan.schedule as { in_minutes?: unknown } | undefined;
  const schedMin = Number(schedule?.in_minutes);
  if (Number.isFinite(schedMin) && schedMin > 0) {
    const dueIso = new Date(entry.timestamp + schedMin * 60_000).toISOString();
    lines.push(
      `  Scheduling: the requested "${schedMin} min" resolves to EXACTLY ${dueIso}. ` +
        "Pass this verbatim as due_at — never compute timestamps yourself.",
    );
  }
  lines.push("]");
  return lines.join("\n");
}

export async function onBeforePromptBuild(
  pipeline: PryvaPipeline,
  _event: PluginHookBeforePromptBuildEvent,
  ctx: PluginHookAgentContext,
): Promise<PluginHookBeforePromptBuildResult | void> {
  // T500: scope the ear-plan lookup to the run's own conversation. A self-turn
  // (heartbeat/cron/scheduled_todo) has no sender, so ANY ear plan it finds via
  // findLatest() belongs to a DIFFERENT conversation — a cross-conversation
  // context leak. Sender-bearing runs use findByRecipient (exact match);
  // senderless runs skip the lookup entirely (no inbound → no ear plan to inject).
  const senderId = ctx.senderId;
  const channelId = ctx.channelId ?? ctx.channel;
  let best = senderId ? (pipeline.ctxStore.findByRecipient(senderId, channelId) ?? null) : null;

  // If Ear is in flight for the matched turn, wait briefly (up to ~15s).
  // A quota-refused ear never sets earPlan (backend returns the refusal, not a
  // plan), so without the quotaRefused conjunct this loop spins the full 15s.
  if (best && best.earStarted && !best.earPlan && !best.quotaRefused) {
    for (let i = 0; i < 150 && best && !best.earPlan && !best.quotaRefused; i++) {
      await sleep(100);
      best = senderId ? (pipeline.ctxStore.findByRecipient(senderId, channelId) ?? null) : null;
    }
  }

  // [CURRENT TIME] first in this hook's block — final prompt order is controlled
  // by register.ts priority (15): after flavor identity/[TODAY], before history.
  // Do not move time below the Ear plan; keep the clock as the first line here.
  const parts: string[] = [currentTimeContext(pipeline.timezone)];
  if (best) {
    const earBlock = buildEarPlanBlock(best);
    if (earBlock) {
      parts.push(earBlock);
    }
  }

  return { prependContext: parts.join("\n\n") };
}
