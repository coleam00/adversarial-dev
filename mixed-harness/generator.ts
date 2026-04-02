import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { GENERATOR_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { CLAUDE_MODEL, CLAUDE_MAX_TURNS } from "../shared/config.ts";
import { log, logError } from "../shared/logger.ts";
import type { SprintContract, EvalResult } from "../shared/types.ts";
import type { ConversationLogger } from "../shared/conversation-logger.ts";

export async function runGenerator(
  workDir: string,
  spec: string,
  contract: SprintContract,
  clog: ConversationLogger,
  previousFeedback?: EvalResult,
): Promise<{ response: string; sessionId?: string }> {
  const sprint = contract.sprintNumber;
  const attempt = previousFeedback ? "retry" : "initial";
  log("GENERATOR", `[Claude/${CLAUDE_MODEL}] Sprint ${sprint} (${attempt}) - Building: ${contract.features.join(", ")}`);

  let prompt = `IMPORTANT: Your working directory is ${workDir}. All code MUST be created inside ${workDir}/app/. Do NOT create files outside of ${workDir}.\n\n## Product Spec\n\n${spec}\n\n## Sprint Contract\n\n${JSON.stringify(contract, null, 2)}`;

  if (previousFeedback) {
    prompt += `\n\n## Evaluation Feedback (MUST ADDRESS)\n\n${JSON.stringify(previousFeedback, null, 2)}`;
    prompt += `\n\nThe previous attempt failed evaluation by the Codex evaluator. Address every issue in the feedback above.`;
  } else {
    prompt += `\n\nImplement the features listed in this sprint contract. Work in the \`app/\` directory.`;
  }

  clog.prompt("GENERATOR", CLAUDE_MODEL, prompt, { sprint, attempt: previousFeedback ? 2 : 1 });

  const options: Options = {
    cwd: workDir,
    systemPrompt: GENERATOR_SYSTEM_PROMPT,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    tools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
    model: CLAUDE_MODEL,
    maxTurns: CLAUDE_MAX_TURNS,
    persistSession: true,
  };

  let fullResponse = "";
  let sessionId: string | undefined;
  const startMs = Date.now();

  for await (const msg of query({ prompt, options })) {
    if (msg.type === "assistant") {
      const message = msg as { message: { content: Array<{ type: string; text?: string; name?: string; input?: any }> } };
      for (const block of message.message.content) {
        if (block.type === "text" && block.text) {
          fullResponse += block.text;
        } else if (block.type === "tool_use" && block.name) {
          log("GENERATOR", `  Tool: ${block.name}`);
          clog.toolCall("GENERATOR", CLAUDE_MODEL, block.name, JSON.stringify(block.input ?? {}).slice(0, 500));
        }
      }
    } else if (msg.type === "result") {
      const result = msg as { session_id?: string };
      sessionId = result.session_id;
      log("GENERATOR", `Sprint ${sprint} build complete (session: ${sessionId?.slice(0, 8)}...)`);
    }
  }

  const durationMs = Date.now() - startMs;
  clog.response("GENERATOR", CLAUDE_MODEL, fullResponse || "(tools only, no text output)", {
    sprint,
    duration_ms: durationMs,
  });

  if (!fullResponse) {
    log("GENERATOR", `Sprint ${sprint} completed (agent used tools only, no text output)`);
  }

  return { response: fullResponse, sessionId };
}
