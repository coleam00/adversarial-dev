import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { readFile } from "fs/promises";
import { join } from "path";
import { PLANNER_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { CLAUDE_MODEL, CLAUDE_MAX_TURNS } from "../shared/config.ts";
import { log, logError } from "../shared/logger.ts";
import type { ConversationLogger } from "../shared/conversation-logger.ts";

export async function runPlanner(userPrompt: string, workDir: string, clog: ConversationLogger): Promise<string> {
  log("PLANNER", `[Claude/${CLAUDE_MODEL}] Starting planning for: "${userPrompt.slice(0, 80)}..."`);

  const fullPrompt = `IMPORTANT: Your working directory is ${workDir}. All files you create (including spec.md) MUST be written inside this directory. Do NOT write files anywhere else.\n\n${userPrompt}`;

  clog.prompt("PLANNER", CLAUDE_MODEL, fullPrompt);

  const options: Options = {
    cwd: workDir,
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    tools: ["Read", "Write"],
    model: CLAUDE_MODEL,
    maxTurns: CLAUDE_MAX_TURNS,
    persistSession: false,
  };

  let fullResponse = "";
  let completed = false;
  const startMs = Date.now();

  for await (const msg of query({ prompt: fullPrompt, options })) {
    if (msg.type === "assistant") {
      const message = msg as { message: { content: Array<{ type: string; text?: string; name?: string; input?: any }> } };
      for (const block of message.message.content) {
        if (block.type === "text" && block.text) {
          fullResponse += block.text;
        } else if (block.type === "tool_use" && block.name) {
          clog.toolCall("PLANNER", CLAUDE_MODEL, block.name, JSON.stringify(block.input ?? {}).slice(0, 500));
        }
      }
    } else if (msg.type === "result") {
      completed = true;
      log("PLANNER", "Planning complete");
    }
  }

  if (!completed) {
    clog.error("PLANNER", "Planner query did not complete");
    logError("PLANNER", "Planner query did not complete");
    throw new Error("Planner failed to produce output");
  }

  if (!fullResponse) {
    try {
      fullResponse = await readFile(join(workDir, "spec.md"), "utf-8");
      log("PLANNER", "Read spec from file written by planner agent");
    } catch {
      clog.error("PLANNER", "No text response and no spec.md on disk");
      logError("PLANNER", "No text response and no spec.md on disk");
      throw new Error("Planner completed but produced no spec");
    }
  }

  const durationMs = Date.now() - startMs;
  clog.response("PLANNER", CLAUDE_MODEL, fullResponse, { duration_ms: durationMs });

  log("PLANNER", "Product specification generated");
  return fullResponse;
}
