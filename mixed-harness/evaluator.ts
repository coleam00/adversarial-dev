import { Codex } from "@openai/codex-sdk";
import { EVALUATOR_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { CODEX_MODEL, CODEX_NETWORK_ACCESS } from "../shared/config.ts";
import { log, logError } from "../shared/logger.ts";
import type { SprintContract, EvalResult } from "../shared/types.ts";
import type { ConversationLogger } from "../shared/conversation-logger.ts";

export async function runEvaluator(
  workDir: string,
  contract: SprintContract,
  passThreshold: number,
  clog: ConversationLogger,
): Promise<EvalResult> {
  const sprint = contract.sprintNumber;
  log("EVALUATOR", `[Codex/${CODEX_MODEL}] Evaluating sprint ${sprint} against ${contract.criteria.length} criteria`);

  const taskPrompt = `## Sprint Contract to Evaluate Against

${JSON.stringify(contract, null, 2)}

## Pass Threshold

Each criterion must score at least ${passThreshold}/10 to pass.

## Instructions

Examine the application in the \`app/\` directory. Read the code, run it if possible, and score each criterion. Output ONLY the JSON evaluation object.`;

  const fullPrompt = `${EVALUATOR_SYSTEM_PROMPT}\n\n---\n\n${taskPrompt}`;

  clog.prompt("EVALUATOR", CODEX_MODEL, taskPrompt, { sprint });

  const startMs = Date.now();
  const codex = new Codex();
  const thread = codex.startThread({
    workingDirectory: workDir,
    sandboxMode: "danger-full-access",
    networkAccessEnabled: CODEX_NETWORK_ACCESS,
    approvalPolicy: "never",
    model: CODEX_MODEL,
  });

  const turn = await thread.run(fullPrompt);
  const response = turn.finalResponse ?? "";
  const durationMs = Date.now() - startMs;

  log("EVALUATOR", `Evaluation complete for sprint ${sprint}`);

  const evalResult = parseEvalResult(response, contract, passThreshold);

  // Build scores map for logging
  const scoresMap: Record<string, number> = {};
  for (const f of evalResult.feedback) {
    scoresMap[f.criterion] = f.score;
  }

  clog.response("EVALUATOR", CODEX_MODEL, response, {
    sprint,
    duration_ms: durationMs,
    scores: scoresMap,
  });

  const passedCount = evalResult.feedback.filter((f) => f.score >= passThreshold).length;
  const totalCount = evalResult.feedback.length;
  const verdict = evalResult.passed ? "PASSED" : "FAILED";
  log("EVALUATOR", `Sprint ${sprint}: ${verdict} (${passedCount}/${totalCount} criteria passed)`);

  for (const item of evalResult.feedback) {
    const status = item.score >= passThreshold ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m";
    log("EVALUATOR", `  [${status}] ${item.criterion}: ${item.score}/10 - ${item.details.slice(0, 100)}`);
  }

  return evalResult;
}

function parseEvalResult(
  response: string,
  contract: SprintContract,
  passThreshold: number,
): EvalResult {
  const candidates: string[] = [];
  const codeBlocks = [...response.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  for (const match of codeBlocks.reverse()) {
    if (match[1]) candidates.push(match[1].trim());
  }
  const braceMatch = response.match(/\{[\s\S]*"passed"[\s\S]*"feedback"[\s\S]*\}/);
  if (braceMatch) candidates.push(braceMatch[0]);
  candidates.push(response.trim());

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as EvalResult;
      if (parsed.feedback && Array.isArray(parsed.feedback) && parsed.feedback.length > 0) {
        parsed.passed = parsed.feedback.every((f) => f.score >= passThreshold);
        return parsed;
      }
    } catch {
      // Try next candidate
    }
  }

  logError("EVALUATOR", "Failed to parse evaluation JSON from any extraction strategy");
  return {
    passed: false,
    scores: {},
    feedback: contract.criteria.map((c) => ({
      criterion: c.name,
      score: 0,
      details: "Evaluator failed to produce parseable output",
    })),
    overallSummary: "Evaluation parsing failed. Raw response: " + response.slice(0, 500),
  };
}
