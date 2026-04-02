import { GoogleGenAI, Type } from "@google/genai";
import type { Tool } from "@google/genai";
import { readFile, readdir, realpath } from "fs/promises";
import { execFileSync } from "child_process";
import { resolve } from "path";
import { EVALUATOR_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { GEMINI_MODEL, GEMINI_API_KEY } from "../shared/config.ts";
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
  log("EVALUATOR", `[Gemini/${GEMINI_MODEL}] Evaluating sprint ${sprint} against ${contract.criteria.length} criteria`);

  const taskPrompt = `## Sprint Contract to Evaluate Against

${JSON.stringify(contract, null, 2)}

## Pass Threshold

Each criterion must score at least ${passThreshold}/10 to pass.

## Instructions

Examine the application in the \`app/\` directory. Read the code, run it if possible, and score each criterion. Output ONLY the JSON evaluation object.`;

  clog.prompt("EVALUATOR", GEMINI_MODEL, taskPrompt, { sprint });

  const startMs = Date.now();

  const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

  const tools: Tool[] = [
    {
      functionDeclarations: [
        {
          name: "readFile",
          description: "Read a file from the workspace",
          parameters: {
            type: Type.OBJECT,
            properties: {
              path: { type: Type.STRING, description: "Path to the file to read" },
            },
            required: ["path"],
          },
        },
        {
          name: "runCommand",
          description: "Run a shell command in the workspace",
          parameters: {
            type: Type.OBJECT,
            properties: {
              command: { type: Type.STRING, description: "Shell command to execute" },
            },
            required: ["command"],
          },
        },
        {
          name: "listFiles",
          description: "List files in a directory",
          parameters: {
            type: Type.OBJECT,
            properties: {
              path: { type: Type.STRING, description: "Directory path to list" },
            },
            required: ["path"],
          },
        },
      ],
    },
  ];

  const chat = ai.chats.create({
    model: GEMINI_MODEL,
    config: {
      systemInstruction: EVALUATOR_SYSTEM_PROMPT,
      tools,
    },
  });

  let response = await chat.sendMessage({ message: taskPrompt });

  // Handle tool calls in a loop
  while (response.functionCalls && response.functionCalls.length > 0) {
    const toolResults: Array<{ functionResponse: { id: string; name: string; response: { result: string } } }> = [];

    for (const call of response.functionCalls) {
      let result: string;
      const callName = call.name ?? "";
      const callArgs = (call.args ?? {}) as Record<string, string>;

      log("EVALUATOR", `  Tool: ${callName}`);
      clog.toolCall("EVALUATOR", GEMINI_MODEL, callName, JSON.stringify(callArgs).slice(0, 500));

        if (callName === "readFile") {
          const filePath = resolve(workDir, callArgs.path ?? "");
          try {
            const real = await realpath(filePath);
            if (!real.startsWith(await realpath(workDir))) {
              result = "Error: path outside workspace";
            } else {
              result = await readFile(real, "utf-8");
            }
          } catch (err) {
            result = `Error reading file: ${err instanceof Error ? err.message : String(err)}`;
          }
        } else if (callName === "runCommand") {
          // Read-only commands safe for evaluation. No code execution (node/bun/npm).
          const ALLOWED_CMDS = ["ls", "cat", "grep", "head", "tail", "wc", "diff", "find", "tsc"];
          const GIT_READ_ONLY = ["log", "status", "diff", "show", "ls-files", "rev-parse"];
          const command = callArgs.command ?? "";
          const parts = command.trim().split(/\s+/);
          const bin = parts[0] ?? "";
          const args = parts.slice(1);

          // Special handling for git: only allow read-only subcommands
          if (bin === "git") {
            const subCmd = args[0] ?? "";
            if (!GIT_READ_ONLY.includes(subCmd)) {
              result = `Error: git subcommand '${subCmd}' not allowed. Allowed: ${GIT_READ_ONLY.join(", ")}`;
            } else {
              try {
                result = execFileSync("git", args, { cwd: workDir, timeout: 30000 }).toString();
              } catch (err) {
                result = `Command error: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          } else if (!ALLOWED_CMDS.includes(bin)) {
            result = `Error: command '${bin}' not allowed. Allowed: git, ${ALLOWED_CMDS.join(", ")}`;
          } else {
            // Block dangerous flags: find -exec/-execdir, and absolute paths outside workspace
            const BLOCKED_FLAGS = ["-exec", "-execdir", "-delete", "-fls", "-fprint"];
            const resolvedWorkDir = resolve(workDir);
            const hasDangerousFlag = args.some(a => BLOCKED_FLAGS.includes(a));
            const hasEscape = args.some(a => a.startsWith("/") && !a.startsWith(resolvedWorkDir));
            if (hasDangerousFlag) {
              result = "Error: dangerous flag detected (e.g. -exec). Not allowed in sandbox.";
            } else if (hasEscape) {
              result = "Error: command arguments reference paths outside workspace";
            } else {
              try {
                result = execFileSync(bin, args, { cwd: workDir, timeout: 30000 }).toString();
              } catch (err) {
                result = `Command error: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          }
        } else if (callName === "listFiles") {
          const dirPath = resolve(workDir, callArgs.path ?? ".");
          try {
            const real = await realpath(dirPath);
            if (!real.startsWith(await realpath(workDir))) {
              result = "Error: path outside workspace";
            } else {
              const entries = await readdir(real, { recursive: true });
              result = entries.slice(0, 50).join("\n");
            }
          } catch (err) {
            result = `Error listing files: ${err instanceof Error ? err.message : String(err)}`;
          }
        } else {
          result = `Unknown tool: ${callName}`;
        }

      clog.toolResult("EVALUATOR", GEMINI_MODEL, callName, result.slice(0, 500));

      toolResults.push({
        functionResponse: {
          id: call.id ?? callName,
          name: callName,
          response: { result },
        },
      });
    }

    // Send tool results back
    response = await chat.sendMessage({
      message: toolResults.map((r) => ({ functionResponse: r.functionResponse })),
    });
  }

  // Extract final text response
  const evaluationText = response.text ?? "";
  const durationMs = Date.now() - startMs;

  log("EVALUATOR", `Evaluation complete for sprint ${sprint}`);

  const evalResult = parseEvalResult(evaluationText, contract, passThreshold);

  // Build scores map for logging
  const scoresMap: Record<string, number> = {};
  for (const f of evalResult.feedback) {
    scoresMap[f.criterion] = f.score;
  }

  clog.response("EVALUATOR", GEMINI_MODEL, evaluationText, {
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
