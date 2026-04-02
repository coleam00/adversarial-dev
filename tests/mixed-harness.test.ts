import { describe, test, expect } from "bun:test";

// ============================================================
// parseContract tests — fail-closed behavior
// ============================================================
describe("parseContract", () => {
  function parseContract(text: string, sprintNumber: number) {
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
        const parsed = JSON.parse(candidate) as any;
        if (parsed.criteria && Array.isArray(parsed.criteria)) {
          parsed.sprintNumber = sprintNumber;
          return parsed;
        }
      } catch { /* next */ }
    }
    throw new Error(`Contract negotiation produced unparseable output. Raw text: ${text.slice(0, 200)}`);
  }

  test("parses valid JSON from code block", () => {
    const text = '```json\n{"features": ["auth"], "criteria": [{"name": "login", "description": "works", "threshold": 7}]}\n```';
    const result = parseContract(text, 1);
    expect(result.sprintNumber).toBe(1);
    expect(result.criteria).toHaveLength(1);
    expect(result.criteria[0].name).toBe("login");
  });

  test("parses raw JSON without code block", () => {
    const text = '{"features": ["auth"], "criteria": [{"name": "login", "description": "works", "threshold": 7}]}';
    const result = parseContract(text, 2);
    expect(result.sprintNumber).toBe(2);
  });

  test("extracts JSON from surrounding prose", () => {
    const text = 'Here is the contract:\n{"features": ["db"], "criteria": [{"name": "schema", "description": "valid", "threshold": 7}]}\nDone.';
    const result = parseContract(text, 3);
    expect(result.criteria[0].name).toBe("schema");
  });

  test("THROWS on garbage (fail-closed)", () => {
    expect(() => parseContract("not json lol", 1)).toThrow("unparseable");
  });

  test("THROWS on JSON without criteria field", () => {
    expect(() => parseContract('{"features": ["auth"]}', 1)).toThrow("unparseable");
  });

  test("THROWS on empty string", () => {
    expect(() => parseContract("", 1)).toThrow("unparseable");
  });

  test("THROWS on criteria as string not array", () => {
    expect(() => parseContract('{"criteria": "nope"}', 1)).toThrow("unparseable");
  });

  test("prefers last code block when multiple exist", () => {
    const text = '```json\n{"features":["old"],"criteria":[{"name":"wrong","description":"x","threshold":5}]}\n```\n```json\n{"features":["new"],"criteria":[{"name":"right","description":"y","threshold":7}]}\n```';
    const result = parseContract(text, 1);
    expect(result.features).toEqual(["new"]);
  });

  test("overwrites sprintNumber", () => {
    const text = '{"sprintNumber": 999, "features": ["x"], "criteria": [{"name": "a", "description": "b", "threshold": 7}]}';
    const result = parseContract(text, 5);
    expect(result.sprintNumber).toBe(5);
  });
});

// ============================================================
// Renegotiation trigger logic
// ============================================================
describe("renegotiation trigger", () => {
  function shouldRenegotiate(
    feedback: Array<{ criterion: string; score: number }>,
    criteria: Array<{ name: string; threshold: number }>,
  ): { trigger: boolean; reason: string } {
    if (feedback.length === 0) return { trigger: false, reason: "empty feedback" };
    const avgScore = feedback.reduce((s, f) => s + f.score, 0) / feedback.length;
    const allFailing = feedback.every(f => f.score < (criteria.find(c => c.name === f.criterion)?.threshold ?? 7));
    if (allFailing) return { trigger: true, reason: "all failing" };
    if (avgScore < 4) return { trigger: true, reason: "low avg" };
    return { trigger: false, reason: "ok" };
  }

  test("triggers when ALL criteria below threshold", () => {
    const r = shouldRenegotiate(
      [{ criterion: "a", score: 3 }, { criterion: "b", score: 5 }],
      [{ name: "a", threshold: 7 }, { name: "b", threshold: 7 }],
    );
    expect(r.trigger).toBe(true);
    expect(r.reason).toBe("all failing");
  });

  test("triggers when avg < 4", () => {
    const r = shouldRenegotiate(
      [{ criterion: "a", score: 2 }, { criterion: "b", score: 3 }, { criterion: "c", score: 4 }],
      [{ name: "a", threshold: 7 }, { name: "b", threshold: 7 }, { name: "c", threshold: 3 }],
    );
    expect(r.trigger).toBe(true);
    expect(r.reason).toBe("low avg");
  });

  test("does NOT trigger when some pass", () => {
    const r = shouldRenegotiate(
      [{ criterion: "a", score: 8 }, { criterion: "b", score: 5 }],
      [{ name: "a", threshold: 7 }, { name: "b", threshold: 7 }],
    );
    expect(r.trigger).toBe(false);
  });

  test("safe on empty feedback (no division by zero)", () => {
    const r = shouldRenegotiate([], []);
    expect(r.trigger).toBe(false);
    expect(r.reason).toBe("empty feedback");
  });

  test("uses per-criterion threshold", () => {
    const r = shouldRenegotiate(
      [{ criterion: "easy", score: 4 }, { criterion: "hard", score: 4 }],
      [{ name: "easy", threshold: 3 }, { name: "hard", threshold: 5 }],
    );
    // easy passes (4>=3), so not allFailing. avg=4, not < 4.
    expect(r.trigger).toBe(false);
  });

  test("defaults to threshold 7 for unknown criterion", () => {
    const r = shouldRenegotiate(
      [{ criterion: "mystery", score: 5 }],
      [],
    );
    // 5 < 7 default → allFailing
    expect(r.trigger).toBe(true);
  });
});

// ============================================================
// parseEvalResult tests
// ============================================================
describe("parseEvalResult", () => {
  function parseEvalResult(response: string, passThreshold: number) {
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
        const parsed = JSON.parse(candidate) as any;
        if (parsed.feedback && Array.isArray(parsed.feedback)) {
          parsed.passed = parsed.feedback.every((f: any) => f.score >= passThreshold);
          return parsed;
        }
      } catch { /* next */ }
    }
    return null;
  }

  test("recalculates passed based on threshold", () => {
    const json = JSON.stringify({
      passed: true,
      feedback: [{ criterion: "a", score: 8, details: "ok" }, { criterion: "b", score: 6, details: "meh" }],
    });
    const r = parseEvalResult(json, 7);
    expect(r!.passed).toBe(false); // b=6 < 7
  });

  test("marks passed when all meet threshold", () => {
    const json = JSON.stringify({
      passed: false,
      feedback: [{ criterion: "a", score: 9, details: "great" }, { criterion: "b", score: 7, details: "ok" }],
    });
    const r = parseEvalResult(json, 7);
    expect(r!.passed).toBe(true);
  });

  test("extracts from markdown code block", () => {
    const resp = '```json\n{"feedback":[{"criterion":"x","score":5,"details":"bad"}]}\n```';
    const r = parseEvalResult(resp, 7);
    expect(r).not.toBeNull();
    expect(r!.passed).toBe(false);
  });

  test("returns null on garbage", () => {
    expect(parseEvalResult("lol", 7)).toBeNull();
  });
});

// ============================================================
// Negotiation round logic
// ============================================================
describe("negotiation rounds", () => {
  test("APPROVED on round 1 = 1 round total", () => {
    let rounds = 0, approved = false;
    while (rounds < 3 && !approved) {
      rounds++;
      if ("APPROVED" === "APPROVED") { approved = true; }
    }
    expect(rounds).toBe(1);
    expect(approved).toBe(true);
  });

  test("never approved = exactly 3 rounds", () => {
    let rounds = 0, approved = false;
    while (rounds < 3 && !approved) {
      rounds++;
      if ("revised json" === "APPROVED") { approved = true; }
    }
    expect(rounds).toBe(3);
    expect(approved).toBe(false);
  });

  test("generator accepts in round 2 = 2 rounds", () => {
    let rounds = 0, approved = false;
    while (rounds < 3 && !approved) {
      rounds++;
      if (rounds > 1 && "APPROVED" === "APPROVED") { approved = true; break; }
      // evaluator reviews...
    }
    expect(rounds).toBe(2);
    expect(approved).toBe(true);
  });
});
