import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface RunLogger {
  runId: string;
  logPath: string;
  log(event: string, details?: unknown): Promise<void>;
  fail(error: unknown): Promise<void>;
}

export async function createRunLogger(baseDir = "runs", runId = `${Date.now()}`): Promise<RunLogger> {
  await mkdir(baseDir, { recursive: true });
  const safeId = runId.replace(/[^a-zA-Z0-9_.-]/g, "-");
  const logPath = join(baseDir, `${safeId}.jsonl`);
  await writeFile(logPath, "", { flag: "a" });
  return {
    runId: safeId,
    logPath,
    async log(event, details = {}) {
      await appendFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), event, details })}\n`, "utf8");
    },
    async fail(error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      await appendFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), event: "error", details: { message } })}\n`, "utf8");
    },
  };
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))) || ".", { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
