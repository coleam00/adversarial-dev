import { writeFile, mkdir } from "fs/promises";
import { join } from "path";

type AgentRole = "PLANNER" | "GENERATOR" | "EVALUATOR" | "HARNESS" | "CONTRACT_GEN" | "CONTRACT_EVAL";
type MessageType = "prompt" | "response" | "tool_call" | "tool_result" | "system" | "error";

interface ConversationEntry {
  timestamp: string;
  role: AgentRole;
  model: string;
  type: MessageType;
  content: string;
  metadata?: {
    sprint?: number;
    attempt?: number;
    round?: number;
    toolName?: string;
    duration_ms?: number;
    scores?: Record<string, number>;
  };
}

class ConversationLogger {
  private entries: ConversationEntry[] = [];
  private logDir: string;
  private sessionId: string;
  private startTime: number;

  constructor(logDir: string) {
    this.logDir = logDir;
    this.sessionId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    this.startTime = Date.now();
  }

  log(role: AgentRole, model: string, type: MessageType, content: string, metadata?: ConversationEntry["metadata"]) {
    this.entries.push({
      timestamp: new Date().toISOString(),
      role,
      model,
      type,
      content,
      metadata,
    });
  }

  prompt(role: AgentRole, model: string, content: string, metadata?: ConversationEntry["metadata"]) {
    this.log(role, model, "prompt", content, metadata);
  }

  response(role: AgentRole, model: string, content: string, metadata?: ConversationEntry["metadata"]) {
    this.log(role, model, "response", content, metadata);
  }

  toolCall(role: AgentRole, model: string, toolName: string, input: string) {
    this.log(role, model, "tool_call", input, { toolName });
  }

  toolResult(role: AgentRole, model: string, toolName: string, output: string) {
    this.log(role, model, "tool_result", output, { toolName });
  }

  system(message: string) {
    this.log("HARNESS", "system", "system", message);
  }

  error(role: AgentRole, message: string) {
    this.log(role, "system", "error", message);
  }

  /**
   * Render as a beautiful markdown conversation log.
   * Reads like a chat — who said what, with tool calls collapsed.
   */
  toMarkdown(): string {
    const elapsed = ((Date.now() - this.startTime) / 1000 / 60).toFixed(1);
    const lines: string[] = [];

    lines.push(`# Adversarial Dev Harness — Conversation Log`);
    lines.push(`Session: ${this.sessionId}`);
    lines.push(`Duration: ${elapsed} minutes`);
    lines.push(`Entries: ${this.entries.length}`);
    lines.push(``);
    lines.push(`---`);
    lines.push(``);

    const roleEmoji: Record<string, string> = {
      PLANNER: "📋",
      GENERATOR: "🔨",
      EVALUATOR: "🔍",
      HARNESS: "⚙️",
      CONTRACT_GEN: "📝",
      CONTRACT_EVAL: "✅",
    };

    const typeStyle: Record<string, string> = {
      prompt: "**→ Prompt**",
      response: "**← Response**",
      tool_call: "🔧 Tool Call",
      tool_result: "📤 Tool Result",
      system: "💬 System",
      error: "❌ Error",
    };

    for (const entry of this.entries) {
      const emoji = roleEmoji[entry.role] || "❓";
      const time = entry.timestamp.slice(11, 19);
      const style = typeStyle[entry.type] || entry.type;

      // Header line
      lines.push(`### ${emoji} ${entry.role} (${entry.model}) — ${style}`);
      lines.push(`*${time}*`);

      // Metadata badges
      if (entry.metadata) {
        const badges: string[] = [];
        if (entry.metadata.sprint !== undefined) badges.push(`Sprint ${entry.metadata.sprint}`);
        if (entry.metadata.attempt !== undefined) badges.push(`Attempt ${entry.metadata.attempt}`);
        if (entry.metadata.round !== undefined) badges.push(`Round ${entry.metadata.round}`);
        if (entry.metadata.toolName) badges.push(`Tool: \`${entry.metadata.toolName}\``);
        if (entry.metadata.duration_ms !== undefined) badges.push(`${entry.metadata.duration_ms}ms`);
        if (badges.length > 0) {
          lines.push(`> ${badges.join(" | ")}`);
        }
        if (entry.metadata.scores) {
          lines.push(`> Scores: ${Object.entries(entry.metadata.scores).map(([k, v]) => `${k}=${v}`).join(", ")}`);
        }
      }

      lines.push(``);

      // Content — tool calls get collapsed
      if (entry.type === "tool_call" || entry.type === "tool_result") {
        lines.push(`<details>`);
        lines.push(`<summary>${entry.metadata?.toolName || "tool"} ${entry.type === "tool_call" ? "input" : "output"}</summary>`);
        lines.push(``);
        lines.push("```");
        lines.push(entry.content.slice(0, 2000));
        if (entry.content.length > 2000) lines.push(`... (${entry.content.length} chars total)`);
        lines.push("```");
        lines.push(`</details>`);
      } else if (entry.content.length > 500) {
        // Long content gets a collapsible too
        lines.push(`<details>`);
        lines.push(`<summary>Show full content (${entry.content.length} chars)</summary>`);
        lines.push(``);
        lines.push(entry.content);
        lines.push(`</details>`);
      } else {
        lines.push(entry.content);
      }

      lines.push(``);
      lines.push(`---`);
      lines.push(``);
    }

    return lines.join("\n");
  }

  /**
   * Export as JSONL for programmatic analysis.
   */
  toJsonl(): string {
    if (this.entries.length === 0) return "";
    return this.entries.map(e => JSON.stringify(e)).join("\n") + "\n";
  }

  /**
   * Save both markdown and JSONL to the log directory.
   */
  async save(): Promise<{ mdPath: string; jsonlPath: string }> {
    await mkdir(this.logDir, { recursive: true });

    const mdPath = join(this.logDir, `${this.sessionId}.md`);
    const jsonlPath = join(this.logDir, `${this.sessionId}.jsonl`);

    await writeFile(mdPath, this.toMarkdown(), "utf-8");
    await writeFile(jsonlPath, this.toJsonl(), "utf-8");

    return { mdPath, jsonlPath };
  }

  getEntryCount(): number {
    return this.entries.length;
  }
}

export { ConversationLogger, type ConversationEntry, type AgentRole, type MessageType };
