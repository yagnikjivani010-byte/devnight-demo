# DevNight Soak Test Evidence

## Test details
- Mode: MOCK
- Duration: 3 minutes
- Total iterations: 161
- Successful iterations: 155
- Failed iterations: 6
- Success rate: 96.27%

## Important limitation
This was a deterministic mock-mode reliability test.
It did not demonstrate live GitHub API or AI-provider processing.

Six iterations encountered Windows EPERM checkpoint lock-file rename errors.
These failures are documented in the JSONL log.

## Files
- soak-run.jsonl: Detailed execution log
- soak-summary.json: Final test summary
