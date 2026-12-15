import { beforeEach, describe, expect, it, vi } from "vitest";

const pryvaFetch = vi.fn();
vi.mock("./backend.js", () => ({
  pryvaFetch: (...args: unknown[]) => pryvaFetch(...args),
}));

const { onBeforeAgentFinalize } = await import("./pipeline-finalize.js");
const { noteToolCall } = await import("./stalling.js");

// No promise wording on purpose: the gate reads the Ear's typed needs_tools, not the draft.
const DRAFT = "Logo dosyasını atarsan oradan devam ederim.";

function makePipeline(earPlan: Record<string, unknown> | null, bound = true) {
  const entries: Array<[string, unknown]> = earPlan
    ? [
        ["k", { flowId: "fl-1", earPlan }],
        ["other", { flowId: "fl-2", earPlan: { needs_tools: true } }],
      ]
    : [];
  return {
    cfg: { pipeline: {} },
    ctxStore: { entries: () => entries[Symbol.iterator]() },
    registry: {
      resolve: vi.fn(() => (bound ? { flowId: "fl-1", source: "owner_message" } : null)),
    },
    log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as never;
}

const finalize = (pipeline: never, runId: string | undefined) =>
  onBeforeAgentFinalize(pipeline, { runId, lastAssistantMessage: DRAFT } as never, {} as never);

beforeEach(() => {
  pryvaFetch.mockReset();
  pryvaFetch.mockResolvedValue(null);
});

describe("finalize gate on the Ear's needs_tools (T2021, D644)", () => {
  it("revises once when the Ear expected tools and the run called none", async () => {
    const out = await finalize(makePipeline({ needs_tools: true }), "run-fin-1");
    expect(out).toMatchObject({
      action: "revise",
      retry: { idempotencyKey: "pryva-empty-promise", maxAttempts: 1 },
    });
  });

  it("does nothing when the run called a work tool", async () => {
    noteToolCall("run-fin-2", "image_gen");
    expect(await finalize(makePipeline({ needs_tools: true }), "run-fin-2")).toBeUndefined();
  });

  it("does nothing when the Ear did not ask for tools, whatever the draft says", async () => {
    expect(await finalize(makePipeline({ needs_tools: false }), "run-fin-3")).toBeUndefined();
    expect(await finalize(makePipeline(null), "run-fin-4")).toBeUndefined();
  });

  it("never accuses a run with no id or no bound flow", async () => {
    expect(await finalize(makePipeline({ needs_tools: true }), undefined)).toBeUndefined();
    expect(await finalize(makePipeline({ needs_tools: true }, false), "run-fin-5")).toBeUndefined();
  });
});
