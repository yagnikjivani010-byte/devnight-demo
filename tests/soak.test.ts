import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSoakDurationHours, runSoak, type SoakDependencies } from "../src/soak.js";
import type { DevNightConfig } from "../src/workflow.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "devnight-soak-test-"));
  tempDirs.push(directory);
  return directory;
}

function makeConfig(directory: string): DevNightConfig {
  return {
    owner: "demo",
    repo: "sample-issues",
    token: "",
    model: "devnight-mock",
    mockMode: true,
    workflowFile: join(directory, "unused-workflow.json"),
    runsDir: join(directory, "runs"),
    reportsDir: join(directory, "reports"),
    maxAttempts: 2,
  };
}

function fakeClock() {
  let elapsed = 0;
  const epoch = Date.parse("2026-03-01T00:00:00.000Z");
  let nextId = 0;
  const dependencies: Partial<SoakDependencies> = {
    monotonicNow: () => elapsed,
    wallNow: () => new Date(epoch + elapsed),
    createId: () => `id-${++nextId}`,
    sleep: async (milliseconds) => { elapsed += milliseconds; },
  };
  return {
    dependencies,
    advance: (milliseconds: number) => { elapsed += milliseconds; },
  };
}

describe("soak duration", () => {
  it("defaults to six hours and accepts positive finite hours", () => {
    expect(parseSoakDurationHours()).toBe(6);
    expect(parseSoakDurationHours("0.05")).toBe(0.05);
  });

  it.each(["", "0", "-1", "NaN", "Infinity", "-Infinity", "abc"]) (
    "rejects invalid duration %s",
    (input) => expect(() => parseSoakDurationHours(input)).toThrow("finite number of hours greater than zero"),
  );

  it("rejects finite durations that overflow milliseconds", () => {
    expect(() => parseSoakDurationHours("1e308")).toThrow("too large to represent in milliseconds");
  });
});

describe("soak execution", () => {
  it("runs successful iterations with distinct checkpoint, log, and report paths and writes a summary", async () => {
    const directory = await makeDirectory();
    const clock = fakeClock();
    const observed: Array<{ runId: string; workflowFile: string; logPath: string; reportPath: string }> = [];
    const summary = await runSoak(makeConfig(directory), {
      durationHours: 0.001,
      outputDirectory: join(directory, "soaks"),
      intervalMs: 1_000,
    }, {
      ...clock.dependencies,
      runIteration: async (_config, context) => {
        observed.push(context);
        await writeFile(context.workflowFile, "checkpoint", { flag: "wx" });
        await writeFile(context.logPath, "iteration\n", { flag: "wx" });
        await writeFile(context.reportPath, "report\n", { flag: "wx" });
        clock.advance(1_000);
      },
    });

    expect(summary.mode).toBe("mock");
    expect(summary.configuredDurationHours).toBe(0.001);
    expect(summary.totalIterations).toBe(2);
    expect(summary.successfulIterations).toBe(2);
    expect(summary.failedIterations).toBe(0);
    expect(new Set(observed.map((entry) => entry.runId)).size).toBe(2);
    for (const key of ["workflowFile", "logPath", "reportPath"] as const) {
      expect(new Set(observed.map((entry) => entry[key])).size).toBe(2);
    }
    expect(await readFile(summary.summaryPath, "utf8")).toContain('"successfulIterations": 2');
    expect(summary.iterations.every((iteration) => iteration.durationMs === 1_000)).toBe(true);
  });

  it("counts a failed iteration and continues with a later independent iteration", async () => {
    const directory = await makeDirectory();
    const clock = fakeClock();
    let calls = 0;
    const summary = await runSoak(makeConfig(directory), {
      durationHours: 0.001,
      outputDirectory: join(directory, "soaks"),
      intervalMs: 1_000,
    }, {
      ...clock.dependencies,
      runIteration: async () => {
        calls += 1;
        clock.advance(1_000);
        if (calls === 1) throw new Error("injected failure for test");
      },
    });

    expect(calls).toBe(2);
    expect(summary.failedIterations).toBe(1);
    expect(summary.successfulIterations).toBe(1);
    expect(summary.iterations[0]?.error).toContain("injected failure for test");
    expect(summary.iterations[1]?.status).toBe("succeeded");
  });

  it("finishes the active iteration and writes the summary after graceful shutdown", async () => {
    const directory = await makeDirectory();
    const clock = fakeClock();
    const controller = new AbortController();
    let calls = 0;
    const summary = await runSoak(makeConfig(directory), {
      durationHours: 6,
      outputDirectory: join(directory, "soaks"),
      signal: controller.signal,
    }, {
      ...clock.dependencies,
      runIteration: async () => {
        calls += 1;
        clock.advance(250);
        controller.abort();
      },
    });

    expect(calls).toBe(1);
    expect(summary.interrupted).toBe(true);
    expect(summary.stopReason).toBe("signal");
    expect(summary.totalIterations).toBe(1);
    expect(JSON.parse(await readFile(summary.summaryPath, "utf8")).interrupted).toBe(true);
  });

  it("does not replace an existing summary or reuse an existing soak directory", async () => {
    const directory = await makeDirectory();
    const clock = fakeClock();
    const ids = ["collision", "collision"];
    const dependencies = { ...clock.dependencies, createId: () => ids.shift() ?? "collision" };
    await runSoak(makeConfig(directory), {
      durationHours: 0.0001,
      outputDirectory: join(directory, "soaks"),
    }, { ...dependencies, runIteration: async () => { clock.advance(500); } });

    await expect(runSoak(makeConfig(directory), {
      durationHours: 0.0001,
      outputDirectory: join(directory, "soaks"),
    }, dependencies)).rejects.toThrow();
  });

  it("generates an elapsed-time summary with timestamps, mode, status totals, and output paths", async () => {
    const directory = await makeDirectory();
    const clock = fakeClock();
    const summary = await runSoak(makeConfig(directory), {
      durationHours: 0.00001,
      outputDirectory: join(directory, "soaks"),
      intervalMs: 0,
    }, {
      ...clock.dependencies,
      runIteration: async () => { clock.advance(50); },
    });

    expect(summary.mode).toBe("mock");
    expect(summary.startedAt).toBe("2026-03-01T00:00:00.000Z");
    expect(summary.endedAt).toBe("2026-03-01T00:00:00.050Z");
    expect(summary.actualElapsedMs).toBe(50);
    expect(summary.totalIterations).toBe(1);
    expect(summary.successfulIterations).toBe(1);
    expect(summary.stopReason).toBe("duration_elapsed");
    expect(summary.iterations[0]?.workflowFile).toContain(summary.iterations[0]?.runId ?? "never");
    expect(await readFile(summary.soakLogPath, "utf8")).toContain("soak-finished");
  });
});
