import type { HarnessConfig } from "./types.ts";

export const DEFAULT_CONFIG: Omit<HarnessConfig, "userPrompt" | "workDir"> = {
  maxSprints: 10,
  maxRetriesPerSprint: 3,
  passThreshold: 7,
};

export const CLAUDE_MODEL = "claude-opus-4-6";
export const CODEX_MODEL = "gpt-5.4";

export const CLAUDE_MAX_TURNS = 50;
export const CODEX_NETWORK_ACCESS = true;

export const GEMINI_MODEL = "gemini-3.1-pro-preview";
export const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "";
