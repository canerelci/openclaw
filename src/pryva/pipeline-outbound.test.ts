import { beforeEach, describe, expect, it, vi } from "vitest";

const pryvaFetch = vi.fn();
vi.mock("./backend.js", () => ({
  pryvaFetch: (...args: unknown[]) => pryvaFetch(...args),
}));

const { onMessageSending } = await import("./pipeline-outbound.js");
const { noteToolCall } = await import("./stalling.js");

const HONEST =
  "Anladım, logo yerleşimini düzeltmek için markanın logo dosyasını ve görsel kurallarını " +
  "kontrol etmem lazım — **logo dosyasını** atabilir misin?";
const PROMISE = "Hemen yenisini hazırlıyorum, birkaç dakika içinde geliyor.";

type FetchCall = {
  path: string;
  body: Record<string, unknown>;
  opts: { flowId?: string };
};

function calls(): FetchCall[] {
  return pryvaFetch.mock.calls.map((c) => ({
    path: c[2] as string,
    body: c[3] as Record<string, unknown>,
    opts: (c[4] ?? {}) as { flowId?: string },
  }));
}

const runTriggers: Record<string, string> = {};

type Binding = { flowId: string; source?: string } | null;

function makePipeline(
  binding: Binding,
  matched: {
    originalMessage?: string;
    earPlan?: unknown;
    flowId?: string;
  } | null = {
    originalMessage: "3. görseli beğenmedim",
    earPlan: null,
    // Default: inbound flow matches the binding so genuine-reply tests still hit Cortex.
    flowId: binding?.flowId,
  },
) {
  return {
    cfg: { pipeline: {} },
    ctxStore: {
      findByRecipient: () => matched,
      findLatest: vi.fn(() => ({
        originalMessage: "UNRELATED office-room inbound — must never be used",
        earPlan: null,
        flowId: "fl-office-room-borrow",
      })),
    },
    registry: {
      resolve: vi.fn(() =>
        binding
          ? {
              flowId: binding.flowId,
              source: binding.source ?? "owner_message",
            }
          : null,
      ),
      getRunTrigger: vi.fn((runId?: string) => (runId ? runTriggers[runId] : undefined)),
    },
    log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as never;
}

beforeEach(() => {
  pryvaFetch.mockReset();
  pryvaFetch.mockResolvedValue(null);
});

describe("onMessageSending flow attribution", () => {
  it("attributes Cortex/Mouth to the producing run's flow, resolved by runId", async () => {
    const pipeline = makePipeline({ flowId: "fl-real" });
    await onMessageSending(pipeline, { to: "owner", content: HONEST }, {
      channelId: "whatsapp",
      sessionKey: "agent:main:main",
      runId: "run-7",
    } as never);

    const resolve = (pipeline as unknown as { registry: { resolve: ReturnType<typeof vi.fn> } })
      .registry.resolve;
    expect(resolve).toHaveBeenCalledWith("run-7", undefined, "agent:main:main");

    const cortex = calls().find((c) => c.path === "/pipeline/cortex");
    expect(cortex?.opts.flowId).toBe("fl-real");
    expect(cortex?.opts.flowId).not.toBe("fl-unbound");
  });

  it("falls back to fl-unbound (and warns) only when nothing binds — and skips Cortex", async () => {
    // No binding + no matched flow → fl-unbound attribution on the sending step,
    // but Cortex must NOT run (AND-gate fails; previously this burnt a QA call on
    // system pushes with wrong/empty original_message).
    const pipeline = makePipeline(null, null);
    await onMessageSending(pipeline, { to: "owner", content: HONEST }, {
      channelId: "whatsapp",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(false);
    const step = calls().find(
      (c) => c.path === "/flows/log-step" && c.body.step_name === "ocw_message_sending",
    );
    expect(step?.opts.flowId).toBe("fl-unbound");
    expect(
      (pipeline as unknown as { log: { warn: ReturnType<typeof vi.fn> } }).log.warn,
    ).toHaveBeenCalledWith(expect.stringContaining("outbound unbound"));
  });
});

describe("onMessageSending error-reply neutralization", () => {
  const BILLING_ERROR =
    "⚠️ Anthropic returned a billing error — your API key has run out of credits or has an " +
    "insufficient balance. Check your Anthropic billing dashboard and top up or switch to a " +
    "different API key.";

  it("replaces operator-facing error copy with brand-neutral text and skips Cortex/Mouth", async () => {
    const pipeline = makePipeline({ flowId: "fl-real" });

    const result = await onMessageSending(
      pipeline,
      { to: "owner", content: BILLING_ERROR, isError: true },
      {
        channelId: "whatsapp",
        sessionKey: "agent:main:main",
        runId: "run-billing",
      } as never,
    );

    expect(result?.content).toBeDefined();
    expect(result?.content).not.toContain("Anthropic");
    expect(result?.content).not.toContain("credits");
    expect(result?.content).not.toContain("billing dashboard");
    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(false);
    expect(calls().some((c) => c.path === "/pipeline/mouth")).toBe(false);
  });

  it("localizes the neutral copy to Turkish when the original error text is Turkish", async () => {
    const pipeline = makePipeline({ flowId: "fl-real" });
    const trError =
      "Üzgünüz, API sağlayıcımız bir faturalama hatası döndü. API anahtarınızın kredileri " +
      "bitti veya yetersiz bakiyesi var.";

    const result = await onMessageSending(
      pipeline,
      { to: "owner", content: trError, isError: true },
      { channelId: "whatsapp", runId: "run-billing-tr" } as never,
    );

    expect(result?.content).toMatch(/[ığşçöüİĞŞÇÖÜ]/);
    expect(result?.content).not.toContain("faturalama");
    expect(result?.content).not.toContain("API anahtar");
  });

  it("logs a flow-step for the neutralization, attributed to the producing flow", async () => {
    const pipeline = makePipeline({ flowId: "fl-real" });

    await onMessageSending(pipeline, { to: "owner", content: BILLING_ERROR, isError: true }, {
      channelId: "whatsapp",
      runId: "run-billing",
    } as never);

    const step = calls().find(
      (c) => c.path === "/flows/log-step" && c.body.step_name === "ocw_error_reply_neutralized",
    );
    expect(step?.opts.flowId).toBe("fl-real");
  });
});

describe("onMessageSending zero-tool stalling (T2021, D644)", () => {
  const STALL = { issues: [{ type: "zero_tool_stall" }] };
  const blockedSteps = () =>
    calls().filter(
      (c) => c.path === "/flows/log-step" && c.body.step_name === "ocw_empty_promise_blocked",
    );
  const send = (runId: string, language?: string) =>
    onMessageSending(
      makePipeline(
        { flowId: "fl-real" },
        {
          originalMessage: "3. görseli beğenmedim",
          earPlan: language ? { response_language: language } : null,
          flowId: "fl-real",
        },
      ),
      { to: "owner", content: PROMISE },
      { channelId: "whatsapp", sessionKey: "agent:main:main", runId } as never,
    );

  it("a typed zero_tool_stall with no work tool becomes the honest line, in the Ear's language", async () => {
    pryvaFetch.mockImplementation(async (_c, _m, path: string) =>
      path === "/pipeline/cortex" ? STALL : null,
    );
    const tr = await send("run-stall-tr", "tr");
    expect(tr?.content).toContain("Bu konuda bir güncelleme vermeye çalıştım");
    const en = await send("run-stall-en", "en");
    expect(en?.content).toContain("I tried to give you an update");
    expect(blockedSteps()).toHaveLength(2);
    expect(blockedSteps()[0]?.opts.flowId).toBe("fl-real");
    // Decided at that point: Mouth never gets the chance to put the promise back.
    expect(calls().some((c) => c.path === "/pipeline/mouth")).toBe(false);
  });

  it("defaults the honest line to English when the Ear gave no language", async () => {
    pryvaFetch.mockImplementation(async (_c, _m, path: string) =>
      path === "/pipeline/cortex" ? { issues: [{ type: "false_completion" }] } : null,
    );
    const out = await send("run-stall-none");
    expect(out?.content).toContain("I tried to give you an update");
  });

  it("sends Cortex's own content when it supplied one", async () => {
    pryvaFetch.mockImplementation(async (_c, _m, path: string) =>
      path === "/pipeline/cortex"
        ? { ...STALL, content: "Logoyu atar mısın, oradan başlayayım." }
        : null,
    );
    const out = await send("run-stall-content", "tr");
    expect(out?.content).toBe("Logoyu atar mısın, oradan başlayayım.");
    expect(blockedSteps()[0]?.body.metadata).toMatchObject({
      method: "cortex",
    });
  });

  it("leaves the reply alone when the run did work", async () => {
    pryvaFetch.mockImplementation(async (_c, _m, path: string) =>
      path === "/pipeline/cortex" ? STALL : null,
    );
    noteToolCall("run-stall-work", "image_gen");
    const out = await send("run-stall-work", "tr");
    expect(out).toBeUndefined();
    expect(blockedSteps()).toHaveLength(0);
  });

  it("promise wording is not acted on unless Cortex typed it", async () => {
    pryvaFetch.mockImplementation(async (_c, _m, path: string) =>
      path === "/pipeline/cortex" ? { issues: [] } : null,
    );
    const out = await send("run-stall-untyped", "tr");
    expect(out).toBeUndefined();
    expect(blockedSteps()).toHaveLength(0);
  });
});

describe("onMessageSending Mouth gate (T2021, D644)", () => {
  const run = async (content: string) => {
    await onMessageSending(makePipeline({ flowId: "fl-real" }), { to: "owner", content }, {
      channelId: "whatsapp",
      runId: "run-mouth",
    } as never);
    return calls().some((c) => c.path === "/pipeline/mouth");
  };
  it("a reply to the inbound longer than 80 characters goes to Mouth, markup or not", async () => {
    expect(
      await run(
        "Anladım, logo yerleşimini düzeltmek için markanın logo dosyasını ve görsel kurallarını görmem lazım.",
      ),
    ).toBe(true);
  });
  it("a short reply does not, even with markdown or a UUID-shaped token", async () => {
    expect(await run("**Tamam**, 3f2a9c1e-77b0 numaralı işi `kapattım`.")).toBe(false);
  });
});

describe("onMessageSending T245 Cortex/Mouth AND-gate", () => {
  const SYSTEM_PUSH =
    "Ekip odasından: Zeytinyağlı enginar tarifi hazır — sahibine ilet, " +
    "bu bir sistem push metni ve QA kararı vermemelisin.";

  it("T496: runs Cortex (but NOT Mouth) for system-source push — proactive owner-facing", async () => {
    const pipeline = makePipeline(
      { flowId: "fl-system", source: "system" },
      {
        originalMessage: "eski owner mesajı",
        earPlan: null,
        flowId: "fl-old-owner",
      },
    );

    await onMessageSending(pipeline, { to: "telegram:1511273575", content: SYSTEM_PUSH }, {
      channelId: "telegram",
      sessionKey: "agent:main:main",
    } as never);

    // T496: Cortex now runs for proactive owner-facing sources.
    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
    // Mouth stays gated on isReplyToMatchedInbound (Sinan 2026-07-11).
    expect(calls().some((c) => c.path === "/pipeline/mouth")).toBe(false);
    // findLatest must NOT be consulted for inbound matching.
    expect(
      (
        pipeline as unknown as {
          ctxStore: { findLatest: ReturnType<typeof vi.fn> };
        }
      ).ctxStore.findLatest,
    ).not.toHaveBeenCalled();
  });

  it("skips Cortex when flow-match fails (owner-push inherits old inbound via findByRecipient)", async () => {
    // Same shape as the enginar bug: findByRecipient hits owner's LAST inbound (flow G)
    // but the push binding is a different/system flow → mismatch → skip.
    const pipeline = makePipeline(
      { flowId: "fl-push", source: "owner_message" },
      {
        originalMessage: "owner old question",
        earPlan: null,
        flowId: "fl-old-inbound",
      },
    );

    await onMessageSending(pipeline, { to: "telegram:1", content: SYSTEM_PUSH }, {
      channelId: "telegram",
      runId: "run-push",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(false);
  });

  it("runs Cortex for a genuine agent reply (source allowlist + flow match)", async () => {
    const pipeline = makePipeline(
      { flowId: "fl-turn", source: "owner_message" },
      {
        originalMessage: "3. görseli beğenmedim",
        earPlan: null,
        flowId: "fl-turn",
      },
    );

    await onMessageSending(pipeline, { to: "owner", content: HONEST }, {
      channelId: "whatsapp",
      sessionKey: "agent:main:main",
      runId: "run-7",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
    expect(calls().find((c) => c.path === "/pipeline/cortex")?.opts.flowId).toBe("fl-turn");
  });

  it("T496: runs Cortex for proactive source even with no inbound match", async () => {
    const pipeline = makePipeline({ flowId: "fl-sys", source: "system" }, null);

    await onMessageSending(pipeline, { to: "telegram:9", content: SYSTEM_PUSH }, {
      channelId: "telegram",
    } as never);

    // T496: proactive owner-facing sources now get Cortex.
    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
    // findLatest must NOT be consulted for inbound matching.
    expect(
      (
        pipeline as unknown as {
          ctxStore: { findLatest: ReturnType<typeof vi.fn> };
        }
      ).ctxStore.findLatest,
    ).not.toHaveBeenCalled();
  });

  it("skips Cortex when no binding exists (fl-unbound, no source)", async () => {
    // No binding at all → source is undefined → neither reply nor proactive.
    const pipeline = makePipeline(null, null);

    await onMessageSending(pipeline, { to: "telegram:9", content: SYSTEM_PUSH }, {
      channelId: "telegram",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(false);
  });
});

describe("T496: Cortex gate widening for proactive owner-facing sources", () => {
  const PROACTIVE_DRAFT =
    "Hatırlatma: yarınki toplantı için hazırladığım içerik planını onaylamanız gerekiyor.";

  it("runs Cortex for heartbeat source (no matched inbound)", async () => {
    const pipeline = makePipeline({ flowId: "fl-hb", source: "heartbeat" }, null);

    await onMessageSending(pipeline, { to: "owner", content: PROACTIVE_DRAFT }, {
      channelId: "telegram",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
    const cortex = calls().find((c) => c.path === "/pipeline/cortex");
    expect(cortex?.body.recipient_is_owner).toBe(true);
    expect(cortex?.body.original_message).toBe("");
  });

  it("runs Cortex for scheduled_todo source (the T435 defect path)", async () => {
    const pipeline = makePipeline({ flowId: "fl-sched", source: "scheduled_todo" }, null);

    await onMessageSending(pipeline, { to: "owner", content: PROACTIVE_DRAFT }, {
      channelId: "telegram",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
  });

  it("runs Cortex for inner_voice source", async () => {
    const pipeline = makePipeline({ flowId: "fl-iv", source: "inner_voice" }, null);

    await onMessageSending(pipeline, { to: "owner", content: PROACTIVE_DRAFT }, {
      channelId: "telegram",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
  });

  it("does NOT run Mouth for proactive source (Sinan 2026-07-11 guard)", async () => {
    const pipeline = makePipeline({ flowId: "fl-hb", source: "heartbeat" }, null);
    // Content with markdown that would trigger needsMouth.
    const MARKDOWN_DRAFT =
      "Hatırlatma: **yarınki toplantı** için içerik planını `onaylayın` — liste hazır.";

    await onMessageSending(pipeline, { to: "owner", content: MARKDOWN_DRAFT }, {
      channelId: "telegram",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
    expect(calls().some((c) => c.path === "/pipeline/mouth")).toBe(false);
  });

  it("prefers reply AND-gate over proactive when both could match", async () => {
    // owner_message with matching flow → reply path, NOT proactive.
    const pipeline = makePipeline(
      { flowId: "fl-turn", source: "owner_message" },
      { originalMessage: "nasılsın?", earPlan: null, flowId: "fl-turn" },
    );

    await onMessageSending(pipeline, { to: "owner", content: PROACTIVE_DRAFT }, {
      channelId: "telegram",
      runId: "run-x",
    } as never);

    expect(calls().some((c) => c.path === "/pipeline/cortex")).toBe(true);
    const step = calls().find(
      (c) => c.path === "/flows/log-step" && c.body.step_name === "ocw_message_sending",
    );
    expect(step?.body?.metadata?.is_reply_to_matched_inbound).toBe(true);
    expect(step?.body?.metadata?.is_owner_facing_proactive).toBe(false);
  });
});

describe("onMessageSending trigger_text (T2014, D641)", () => {
  const CHECK_IN =
    "Haftalık planı kontrol et: bekleyen üç içerik var, sahibine durumu özetle ve onay iste.";

  async function send(source: string, matched: Parameters<typeof makePipeline>[1], runId: string) {
    const pipeline = makePipeline({ flowId: "fl-x", source }, matched);
    await onMessageSending(pipeline, { to: "owner", content: HONEST }, {
      channelId: "whatsapp",
      sessionKey: "agent:main:main",
      runId,
    } as never);
    return calls().find((c) => c.path === "/pipeline/cortex");
  }

  it("a proactive owner turn sends the text that started the run as trigger_text", async () => {
    runTriggers["run-hb"] = CHECK_IN;
    const cortex = await send("scheduled_todo", null, "run-hb");
    expect(cortex?.body.trigger_text).toBe(CHECK_IN);
  });

  it("an owner reply keeps its original_message and sends no trigger_text", async () => {
    runTriggers["run-own"] = "the run prompt must not be used on a reply";
    const cortex = await send("owner_message", undefined, "run-own");
    expect(cortex?.body.original_message).toBe("3. görseli beğenmedim");
    expect(cortex?.body.trigger_text).toBeUndefined();
  });
});

describe("onMessageSending persona integrity (T2018, D644)", () => {
  // The drafts carry no persona wording on purpose: the gate acts on Cortex's typed issue,
  // so a test driven by marker strings would prove the regex, not the gate.
  const DRAFT = "Takvimine baktım, perşembe öğleden sonra iki saat boşluğun var, oraya koyalım mı?";
  const IN_PERSONA =
    "Takvimine baktım, perşembe öğleden sonra iki saat boşluğun var — oraya koyayım.";
  const ROLE_BREAK = { issues: [{ type: "role_break" }] };

  function cortexAnswers(...answers: Array<Record<string, unknown> | null>) {
    let n = 0;
    pryvaFetch.mockImplementation(async (_cfg: unknown, _m: string, path: string) => {
      if (path !== "/pipeline/cortex") {
        return null;
      }
      const answer = answers[Math.min(n, answers.length - 1)];
      n += 1;
      return answer;
    });
  }

  const cortexCalls = () => calls().filter((c) => c.path === "/pipeline/cortex");
  const roleBreakStep = () =>
    calls().find((c) => c.path === "/flows/log-step" && c.body.step_name === "ocw_role_break");

  async function reply(language: string | undefined) {
    const pipeline = makePipeline(
      { flowId: "fl-rb", source: "owner_message" },
      {
        originalMessage: "perşembe için bir şey var mı?",
        earPlan: { response_language: language, is_owner: true },
        flowId: "fl-rb",
      },
    );
    return onMessageSending(pipeline, { to: "owner", content: DRAFT }, {
      channelId: "whatsapp",
      sessionKey: "agent:main:main",
      runId: "run-rb",
    } as never);
  }

  async function proactive() {
    const pipeline = makePipeline({ flowId: "fl-rb", source: "heartbeat" }, null);
    return onMessageSending(pipeline, { to: "owner", content: DRAFT }, {
      channelId: "whatsapp",
      sessionKey: "agent:main:main",
      runId: "run-rb-p",
    } as never);
  }

  it("a reply sends Cortex's in-persona content once a second Cortex pass finds no break", async () => {
    cortexAnswers({ ...ROLE_BREAK, action: "revise", content: IN_PERSONA }, { issues: [] });
    const out = await reply("tr");
    expect(out).toEqual({ content: IN_PERSONA });
    expect(cortexCalls()).toHaveLength(2);
    expect(cortexCalls()[1]?.body.draft).toBe(IN_PERSONA);
    expect(calls().some((c) => c.path === "/pipeline/mouth")).toBe(false);
    expect(roleBreakStep()?.body.metadata).toMatchObject({
      reason: "role_break",
      method: "cortex",
    });
    expect(roleBreakStep()?.body.step_type).toBe("review");
  });

  it("a reply still flagged on the second pass gets the safe line in the typed language (tr)", async () => {
    cortexAnswers({ ...ROLE_BREAK, content: IN_PERSONA }, ROLE_BREAK);
    const out = await reply("tr");
    expect(out).toEqual({
      content: "Şu anda küçük bir teknik aksaklık yaşıyorum, en kısa sürede size dönüş yapacağım.",
    });
    expect(roleBreakStep()?.body.metadata).toMatchObject({
      method: "safe_line",
    });
  });

  it("the safe line follows response_language, not the draft's text (en over a Turkish draft)", async () => {
    cortexAnswers(ROLE_BREAK);
    const out = await reply("en");
    expect(out).toEqual({
      content: "I'm having a temporary issue right now — I'll get back to you shortly.",
    });
    expect(cortexCalls()).toHaveLength(1);
  });

  it("an unanswered second pass is not a clean pass: the reply gets the safe line", async () => {
    cortexAnswers({ ...ROLE_BREAK, content: IN_PERSONA }, null);
    const out = await reply("tr");
    expect((out as { content: string }).content).not.toBe(IN_PERSONA);
    expect(roleBreakStep()?.body.metadata).toMatchObject({
      method: "safe_line",
    });
  });

  it("a proactive owner send with no clean candidate is held, not delivered", async () => {
    cortexAnswers(ROLE_BREAK);
    const out = await proactive();
    expect(out).toEqual({ cancel: true, cancelReason: "role_break" });
    expect(roleBreakStep()?.body.metadata).toMatchObject({ method: "hold" });
  });

  it("a proactive owner send with a clean candidate delivers the candidate", async () => {
    cortexAnswers({ ...ROLE_BREAK, content: IN_PERSONA }, { issues: [] });
    const out = await proactive();
    expect(out).toEqual({ content: IN_PERSONA });
  });

  it("persona wording in a draft is not acted on unless Cortex typed it as role_break", async () => {
    cortexAnswers({ issues: [] });
    const pipeline = makePipeline({ flowId: "fl-rb", source: "owner_message" });
    const aiText =
      "Ben bir yapay zeka asistanıyım, perşembe için boş bir saat bulabilirim ama emin değilim.";
    const out = await onMessageSending(pipeline, { to: "owner", content: aiText }, {
      channelId: "whatsapp",
      runId: "run-rb-n",
    } as never);
    expect(out).toBeUndefined();
    expect(roleBreakStep()).toBeUndefined();
  });
});
