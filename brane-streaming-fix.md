## Task: Wire SSE Streaming into brane-code's Codex Proxy

brane-code is a fork of Claude Code that routes API calls to OpenAI's Codex/GPT-5.4 backend. The REPL works and first message round-trip works, but second+ messages hang because the response is buffered instead of streamed.

### The Bug

`src/providers/openai/index.ts` function `sendToCodex()` at line 79 does:
```typescript
const body = await resp.text()  // BUFFERS ENTIRE SSE RESPONSE
```

This needs to become a streaming SSE parser that reads `resp.body` as a ReadableStream and yields Anthropic-shaped stream events (`message_start`, `content_block_delta`, `message_stop`) as SSE chunks arrive from the Codex API.

### What the Codex API Returns (SSE format)

POST to `https://chatgpt.com/backend-api/codex/responses` with `stream: true` returns SSE lines:
- `data: {"type": "response.output_text.delta", "delta": "chunk of text"}`
- `data: {"type": "response.completed", "response": {"output_text": "full text"}}`
- `data: [DONE]`

### What queryModel Expects (Anthropic stream events)

`src/services/api/claude.ts` at line 1991 does `for await (const part of stream)` where each `part` is a `BetaRawMessageStreamEvent`:
- `{type: 'message_start', message: {id, model, role, usage}}`
- `{type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}}`
- `{type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: 'chunk'}}`
- `{type: 'content_block_stop', index: 0}`
- `{type: 'message_delta', delta: {stop_reason: 'end_turn'}, usage: {output_tokens: N}}`
- `{type: 'message_stop'}`

### Implementation Plan

1. Create `src/providers/openai/stream.ts` (~120 lines) — SSE parser that yields Anthropic-shaped events
2. Wire into `src/services/api/claude.ts` at the OpenAI intercept point (~line 1820) — replace the `sendToCodex()` call with `streamFromCodex()` that yields into the existing stream processing loop
3. Remove the dead code: the `sendToCodex()` call in claude.ts that passes phantom `apiKey`/`accountId` params
4. Remove the redundant JS Proxy intercept in `src/services/api/client.ts` if the queryModel-level intercept handles everything
5. Test: verify multi-turn conversation works, tokens stream in real-time, second message doesn't hang

### Reference: Nightfox streaming (READ ONLY — do not modify)

Nightfox at `/home/player3vsgpt/Desktop/Projects/nightfox/src/providers/openai-provider.ts` lines 330-390 already handles OpenAI streaming:
- Uses `@openai/agents` SDK `run()` with `stream: true`
- Iterates with `for await (const event of streamed)`
- Event type `raw_model_stream_event` with `event.data.type === 'output_text_delta'` and `event.data.delta` for text chunks
- Lines 687-714: `handleStreamEvent()` extracts text deltas

### Key Files in This Repo

- `src/providers/openai/index.ts` — current sendToCodex() that needs streaming
- `src/providers/openai/auth.ts` — OAuth token management (getValidToken)
- `src/services/api/claude.ts` — queryModel() stream consumer (~line 1820-2060)
- `src/services/api/client.ts` — JS Proxy intercept (~line 101-151)
- `src/main.tsx` — BRANE_OPENAI_MODE fast-path (~line 2250)

### Tech Stack

- TypeScript, Bun runtime
- No new dependencies — use native fetch + ReadableStream
- Keep Anthropic SDK types as internal wire format

### What NOT To Do

- Do NOT modify Nightfox files — read-only reference
- Do NOT add `@openai/agents` as a dependency
- Do NOT change the Anthropic SDK type system
- Do NOT touch auth logic — OAuth refresh already works
