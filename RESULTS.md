# Battle Report: First Multi-Model Harness Runs

**Date:** 2026-04-02
**Target:** brane-code SSE streaming fix (Codex proxy buffering bug)
**Prompt:** `brane-streaming-fix.md` — wire SSE streaming into brane-code's Codex proxy

## Scoreboard

| Harness | Generator | Evaluator | Result | Time | Sprints | Attempts |
|---------|-----------|-----------|--------|------|---------|----------|
| claude-harness | Claude Opus 4.6 | Claude Opus 4.6 | **5/5 PASSED** | 53.4 min | 5 | 6 total (S3 needed 2) |
| codex-harness | GPT-5.4 | GPT-5.4 | **0/1 FAILED** | 59.6 min | 0 of 1 | 4 (all failed) |
| mixed-harness | Claude Opus 4.6 | GPT-5.4 | **In Progress** | 60+ min | Sprint 4 (11/13 passing) | Still running |
| gemini-harness | Claude Opus 4.6 | Gemini 3.1 Pro | **5/5 PASSED** | 50.7 min | 5 | 6 total (S4 needed 2) |

## Key Findings

### Claude vs Itself (5/5 PASSED, 53.4 min)

Self-evaluation with the same model. Opus generated and evaluated its own code. All 5 sprints passed, with Sprint 3 needing a retry. Final sprint covered performance criteria (constant memory, no event loop blocking, time-to-first-token) — all passed with 7-8/10 scores.

**Concern:** Self-evaluation may be sycophantic. The same model may not catch its own blind spots.

### Codex Alone (0/1 FAILED, 59.6 min)

GPT-5.4 as both generator and evaluator. **Never wrote any code.** After 4 attempts, Sprint 1 scored 1/10 on all 15 criteria. The evaluator found:

> "No incremental stream path exists in the submitted app."
> "The app cannot be started, so first-token behavior is untestable."
> "Starting the expected app entrypoint failed with MODULE_NOT_FOUND."

**Root cause:** Codex CLI has context window limits (~272K), sandbox constraints (~200 files, ~10MB), and an auto-compression bug that causes it to lose context on long-running tasks. It couldn't sustain multi-sprint autonomous coding.

### Mixed: Opus Generates, GPT-5.4 Evaluates (Sprint 4, 11/13)

The adversarial matchup. Claude Opus generates code, GPT-5.4 rips it apart. This is where the GAN-inspired approach shines — zero sycophancy.

Sprint 4 (attempt 2) scored 11/13 criteria passing. GPT-5.4 caught real issues:

- **`http_401_403_token_refresh` (5/10):** "Only partially implemented. Expected one real OAuth refresh and one retry with a refreshed token."
- **`repl_token_display_nonzero` (2/10):** "This fails in the shipped app. After a completed streamed response, the REPL/CLI display shows zero tokens."

These are legitimate bugs that the Claude self-evaluation missed entirely.

### Gemini Evaluates Opus (5/5 PASSED, 50.7 min)

Claude Opus generates, Gemini 3.1 Pro evaluates using tool calling (readFile, runCommand, listFiles). Gemini was thorough — it ran the test suite (`bun test`: 132 pass, 26 pass across multiple suites) and read source files before scoring.

Sprint 4 needed 2 attempts. Sprint 5 scored perfect 10/10 across all 14 criteria. Gemini's evaluations were detailed and evidence-based, citing specific file paths and line numbers.

**Notable:** Gemini was a tougher evaluator than Claude self-eval (Sprint 4 failed first attempt) but more generous on final scores (10/10 vs 7-8/10). Different evaluation style — more binary pass/fail thinking.

## What the Adversarial Approach Caught

Bugs found by cross-model evaluation that self-evaluation missed:

1. **OAuth token refresh incomplete** — GPT-5.4 evaluator flagged partial implementation
2. **REPL token display showing zero** — GPT-5.4 caught display layer bug
3. **Division-by-zero in renegotiation logic** — CodeRabbit CLI review
4. **Dead branch in renegotiation** — CodeRabbit CLI review
5. **Symlink sandbox escape** — Code review agent
6. **`node -e` arbitrary code execution** — Security review agent
7. **`find -exec` subprocess spawn** — Security review agent

## Structural Improvements Made

Before running the harnesses, we hardened the original codebase:

1. **Iterative contract negotiation** — 3 rounds of generator/evaluator back-and-forth instead of single-shot
2. **Fail-closed contract parsing** — Throws on malformed JSON instead of falling back to defaults
3. **Mid-sprint renegotiation** — Triggers when avgScore < 4 or all criteria failing
4. **Gemini evaluator sandbox** — Command allowlisting, path confinement with realpath(), git read-only, find -exec blocking

## Harness Architecture

```
                    Planner (Claude Opus)
                         |
                    spec.md (product spec)
                         |
              Contract Negotiation (3 rounds)
                    /          \
            Generator           Evaluator
         (Claude Opus)       (varies by harness)
              |                    |
         builds code          scores 1-10
              |                    |
              +--- retry loop -----+
                  (max 3 attempts per sprint)
```

## Test Coverage

29 tests across 2 suites:
- `mixed-harness.test.ts` — 22 tests (parseContract, renegotiation triggers, parseEvalResult, negotiation rounds)
- `conversation-logger.test.ts` — 7 tests (entry logging, markdown format, JSONL validity, disk save)
