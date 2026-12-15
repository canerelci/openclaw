import { describe, expect, it, vi } from "vitest";

vi.mock("./backend.js", () => ({ pryvaFetch: vi.fn(async () => null) }));

const { onBeforeAgentStart } = await import("./pipeline-inbound.js");
const { FlowRegistry } = await import("./flow-registry.js");

function makePipeline() {
  return {
    cfg: { pipeline: {} },
    registry: new FlowRegistry(),
    ctxStore: {},
    log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as never;
}

describe("onBeforeAgentStart keeps the prompt that started the run (T2014)", () => {
  it("records a heartbeat run's prompt, first phase wins", async () => {
    const pipeline = makePipeline();
    const ctx = { runId: "run-1", sessionKey: "agent:main:main", trigger: "heartbeat" } as never;
    await onBeforeAgentStart(pipeline, { prompt: "Check the pending posts." }, ctx);
    await onBeforeAgentStart(pipeline, { prompt: "rebuilt prompt" }, ctx);
    const reg = (pipeline as unknown as { registry: InstanceType<typeof FlowRegistry> }).registry;
    expect(reg.getRunTrigger("run-1")).toBe("Check the pending posts.");
    expect(reg.getRunTrigger("run-2")).toBeUndefined();
  });
});
