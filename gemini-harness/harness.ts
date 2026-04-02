import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import {
  CONTRACT_NEGOTIATION_GENERATOR_PROMPT,
  CONTRACT_NEGOTIATION_EVALUATOR_PROMPT,
} from "../shared/prompts.ts";
import { CLAUDE_MODEL, GEMINI_MODEL } from "../shared/config.ts";
import { log, logError, logDivider } from "../shared/logger.ts";
import { ConversationLogger } from "../shared/conversation-logger.ts";
import {
  initWorkspace,
  writeSpec,
  readSpec,
  writeContract,
  readContract,
  writeFeedback,
  readFeedback,
  writeProgress,
  readProgress,
} from "../shared/files.ts";
import type {
  HarnessConfig,
  SprintContract,
  EvalResult,
  HarnessProgress,
  SprintResult,
  HarnessResult,
} from "../shared/types.ts";
import { runPlanner } from "./planner.ts";
import { runGenerator } from "./generator.ts";
import { runEvaluator } from "./evaluator.ts";

export async function runHarness(config: HarnessConfig & { logDir?: string }): Promise<HarnessResult> {
  const startTime = Date.now();
  const results: SprintResult[] = [];
  const logDir = config.logDir || "./logs";
  const clog = new ConversationLogger(logDir);
  clog.system(`Gemini Harness started — Generator: Claude (${CLAUDE_MODEL}), Evaluator: Gemini (${GEMINI_MODEL})`);
  log("HARNESS", "ADVERSARIAL DEV - Gemini Harness (Claude Generator + Gemini Evaluator)");
  log("HARNESS", `Work directory: ${config.workDir}`);
  log("HARNESS", `Max sprints: ${config.maxSprints} | Max retries: ${config.maxRetriesPerSprint} | Threshold: ${config.passThreshold}/10`);

  await initWorkspace(config.workDir);

  // Phase 1: Planning (Claude)
  logDivider();
  log("HARNESS", "PHASE 1: PLANNING (Claude Opus)");
  logDivider();

  const progress: HarnessProgress = {
    status: "planning",
    currentSprint: 0,
    totalSprints: 0,
    completedSprints: 0,
    retryCount: 0,
  };
  await writeProgress(config.workDir, progress);

  const plannerResponse = await runPlanner(config.userPrompt, config.workDir, clog);

  let spec: string;
  try {
    spec = await readSpec(config.workDir);
  } catch {
    log("HARNESS", "Planner returned spec as text, writing to spec.md");
    await writeSpec(config.workDir, plannerResponse);
    spec = plannerResponse;
  }

  // Parse sprint count from spec
  const sprintNumbers = Array.from(spec.matchAll(/sprint\s+(\d+)/gi))
    .map((m) => parseInt(m[1]!, 10))
    .filter((n) => n > 0 && n <= config.maxSprints);
  const totalSprints = sprintNumbers.length > 0
    ? Math.min(Math.max(...sprintNumbers), config.maxSprints)
    : 3;

  progress.totalSprints = totalSprints;
  log("HARNESS", `Planner produced ${totalSprints} sprints`);

  // Phase 2-4: Sprint Loop
  for (let sprint = 1; sprint <= totalSprints; sprint++) {
    logDivider();
    log("HARNESS", `SPRINT ${sprint}/${totalSprints}`);
    logDivider();

    // Phase 2: Contract Negotiation (Claude proposes, Claude reviews — same model for contract alignment)
    progress.status = "negotiating";
    progress.currentSprint = sprint;
    progress.retryCount = 0;
    await writeProgress(config.workDir, progress);

    log("HARNESS", "Negotiating sprint contract...");
    let contract: SprintContract;
    let negotiationAttempts = 0;
    const maxNegotiationAttempts = 2;
    while (true) {
      try {
        contract = await negotiateContract(config.workDir, spec, sprint, clog);
        break;
      } catch (e) {
        negotiationAttempts++;
        if (negotiationAttempts >= maxNegotiationAttempts) {
          logError("HARNESS", `Contract negotiation failed after ${negotiationAttempts} attempts: ${e}`);
          throw e;
        }
        log("HARNESS", `Contract negotiation produced invalid output, retrying (${negotiationAttempts}/${maxNegotiationAttempts})...`);
      }
    }
    await writeContract(config.workDir, contract);
    log("HARNESS", `Contract agreed: ${contract.criteria.length} criteria for ${contract.features.length} features`);

    // Phase 3-4: Build (Claude) → Evaluate (Codex) Loop
    let passed = false;
    let lastEval: EvalResult | undefined;
    let attempts = 0;

    for (let retry = 0; retry <= config.maxRetriesPerSprint; retry++) {
      attempts = retry + 1;

      // Build (Claude Opus)
      log("HARNESS", `--- BUILD ATTEMPT ${attempts} (Claude Opus) ---`);
      progress.status = "building";
      progress.retryCount = retry;
      await writeProgress(config.workDir, progress);

      await runGenerator(config.workDir, spec, contract, clog, lastEval);

      // Evaluate (Gemini 3.1 Pro)
      log("HARNESS", `--- EVALUATION (Gemini Evaluator) ---`);
      progress.status = "evaluating";
      await writeProgress(config.workDir, progress);

      lastEval = await runEvaluator(config.workDir, contract, config.passThreshold, clog);
      await writeFeedback(config.workDir, sprint, retry, lastEval);

      if (lastEval.passed) {
        passed = true;
        log("HARNESS", `Sprint ${sprint} PASSED on attempt ${attempts}`);
        break;
      }

      if (retry < config.maxRetriesPerSprint) {
        log("HARNESS", `Sprint ${sprint} failed attempt ${attempts}, retrying...`);

        // Check if we should renegotiate criteria
        if (retry >= 1 && lastEval && lastEval.feedback.length > 0) {
          const avgScore = lastEval.feedback.reduce((sum, f) => sum + f.score, 0) / lastEval.feedback.length;
          const allFailing = lastEval.feedback.every(f => f.score < (contract.criteria.find(c => c.name === f.criterion)?.threshold ?? 7));

          // Renegotiate if average score is very low or all criteria are failing
          if (allFailing || avgScore < 4) {
            if (allFailing) {
              log("HARNESS", `All criteria failing (avg score: ${avgScore.toFixed(1)}), renegotiating contract...`);
            } else {
              log("HARNESS", `Low average score (${avgScore.toFixed(1)}), renegotiating contract...`);
            }
            try {
              contract = await negotiateContract(config.workDir, spec, sprint, clog);
              await writeContract(config.workDir, contract);
              log("HARNESS", `Renegotiated contract: ${contract.criteria.length} criteria for ${contract.features.length} features`);
            } catch (e) {
              logError("HARNESS", `Renegotiation failed, continuing with current contract: ${e}`);
            }
          }
        }
      } else {
        logError("HARNESS", `Sprint ${sprint} FAILED after ${attempts} attempts`);
      }
    }

    results.push({
      sprintNumber: sprint,
      passed,
      attempts,
      evalResult: lastEval,
    });

    if (passed) {
      progress.completedSprints++;
    } else {
      progress.status = "failed";
      await writeProgress(config.workDir, progress);
      logError("HARNESS", `Harness stopped: sprint ${sprint} could not pass evaluation`);
      break;
    }
  }

  // Final status
  const allPassed = results.every((r) => r.passed);
  progress.status = allPassed ? "complete" : "failed";
  await writeProgress(config.workDir, progress);

  const totalDuration = Date.now() - startTime;
  logDivider();
  log("HARNESS", `Harness ${allPassed ? "COMPLETED" : "FAILED"} in ${(totalDuration / 1000 / 60).toFixed(1)} minutes`);
  log("HARNESS", `Sprints: ${results.filter((r) => r.passed).length}/${results.length} passed`);

  // Save conversation log
  clog.system(`Harness ${allPassed ? "COMPLETED" : "FAILED"} — ${results.filter(r => r.passed).length}/${results.length} sprints passed in ${(totalDuration / 1000 / 60).toFixed(1)} min`);
  const { mdPath, jsonlPath } = await clog.save();
  log("HARNESS", `Conversation log saved: ${mdPath}`);
  log("HARNESS", `JSONL log saved: ${jsonlPath}`);

  return { success: allPassed, sprints: results, totalDurationMs: totalDuration };
}

async function negotiateContract(
  workDir: string,
  spec: string,
  sprintNumber: number,
  clog: ConversationLogger,
): Promise<SprintContract> {
  const maxRounds = 3;
  let round = 0;
  let proposalText = "";
  let reviewText = "";
  let approved = false;

  while (round < maxRounds && !approved) {
    round++;
    log("HARNESS", `Contract negotiation round ${round}/${maxRounds}`);
    clog.system(`Contract negotiation round ${round}/${maxRounds} for sprint ${sprintNumber}`);

    // Generator proposes or counter-proposes
    let generatorPrompt: string;
    if (round === 1) {
      generatorPrompt = `## Product Spec\n\n${spec}\n\n## Sprint Number: ${sprintNumber}\n\nPropose a sprint contract for this sprint.`;
    } else {
      generatorPrompt = `## Product Spec\n\n${spec}\n\n## Sprint Number: ${sprintNumber}\n\n## Evaluator Feedback\n\nThe evaluator reviewed the contract and provided this feedback:\n\n${reviewText}\n\nPlease revise the contract based on this feedback. If the evaluator approved, output "APPROVED". Otherwise, output a revised contract.`;
    }

    const proposalOptions: Options = {
      cwd: workDir,
      systemPrompt: CONTRACT_NEGOTIATION_GENERATOR_PROMPT,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      tools: ["Read"],
      model: CLAUDE_MODEL,
      maxTurns: 10,
      persistSession: false,
    };

    proposalText = "";
    for await (const msg of query({ prompt: generatorPrompt, options: proposalOptions })) {
      if (msg.type === "assistant") {
        const message = msg as { message: { content: Array<{ type: string; text?: string }> } };
        for (const block of message.message.content) {
          if (block.type === "text" && block.text) {
            proposalText += block.text;
          }
        }
      }
    }

    clog.response("CONTRACT_GEN", CLAUDE_MODEL, proposalText, { sprint: sprintNumber, round });
    // Check if generator approved (only in subsequent rounds)
    if (round > 1 && proposalText.trim() === "APPROVED") {
      approved = true;
      log("HARNESS", "Generator accepted evaluator revisions, contract finalized");
      break;
    }

    // Evaluator reviews contract
    const reviewPrompt = `## Proposed Sprint Contract\n\n${proposalText}\n\nReview this contract.`;

    const reviewOptions: Options = {
      cwd: workDir,
      systemPrompt: CONTRACT_NEGOTIATION_EVALUATOR_PROMPT,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      tools: ["Read"],
      model: CLAUDE_MODEL,
      maxTurns: 10,
      persistSession: false,
    };

    reviewText = "";
    for await (const msg of query({ prompt: reviewPrompt, options: reviewOptions })) {
      if (msg.type === "assistant") {
        const message = msg as { message: { content: Array<{ type: string; text?: string }> } };
        for (const block of message.message.content) {
          if (block.type === "text" && block.text) {
            reviewText += block.text;
          }
        }
      }
    }

    clog.response("CONTRACT_EVAL", CLAUDE_MODEL, reviewText, { sprint: sprintNumber, round });

    // Check if evaluator approved
    if (reviewText.trim() === "APPROVED") {
      approved = true;
      log("HARNESS", `Contract approved by evaluator in round ${round}`);
      break;
    }

    if (round >= maxRounds) {
      log("HARNESS", `Max negotiation rounds (${maxRounds}) reached, using evaluator version`);
    }
  }

  const contractSource = reviewText.trim() === "APPROVED" ? proposalText : reviewText;
  return parseContract(contractSource, sprintNumber);
}

function parseContract(text: string, sprintNumber: number): SprintContract {
  const candidates: string[] = [];
  const codeBlocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  for (const match of codeBlocks.reverse()) {
    if (match[1]) candidates.push(match[1].trim());
  }
  const braceMatch = text.match(/\{[\s\S]*"criteria"[\s\S]*\}/);
  if (braceMatch) candidates.push(braceMatch[0]);
  candidates.push(text.trim());

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as SprintContract;
      if (parsed.criteria && Array.isArray(parsed.criteria)) {
        parsed.sprintNumber = sprintNumber;
        return parsed;
      }
    } catch {
      // Try next candidate
    }
  }

  throw new Error(`Contract negotiation produced unparseable output. Raw text: ${text.slice(0, 200)}`);
}
