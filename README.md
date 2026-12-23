# DevNight — GitHub Issue Triage Desk

DevNight is a read-only assistant that checks open GitHub issues, recommends a category and priority, asks an independent agent to verify each recommendation, and writes a timestamped Markdown report. It uses **Future AGI Omega** for workflow orchestration and persistent checkpoints. Set `MOCK_MODE=true` for deterministic, zero-model-cost local development; mock results are prominently marked and are never described as AI-generated.

> **Safety:** DevNight only reads GitHub issues. It does not create comments, change labels, close issues, or merge pull requests. Every uncertain or unverified result is marked for a person to review.

## What the agents do

1. **Issue Scanner Agent** asks a read-only GitHub tool to fetch open issues and collects the title, body, labels, and URL. Pull requests are excluded.
2. **Triage Agent** recommends `Bug`, `Feature`, `Documentation`, or `Question`; chooses `Critical`, `High`, `Medium`, or `Low`; and gives an explanation and confidence score.
3. **Verification Agent** checks those recommendations against the issue context. A rejected, missing, or low-confidence result is added to the human-review list.
4. **Report Agent** produces a workflow summary. The app writes the final Markdown report deterministically, so every required field and review flag is present even if generated prose is incomplete.

## Requirements

- Node.js 22.18 or newer (Omega's published runtime requires this)
- npm
- A GitHub token with read-only repository issue access
- A model API credential supported by the selected Omega model

The project uses `@future-agi/omega-core` (verified package version 1.9.0 at setup time). Its file-backed workflow store may protect local records using an Omega-managed store key under its private home directory; keep that home directory available between runs so persisted data can be read after restarts. The SDK does not import the CLI's OpenAI OAuth login: the official OpenAI provider setup reads `OPENAI_API_KEY` (or an explicitly supplied provider credential), while CLI OAuth is stored separately in the protected CLI `connect.json`. Its workflow API uses `defineWorkflow`, `agentStep`, `createWorkflowCheckpointer`, `FileWorkflowRunStore`, and `app.runWorkflow` / `app.resumeWorkflow`. Omega is configured with synchronous durable checkpoint writes to a local file; a stopped run can be resumed from its saved checkpoint and completed nodes are carried into the resumed execution.

## Setup

```text
npm install
copy .env.example .env
```

Edit `.env`:

```dotenv
GITHUB_TOKEN=your_read_only_token
GITHUB_OWNER=your-github-owner
GITHUB_REPO=your-repository
OMEGA_MODEL=openai:gpt-4o-mini
OPENAI_API_KEY=your-model-provider-key
TRIAGE_MAX_RETRIES=2
ISSUE_PER_PAGE=100
```

Keep `.env` private. `.gitignore` excludes it. `.env.example` contains variable names only. Use the provider's matching environment key if you choose a different `OMEGA_MODEL`.

## Free local run (recommended first)

Mock mode is the default unless `MOCK_MODE=false` is explicitly set; the checked-in `.env.example` also sets `MOCK_MODE=true`. In this mode the app uses a deterministic local model stub and four sample issues. It makes no GitHub request and no model request, needs no GitHub token/OpenAI key, and does not consume ChatGPT or API credits. Omega still runs all four agent steps, uses the persistent checkpoint store and retry policy, writes the usual execution log, and produces a timestamped report. The report and CLI explicitly say the results are deterministic demo data, not AI-generated and not real GitHub issues.

```text
npm install
copy .env.example .env
npm run dev
```

## Live GitHub + model run

To use real issues and a model later, explicitly set `MOCK_MODE=false`, provide `GITHUB_OWNER`, `GITHUB_REPO`, and a read-only `GITHUB_TOKEN`, and configure a supported model provider credential (for example an OpenAI API key in `OPENAI_API_KEY`). The current CLI ChatGPT OAuth login does not provide a documented credential bridge to the installed Omega core SDK; it is not reused by DevNight.

```text
npm run dev
```


The command fetches issues, runs the workflow, and prints the report path and Omega run ID. You can also use `npm start`.

- Persistent Omega workflow records and checkpoints: `runs/workflow-checkpoints.json`
- Per-execution JSON Lines log: `runs/<execution-id>.jsonl`
- Generated Markdown reports: `reports/triage-<UTC-timestamp>.md`

Each run log includes a start event, Omega workflow events, completion/report events, and errors. Omega step retry is configured with a bounded number of attempts (`TRIAGE_MAX_RETRIES`; default 2). Failed operations are logged and the CLI exits non-zero.

## Resume an interrupted workflow

Omega saves synchronous checkpoints as workflow steps finish. Find the interrupted/failed run ID in the checkpoint store or the prior run log, then run:

```text
npm run dev -- resume <omega-workflow-run-id>
```

The resume operation loads the stored workflow, input, completed steps, and latest checkpoint and asks Omega to continue from that checkpoint instead of starting from step one. Omega emits checkpoint events during continuation; DevNight persists those events back into the same Omega file store, so another interruption can also resume from its latest checkpoint. Resuming does not regenerate a report by itself; it completes the persisted Omega workflow. Run the regular command again to produce a new report if needed.

## Demonstrate crash recovery in MOCK_MODE

These commands add a separate recovery-demo record under `runs/recovery-demo-workflow.json`; they do not clear or overwrite existing runs. The normal `.env` can omit `MOCK_MODE` (mock is the default) or set it to `true`.

```text
npm run dev -- demo-crash
```

The command deliberately pauses the Omega workflow after its `triage` step, saves its checkpoint and completed-step history, and prints the saved run ID. Copy that ID into:

```text
npm run dev -- demo-resume <saved-run-id>
```

The resume command loads that exact saved run, continues from the checkpoint, and reports the completed step list. The automated recovery test verifies that scanner and triage each appear only once in the resumed step history and that the `report` step succeeds. Repeating `demo-crash` adds another run; it does not delete prior demo runs.

## Six-hour soak test

Soak runs execute independent DevNight workflows sequentially until the configured wall duration expires. The default is six hours; a finite positive duration in hours can be supplied:

```text
npm run dev -- soak 0.05
npm run dev -- soak
```

The first command runs for three minutes; the second runs for six hours. Do not start the six-hour command unless you intend to leave it running. `MOCK_MODE` remains on by default, so mock soak runs use deterministic sample issues and make no GitHub/model requests. Live mode requires the same GitHub and model setup as a normal live run.

Each soak gets a new, exclusive directory under `runs/soak/soak-<id>/`. Every iteration receives its own UUID-based ID, Omega checkpoint file, JSONL execution log, and Markdown report under `iterations/<iteration-id>/`; paths are never reused and reports are created exclusively rather than overwritten. The supervisor log and `summary.json` are stored at the soak directory root. Existing runs and recovery-demo data are not deleted.

At startup the console prints the soak ID, supervisor JSONL path, and final summary path, so you can monitor immediately. Follow the supervisor JSONL file and per-iteration `*.jsonl` files in that directory; inspect each iteration's report and checkpoint file as needed. At completion it prints the final counts and summary path. The final JSON includes mode, configured and actual duration, timestamps, iteration totals, and each iteration's start/end/duration/status/error and output paths.

Press **Ctrl+C** or send **SIGTERM** to request a graceful stop. DevNight lets the current workflow iteration finish where possible, schedules no new iteration, then attempts to write the final summary. Per-iteration retries remain bounded by the existing Omega setting; the soak loop itself makes one workflow attempt per iteration and continues after failures at a one-second minimum interval (no tight retry loop).

Mock results are synthetic and deterministic: they do not measure model-provider behavior, real GitHub API reliability, or live-model cost/performance. A mock soak tests local workflow/checkpoint/report/log stability only.

## Tests and type checking

```text
npm.cmd test
npm.cmd run typecheck
npm.cmd run test:coverage
```

Tests cover category/priority validation, confidence and human-review behavior, duplicate/missing recommendation cases, verifier rejection, report contents/timestamps, Omega checkpoint persistence, and a controlled mock-mode crash recovery that proves scanner/triage are not repeated and the report step completes. The deterministic mock run does not need credentials; live mode requires its configured GitHub and model credentials.

## Project map

- `src/domain.ts` — input validation, recommendation verification, and Markdown report formatting.
- `src/github.ts` — read-only GitHub issue retrieval.
- `src/workflow.ts` — Omega agents, workflow graph, durable checkpoints, retries, resume, and report writing.
- `src/config.ts` — environment variable loading and validation.
- `src/run-logger.ts` — per-execution JSON Lines logs.
- `src/cli.ts` — `run` and `resume` entry points.
- `tests/domain.test.ts` — key business-rule tests.

## Current limitations

- Priorities and categories are AI recommendations, not authoritative labels; human review is the final decision for uncertain items.
- Runs and reports are local files, not encrypted or shared between machines. Protect the working directory accordingly.
- The nightly schedule is left to an external scheduler (for example, Task Scheduler or cron) that runs `npm start`; this app does not keep a background process alive.
- A report is generated after a successful workflow run. If the process stops after Omega succeeds but before the report write, rerunning the workflow is safe for GitHub because it is read-only, but may make another model call.
