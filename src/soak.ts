import { randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runTriage, type DevNightConfig } from "./workflow.js";

export const DEFAULT_SOAK_DURATION_HOURS = 6;
export const SOAK_INTERVAL_MS = 1_000;

export function parseSoakDurationHours(value?: string): number {
  if (value === undefined) return DEFAULT_SOAK_DURATION_HOURS;
  const duration = Number(value);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error("Soak duration must be a finite number of hours greater than zero.");
  }
  if (!Number.isFinite(duration * 3_600_000)) {
    throw new Error("Soak duration is too large to represent in milliseconds.");
  }
  return duration;
}

export interface SoakIterationPaths {
  runId: string;
  workflowFile: string;
  logPath: string;
  reportPath: string;
}

export interface SoakIterationRecord extends SoakIterationPaths {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: "succeeded" | "failed";
  error?: string;
}

export interface SoakSummary {
  soakId: string;
  mode: "mock" | "live";
  configuredDurationHours: number;
  configuredDurationMs: number;
  actualElapsedMs: number;
  startedAt: string;
  endedAt: string;
  totalIterations: number;
  successfulIterations: number;
  failedIterations: number;
  interrupted: boolean;
  stopReason: "duration_elapsed" | "signal" | "fatal_error";
  fatalError?: string;
  soakLogPath: string;
  summaryPath: string;
  iterations: SoakIterationRecord[];
}

export interface SoakIterationContext extends SoakIterationPaths {
  startedAt: Date;
}

export interface SoakDependencies {
  monotonicNow: () => number;
  wallNow: () => Date;
  createId: () => string;
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  runIteration: (config: DevNightConfig, context: SoakIterationContext) => Promise<void>;
}

export interface RunSoakOptions {
  durationHours?: number;
  outputDirectory?: string;
  signal?: AbortSignal;
  intervalMs?: number;
  onStart?: (paths: { soakId: string; soakLogPath: string; summaryPath: string }) => void;
}

const defaultDependencies: SoakDependencies = {
  monotonicNow: () => performance.now(),
  wallNow: () => new Date(),
  createId: randomUUID,
  sleep: (milliseconds, signal) => new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener("abort", finish, { once: true });
  }),
  runIteration: async (config, context) => {
    await runTriage({
      ...config,
      workflowFile: context.workflowFile,
      runsDir: dirname(context.logPath),
      reportsDir: dirname(context.reportPath),
    }, context.startedAt, { executionId: context.runId, reportPath: context.reportPath });
  },
};

function safeId(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 100);
  if (!safe) throw new Error("Soak ID generator returned an empty path component");
  return safe;
}

export function summarizeSoak(input: Omit<SoakSummary, "totalIterations" | "successfulIterations" | "failedIterations">): SoakSummary {
  const successfulIterations = input.iterations.filter((iteration) => iteration.status === "succeeded").length;
  const failedIterations = input.iterations.filter((iteration) => iteration.status === "failed").length;
  return {
    ...input,
    totalIterations: input.iterations.length,
    successfulIterations,
    failedIterations,
  };
}

export async function runSoak(
  config: DevNightConfig,
  options: RunSoakOptions = {},
  injected: Partial<SoakDependencies> = {},
): Promise<SoakSummary> {
  const durationHours = options.durationHours ?? DEFAULT_SOAK_DURATION_HOURS;
  if (!Number.isFinite(durationHours) || durationHours <= 0 || !Number.isFinite(durationHours * 3_600_000)) {
    throw new Error("Soak duration must be a finite number of hours greater than zero.");
  }
  const durationMs = durationHours * 3_600_000;
  const intervalMs = options.intervalMs ?? SOAK_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new Error("Soak interval must be a finite non-negative number of milliseconds.");

  const deps: SoakDependencies = { ...defaultDependencies, ...injected };
  const rootDirectory = options.outputDirectory ?? join(config.runsDir, "soak");
  await mkdir(rootDirectory, { recursive: true });
  const soakId = `soak-${safeId(deps.createId())}`;
  const soakDirectory = join(rootDirectory, soakId);
  await mkdir(soakDirectory);
  const iterationsDirectory = join(soakDirectory, "iterations");
  await mkdir(iterationsDirectory);
  const soakLogPath = join(soakDirectory, `${soakId}.jsonl`);
  const summaryPath = join(soakDirectory, "summary.json");
  const startedAt = deps.wallNow();
  const monotonicStart = deps.monotonicNow();
  const records: SoakIterationRecord[] = [];
  const seenRunIds = new Set<string>();
  let fatalError: string | undefined;

  await writeFile(soakLogPath, `${JSON.stringify({ at: startedAt.toISOString(), event: "soak-started", details: { soakId, mode: config.mockMode ? "mock" : "live", durationHours } })}\n`, { encoding: "utf8", flag: "wx" });
  const appendLog = async (event: string, details: unknown): Promise<void> => {
    await appendFile(soakLogPath, `${JSON.stringify({ at: deps.wallNow().toISOString(), event, details })}\n`, "utf8");
  };

  try {
    options.onStart?.({ soakId, soakLogPath, summaryPath });
    while (!options.signal?.aborted && deps.monotonicNow() - monotonicStart < durationMs) {
      const index = records.length + 1;
      const runId = `iteration-${String(index).padStart(4, "0")}-${safeId(deps.createId())}`;
      if (seenRunIds.has(runId)) throw new Error(`Duplicate soak iteration ID generated: ${runId}`);
      seenRunIds.add(runId);
      const iterationDirectory = join(iterationsDirectory, runId);
      await mkdir(iterationDirectory);
      const paths: SoakIterationPaths = {
        runId,
        workflowFile: join(iterationDirectory, "workflow-checkpoints.json"),
        logPath: join(iterationDirectory, `${runId}.jsonl`),
        reportPath: join(iterationDirectory, `report-${runId}.md`),
      };
      const iterationStartClock = deps.monotonicNow();
      const iterationStartWall = deps.wallNow();
      let error: string | undefined;
      let status: SoakIterationRecord["status"] = "succeeded";
      await appendLog("iteration-started", { ...paths, startedAt: iterationStartWall.toISOString() });
      try {
        await deps.runIteration(config, { ...paths, startedAt: iterationStartWall });
      } catch (caught) {
        status = "failed";
        error = caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught);
      }
      const endedAt = deps.wallNow();
      const record: SoakIterationRecord = {
        ...paths,
        startedAt: iterationStartWall.toISOString(),
        endedAt: endedAt.toISOString(),
        durationMs: Math.max(0, deps.monotonicNow() - iterationStartClock),
        status,
        ...(error ? { error } : {}),
      };
      records.push(record);
      await appendLog("iteration-finished", record);

      if (!options.signal?.aborted && deps.monotonicNow() - monotonicStart < durationMs && intervalMs > 0) {
        const remainingMs = durationMs - (deps.monotonicNow() - monotonicStart);
        await deps.sleep(Math.min(intervalMs, remainingMs), options.signal);
      }
    }
  } catch (caught) {
    fatalError = caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught);
  }

  const endedAt = deps.wallNow();
  const summary = summarizeSoak({
      soakId,
      mode: config.mockMode ? "mock" : "live",
      configuredDurationHours: durationHours,
      configuredDurationMs: durationMs,
      actualElapsedMs: Math.max(0, deps.monotonicNow() - monotonicStart),
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      interrupted: options.signal?.aborted ?? false,
      stopReason: fatalError ? "fatal_error" : options.signal?.aborted ? "signal" : "duration_elapsed",
      ...(fatalError ? { fatalError } : {}),
      soakLogPath,
      summaryPath,
      iterations: records,
    });
  try {
    await appendLog("soak-finished", summary);
  } catch (caught) {
    summary.fatalError = caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught);
    summary.stopReason = "fatal_error";
  }
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  return summary;
}
