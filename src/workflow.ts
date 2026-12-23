import {
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  createWorkflowCheckpointer,
  defineWorkflow,
  FileWorkflowRunStore,
  tool,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStepResult,
  type WorkflowRunRecord,
} from "@future-agi/omega-core";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Issue, Recommendation } from "./domain.js";
import {
  buildMarkdownReport,
  parseIssuesFromAgent,
  parseTriageFromAgent,
  parseVerificationFromAgent,
  pendingReviewEntries,
  reportFilename,
} from "./domain.js";
import { createGitHubClient, type GitHubRepository } from "./github.js";
import { createRunLogger } from "./run-logger.js";
import { writeFile } from "node:fs/promises";
import { createMockProvider, MOCK_ISSUES } from "./mock.js";

const CHECKPOINT_LOCK_RETRY_LIMIT = 5;

function isCheckpointLockRenameError(error: unknown, workflowFile: string): boolean {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "EPERM") return false;
  const lockPath = `${resolve(workflowFile)}.lock`;
  return error.message.includes("rename")
    && error.message.includes(`${lockPath}.`)
    && error.message.includes(".stage")
    && error.message.includes(`' -> '${lockPath}'`);
}

export async function retryCheckpointLockRename<T>(operation: () => Promise<T>, workflowFile: string): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isCheckpointLockRenameError(error, workflowFile) || attempt >= CHECKPOINT_LOCK_RETRY_LIMIT) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 20));
    }
  }
}

class WindowsSafeWorkflowRunStore extends FileWorkflowRunStore {
  override save(...args: Parameters<FileWorkflowRunStore["save"]>): ReturnType<FileWorkflowRunStore["save"]> {
    return retryCheckpointLockRename(() => super.save(...args), this.workflowFilePath);
  }

  override appendCheckpoint(...args: Parameters<FileWorkflowRunStore["appendCheckpoint"]>): ReturnType<FileWorkflowRunStore["appendCheckpoint"]> {
    return retryCheckpointLockRename(() => super.appendCheckpoint(...args), this.workflowFilePath);
  }

  private readonly workflowFilePath: string;

  constructor(filePath: string) {
    super(filePath);
    this.workflowFilePath = filePath;
  }
}

const SCANNER_INSTRUCTIONS = `You are the Issue Scanner Agent. Call fetch_open_issues exactly once, then return ONLY JSON in this shape: {"issues":[{"number":1,"title":"...","body":"...","labels":["..."],"url":"https://..."}]}. Do not omit issues or invent data.`;
const TRIAGE_INSTRUCTIONS = `You are the Triage Agent. Read the issue list in the preceding workflow step. For every issue return ONLY JSON: {"recommendations":[{"issueNumber":1,"category":"Bug|Feature|Documentation|Question","priority":"Critical|High|Medium|Low","explanation":"Specific evidence-based reason","confidence":0.0}]}. Confidence must be 0 to 1. Use a low confidence when ambiguous. Never claim facts absent from issue text.`;
const VERIFY_INSTRUCTIONS = `You are the independent Verification Agent. Check each preceding recommendation against the original issue details. Return ONLY JSON: {"reviews":[{"issueNumber":1,"approved":true,"note":"Why it is supported or what is unclear"}]}. Reject unsupported or ambiguous results. Do not modify GitHub.`;
const REPORT_INSTRUCTIONS = `You are the Report Agent. Read the verified issue triage results from the preceding step and produce a concise Markdown summary with category, priority, explanation, and items requiring human review. This is a report only; never suggest or perform GitHub changes.`;

export interface DevNightConfig extends GitHubRepository {
  model: string;
  workflowFile: string;
  runsDir: string;
  reportsDir: string;
  maxAttempts: number;
  mockMode: boolean;
}

export interface DevNightResult {
  run: AgentWorkflowRunOutput;
  issues: Issue[];
  recommendations: Recommendation[];
  reportPath: string;
  mode: "mock" | "live";
}

function findStepOutput(run: AgentWorkflowRunOutput, nodeId: string): unknown {
  const step = [...run.steps].reverse().find((item) => item.nodeId === nodeId && item.status === "succeeded");
  if (!step?.output) throw new Error(`Workflow did not produce output for step ${nodeId}`);
  return step.output;
}

function createWorkflow(config: DevNightConfig) {
  const fetchOpenIssues = config.mockMode ? undefined : tool({
    name: "fetch_open_issues",
    description: "Read every currently open issue in the configured GitHub repository. Does not modify GitHub.",
    inputSchema: {},
    execute: async () => {
      const github = createGitHubClient(config);
      return { issues: (await github.fetchOpenIssues()).map((issue) => ({ number: issue.number, title: issue.title, body: issue.body, labels: issue.labels, url: issue.url })) };
    },
  });
  const scanner = agent({
    id: "issue-scanner",
    name: "Issue Scanner Agent",
    instructions: config.mockMode ? "Return the deterministic mock issue set supplied by the local mock provider. Do not call GitHub." : SCANNER_INSTRUCTIONS,
    model: config.model,
    ...(fetchOpenIssues ? { tools: [fetchOpenIssues] } : {}),
  });
  const triage = agent({ id: "triage", name: "Triage Agent", instructions: TRIAGE_INSTRUCTIONS, model: config.model });
  const verifier = agent({ id: "verifier", name: "Verification Agent", instructions: VERIFY_INSTRUCTIONS, model: config.model });
  const reporter = agent({ id: "reporter", name: "Report Agent", instructions: REPORT_INSTRUCTIONS, model: config.model });
  const workflow = defineWorkflow({
    id: "devnight-issue-triage",
    name: "DevNight GitHub Issue Triage",
    description: "Read open issues, recommend classifications and priorities, then independently verify them.",
    version: "1.0.0",
    steps: [agentStep("scanner", scanner), agentStep("triage", triage), agentStep("verification", verifier), agentStep("report", reporter)],
    stepDefaults: { retry: { maxAttempts: config.maxAttempts, backoffMs: 500, backoffFactor: 2 } },
  });
  const app = createOmega({
    providers: [config.mockMode ? createMockProvider() : createProviderFromModel(config.model)],
    agents: [scanner, triage, verifier, reporter],
  });
  const store = new WindowsSafeWorkflowRunStore(config.workflowFile);
  const checkpointer = createWorkflowCheckpointer({ store, durability: "sync", maxCheckpoints: Infinity });
  return { workflow, app, store, checkpointer };
}

export async function runTriage(
  config: DevNightConfig,
  at = new Date(),
  outputOptions: { executionId?: string; reportPath?: string } = {},
): Promise<DevNightResult> {
  await mkdir(config.runsDir, { recursive: true });
  await mkdir(config.reportsDir, { recursive: true });
  const logger = await createRunLogger(config.runsDir, outputOptions.executionId);
  const { workflow, app, store, checkpointer } = createWorkflow(config);
  await logger.log("started", { repository: `${config.owner}/${config.repo}`, workflowId: "devnight-issue-triage", mode: config.mockMode ? "mock" : "live" });
  try {
    const run = await app.runWorkflow(workflow, { repository: `${config.owner}/${config.repo}`, mockMode: config.mockMode }, {
      checkpointer,
      onEvent: async (event) => logger.log("omega-event", event),
    });
    await logger.log("workflow-finished", { workflowRunId: run.id, status: run.status });
    if (run.status !== "succeeded") throw new Error(`Omega workflow ended with status ${run.status}`);

    const issues = config.mockMode ? MOCK_ISSUES : parseIssuesFromAgent(findStepOutput(run, "scanner"));
    const recommendations = parseTriageFromAgent(findStepOutput(run, "triage"), issues);
    const verified = parseVerificationFromAgent(findStepOutput(run, "verification"), recommendations);
    const pending = pendingReviewEntries(issues, verified);
    const reportPath = outputOptions.reportPath ?? `${config.reportsDir}/${reportFilename(at)}`;
    const report = buildMarkdownReport(`${config.owner}/${config.repo}`, at, issues.map((issue) => ({
      issue,
      recommendation: verified.find((item) => item.issueNumber === issue.number)!,
    })), pending, config.mockMode ? "mock" : "live");
    await writeFile(reportPath, report, { encoding: "utf8", flag: "wx" });
    await logger.log("report-written", { reportPath, processed: issues.length, pendingReview: pending.length });
    await logger.log("completed", { workflowRunId: run.id, reportPath });
    const record = await store.get(run.id);
    if (!record) await logger.log("warning", { message: "Omega run was not present in workflow store after completion" });
    return { run, issues, recommendations: verified, reportPath, mode: config.mockMode ? "mock" : "live" };
  } catch (error) {
    await logger.fail(error);
    throw error;
  }
}

export async function runTriageToCheckpoint(config: DevNightConfig, afterStep: string): Promise<AgentWorkflowRunOutput> {
  await mkdir(config.runsDir, { recursive: true });
  const logger = await createRunLogger(config.runsDir);
  const { workflow, app, checkpointer } = createWorkflow(config);
  await logger.log("recovery-demo-started", { afterStep, mode: config.mockMode ? "mock" : "live" });
  try {
    const run = await app.runWorkflow(workflow, { repository: `${config.owner}/${config.repo}`, mockMode: config.mockMode }, {
      checkpointer,
      breakpoints: { after: [afterStep] },
      onEvent: async (event) => logger.log("omega-event", event),
    });
    await logger.log("recovery-demo-paused", { runId: run.id, status: run.status, afterStep });
    if (run.status !== "waiting") throw new Error(`Expected workflow to pause after ${afterStep}, got ${run.status}`);
    return run;
  } catch (error) {
    await logger.fail(error);
    throw error;
  }
}

export async function resumeTriage(config: DevNightConfig, runId: string): Promise<AgentWorkflowRunOutput> {
  await mkdir(config.runsDir, { recursive: true });
  const logger = await createRunLogger(config.runsDir, `resume-${runId}-${Date.now()}`);
  const { workflow, app, store, checkpointer } = createWorkflow(config);
  const record: WorkflowRunRecord | undefined = await store.get(runId);
  if (!record) throw new Error(`No persisted Omega workflow run found with id ${runId}`);
  if (record.status === "succeeded") throw new Error(`Omega workflow run ${runId} already succeeded`);
  const checkpoint = record.run.checkpoints.at(-1);
  if (!checkpoint) throw new Error(`Omega workflow run ${runId} has no persisted checkpoint to resume`);
  await logger.log("resume-started", { previousRunId: runId, checkpointId: checkpoint.id });
  const resumedSteps = [...record.run.steps];
  const resumedCheckpoints = [...record.run.checkpoints];
  try {
    const run = await app.resumeWorkflow(workflow, record.input.input, {
      checkpoint,
      previousSteps: resumedSteps,
      previousCheckpoints: resumedCheckpoints,
      runId: record.id,
      onEvent: async (event) => {
        await logger.log("omega-event", event);
        if (event.kind === "workflow.step.finished" && event.step) {
          const index = resumedSteps.findIndex((step) => step.nodeId === event.step!.nodeId && step.superstep === event.step!.superstep);
          if (index >= 0) resumedSteps[index] = event.step as AgentWorkflowStepResult;
          else resumedSteps.push(event.step as AgentWorkflowStepResult);
        }
        if (event.kind === "workflow.checkpointed" && event.checkpoint) {
          const nextCheckpoint = event.checkpoint;
          resumedCheckpoints.push(nextCheckpoint);
          const status = nextCheckpoint.phase === "finished" ? "succeeded" : nextCheckpoint.phase === "failed" ? "failed" : "waiting";
          const snapshot: AgentWorkflowRunOutput = {
            id: event.workflowRunId,
            workflowId: record.workflow.id,
            traceId: event.traceId,
            status,
            startedAt: record.run.startedAt,
            endedAt: event.timestamp,
            supersteps: Math.max(0, nextCheckpoint.superstep + 1),
            output: event.output ?? record.run.output,
            steps: [...resumedSteps],
            checkpoints: [...resumedCheckpoints],
          };
          await store.save({ workflow: record.workflow, input: record.input, run: snapshot, metadata: { resumedFromRunId: record.id } });
        }
      },
    });
    await store.save({ workflow: record.workflow, input: record.input, run, metadata: { resumedFromRunId: record.id } });
    await logger.log("resume-finished", { workflowRunId: run.id, status: run.status });
    return run;
  } catch (error) {
    await logger.fail(error);
    throw error;
  }
}

export function defaultWorkflowFile(): string {
  return "runs/workflow-checkpoints.json";
}

export function reportDirectoryPath(path: string): string {
  return dirname(path);
}
