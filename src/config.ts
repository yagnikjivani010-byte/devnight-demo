import "dotenv/config";
import type { DevNightConfig } from "./workflow.js";

function positiveInteger(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || (name === "TRIAGE_MAX_RETRIES" && parsed > 10)) {
    throw new Error(`${name} must be ${name === "TRIAGE_MAX_RETRIES" ? "an integer from 1 to 10" : "a positive integer"}`);
  }
  return parsed;
}

export function loadConfig(): DevNightConfig {
  const mockMode = process.env.MOCK_MODE?.trim().toLowerCase() !== "false";
  const required = (name: string): string => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing required environment variable ${name}. Copy .env.example to .env and set it.`);
    return value;
  };
  return {
    owner: mockMode ? process.env.GITHUB_OWNER?.trim() || "demo" : required("GITHUB_OWNER"),
    repo: mockMode ? process.env.GITHUB_REPO?.trim() || "sample-issues" : required("GITHUB_REPO"),
    token: mockMode ? process.env.GITHUB_TOKEN?.trim() || "" : required("GITHUB_TOKEN"),
    model: mockMode ? "devnight-mock" : process.env.OMEGA_MODEL?.trim() || "openai:gpt-4o-mini",
    mockMode,
    workflowFile: process.env.OMEGA_WORKFLOW_FILE?.trim() || "runs/workflow-checkpoints.json",
    runsDir: "runs",
    reportsDir: "reports",
    maxAttempts: positiveInteger("TRIAGE_MAX_RETRIES", 2),
    perPage: positiveInteger("ISSUE_PER_PAGE", 100),
  };
}
