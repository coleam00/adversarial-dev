import { describe, test, expect } from "bun:test";
import { ConversationLogger } from "../shared/conversation-logger.ts";
import { existsSync } from "fs";
import { rm } from "fs/promises";
import { join } from "path";

describe("ConversationLogger", () => {
  test("logs entries with correct fields", () => {
    const logger = new ConversationLogger("/tmp/test-logs");
    logger.prompt("GENERATOR", "claude-opus-4-6", "Build the auth module", { sprint: 1 });
    logger.response("GENERATOR", "claude-opus-4-6", "I'll create src/auth.ts...", { sprint: 1 });
    logger.toolCall("GENERATOR", "claude-opus-4-6", "Write", '{"path": "src/auth.ts"}');
    expect(logger.getEntryCount()).toBe(3);
  });

  test("toMarkdown produces readable output", () => {
    const logger = new ConversationLogger("/tmp/test-logs");
    logger.system("Starting harness");
    logger.prompt("PLANNER", "claude-opus-4-6", "Plan the sprints");
    logger.response("PLANNER", "claude-opus-4-6", "Sprint 1: Auth\nSprint 2: API");
    logger.prompt("GENERATOR", "claude-opus-4-6", "Build sprint 1", { sprint: 1, attempt: 1 });
    logger.response("GENERATOR", "claude-opus-4-6", "Created auth module");
    logger.toolCall("GENERATOR", "claude-opus-4-6", "Write", "src/auth.ts contents...");
    logger.prompt("EVALUATOR", "gpt-5.4", "Evaluate sprint 1", { sprint: 1 });
    logger.response("EVALUATOR", "gpt-5.4", '{"passed": false}', { sprint: 1, scores: { auth: 5, quality: 7 } });

    const md = logger.toMarkdown();

    // Structure checks
    expect(md).toContain("# Adversarial Dev Harness");
    expect(md).toContain("PLANNER");
    expect(md).toContain("GENERATOR");
    expect(md).toContain("EVALUATOR");
    expect(md).toContain("claude-opus-4-6");
    expect(md).toContain("gpt-5.4");
    // Tool calls should be in collapsible
    expect(md).toContain("<details>");
    expect(md).toContain("Write");
    // Scores badge
    expect(md).toContain("auth=5");
    expect(md).toContain("quality=7");
    // Sprint/attempt badges
    expect(md).toContain("Sprint 1");
    expect(md).toContain("Attempt 1");
  });

  test("toJsonl produces valid JSONL", () => {
    const logger = new ConversationLogger("/tmp/test-logs");
    logger.system("test");
    logger.prompt("GENERATOR", "opus", "hello");
    logger.error("EVALUATOR", "parse failed");

    const jsonl = logger.toJsonl();
    const lines = jsonl.trim().split("\n");
    expect(lines).toHaveLength(3);

    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(parsed.timestamp).toBeDefined();
      expect(parsed.role).toBeDefined();
      expect(parsed.type).toBeDefined();
      expect(parsed.content).toBeDefined();
    }
  });

  test("save writes files to disk", async () => {
    const testDir = "/tmp/adversarial-test-logs-" + Date.now();
    const logger = new ConversationLogger(testDir);
    logger.system("test save");
    logger.prompt("GENERATOR", "opus", "do the thing");

    const { mdPath, jsonlPath } = await logger.save();

    expect(existsSync(mdPath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(true);

    // Cleanup
    await rm(testDir, { recursive: true });
  });

  test("long content gets collapsed in markdown", () => {
    const logger = new ConversationLogger("/tmp/test-logs");
    const longContent = "x".repeat(600);
    logger.response("GENERATOR", "opus", longContent);

    const md = logger.toMarkdown();
    expect(md).toContain("<details>");
    expect(md).toContain("600 chars");
  });

  test("tool calls show tool name in summary", () => {
    const logger = new ConversationLogger("/tmp/test-logs");
    logger.toolCall("GENERATOR", "opus", "Bash", "ls -la");
    logger.toolResult("GENERATOR", "opus", "Bash", "total 42\n-rw-r--r-- 1 ...");

    const md = logger.toMarkdown();
    expect(md).toContain("Bash input");
    expect(md).toContain("Bash output");
  });

  test("metadata badges render correctly", () => {
    const logger = new ConversationLogger("/tmp/test-logs");
    logger.prompt("CONTRACT_GEN", "opus", "propose contract", { sprint: 2, round: 3 });

    const md = logger.toMarkdown();
    expect(md).toContain("Sprint 2");
    expect(md).toContain("Round 3");
  });
});
