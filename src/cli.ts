import { loadConfig } from "./config.js";
import { runTriage, runTriageToCheckpoint, resumeTriage } from "./workflow.js";
import { parseSoakDurationHours, runSoak } from "./soak.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const [command, runId] = process.argv.slice(2);
  if (command === "soak") {
    const extraArgs = process.argv.slice(4);
    if (extraArgs.length) throw new Error("Usage: npm run dev -- soak [duration-hours]");
    const durationHours = parseSoakDurationHours(runId);
    const controller = new AbortController();
    const requestStop = (signal: NodeJS.Signals): void => {
      if (!controller.signal.aborted) {
        console.log(`Received ${signal}; current iteration may finish, then no new iteration will start.`);
        controller.abort();
      }
    };
    const onInterrupt = (): void => requestStop("SIGINT");
    const onTerminate = (): void => requestStop("SIGTERM");
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    try {
      const summary = await runSoak(config, {
        durationHours,
        signal: controller.signal,
        onStart: ({ soakId, soakLogPath, summaryPath }) => {
          console.log(`Soak started: ${soakId} (${config.mockMode ? "mock" : "live"})`);
          console.log(`Supervisor log: ${soakLogPath}`);
          console.log(`Final summary: ${summaryPath}`);
        },
      });
      console.log(`Soak finished (${summary.mode}): ${summary.successfulIterations} successful, ${summary.failedIterations} failed.`);
      console.log(`Summary: ${summary.summaryPath}`);
    } finally {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
    }
    return;
  }
  if (command === "demo-crash") {
    if (!config.mockMode) throw new Error("Recovery demo is MOCK_MODE-only. Set MOCK_MODE=true (or omit it) first.");
    const demoConfig = { ...config, workflowFile: "runs/recovery-demo-workflow.json" };
    const paused = await runTriageToCheckpoint(demoConfig, "triage");
    console.log("MOCK MODE recovery demo: deterministically paused after triage; no GitHub or model API was used.");
    console.log(`Saved run ID: ${paused.id}`);
    console.log(`Continue with: npm run dev -- demo-resume ${paused.id}`);
    return;
  }
  if (command === "demo-resume") {
    if (!config.mockMode) throw new Error("Recovery demo is MOCK_MODE-only. Set MOCK_MODE=true (or omit it) first.");
    if (!runId) throw new Error("Usage: npm run dev -- demo-resume <saved-run-id>");
    const resumed = await resumeTriage({ ...config, workflowFile: "runs/recovery-demo-workflow.json" }, runId);
    console.log(`MOCK MODE recovery demo resumed ${runId}: ${resumed.status}`);
    console.log(`Completed steps: ${resumed.steps.filter((step) => step.status === "succeeded").map((step) => step.nodeId).join(", ")}`);
    return;
  }
  if (command === "resume") {
    if (!runId) throw new Error("Usage: npm run dev -- resume <omega-workflow-run-id>");
    const output = await resumeTriage(config, runId);
    if (config.mockMode) console.log("MOCK MODE: deterministic sample workflow; no AI model or GitHub API was used.");
    console.log(`Resumed Omega workflow ${output.id}: ${output.status}`);
    return;
  }
  if (command && command !== "run") throw new Error("Usage: npm run dev -- [run | resume <omega-workflow-run-id> | demo-crash | demo-resume <saved-run-id> | soak [duration-hours]]");
  const result = await runTriage(config);
  if (result.mode === "mock") console.log("MOCK MODE: deterministic sample results; no AI model or GitHub API was used.");
  console.log(`Finished ${result.issues.length} issues; report: ${result.reportPath}`);
  console.log(`Omega workflow run: ${result.run.id}`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(message);
  process.exitCode = 1;
});
