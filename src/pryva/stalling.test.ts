import { describe, expect, it } from "vitest";
import { getToolCallsCount, honestStallLine, noteToolCall, runUsedWorkTools } from "./stalling.js";

describe("per-run tool tally", () => {
  it("counts a work tool call, errored or not", () => {
    noteToolCall("run-work", "image_gen");
    noteToolCall("run-errored", "image_gen", { error: "boom" });
    expect(runUsedWorkTools("run-work")).toBe(true);
    expect(runUsedWorkTools("run-errored")).toBe(true);
    expect(getToolCallsCount("run-work")).toBe(1);
  });

  it("does not count the messaging tool — sending the promise is not doing it", () => {
    noteToolCall("run-msg-only", "message");
    expect(runUsedWorkTools("run-msg-only")).toBe(false);
    expect(getToolCallsCount("run-msg-only")).toBe(0);
  });

  it("an unknown or missing run used no tool", () => {
    expect(runUsedWorkTools("run-never-seen")).toBe(false);
    expect(runUsedWorkTools(undefined)).toBe(false);
  });
});

describe("honestStallLine", () => {
  it("follows response_language and defaults to English", () => {
    expect(honestStallLine("tr")).toContain("emin değilim");
    expect(honestStallLine("Turkish")).toContain("emin değilim");
    expect(honestStallLine("en")).toContain("not sure of the status");
    expect(honestStallLine(undefined)).toContain("not sure of the status");
  });
});
