# external-loop, server side

- `turn-driver.ts` holds the `pi | external` seam. `externalTurnDriver` prepends
  the write-ahead prefix so the settle slice (`baseCount`) keeps working, exactly
  as the ACP adapter did. The composition lives in `startExternalTeachingTurn`.
- `acp-session.ts` owns the harness registry, the trimmed NDJSON client, the
  per-chat ACP session cache, and the D5 channel order: `file` for OpenCode,
  `systemPrompt` only when the agent advertises it, `promptText` otherwise.
- Cold path (D3): a missing or dead session is not an error. A new session is
  created at the LH-chosen cwd under `LH_EXTERNAL_SESSION_ROOT` and the full
  prior context is injected once, through the same channel the session uses.
  There is no ACP compaction request (D7).
- Warm path: no ACP call at all. The turn is carried entirely by the MCP event
  payload, and `session/cancel` stays best effort on abort.
- One bridge per process (`createExternalLoopBridge`), one handler set, routed by
  `chatId` + `turnId`. Concurrent chats never clobber each other's handlers.
- A turn emits exactly one wake event: `lh.turn_request` for a learner message,
  `lh.learner_answer` for a graded answer. Emitting both would double-wake a
  harness that auto-subscribes to every type (D9).
- `view-adapter.ts` persists only the harness's assistant text plus the quiz the
  harness posed. The LH record owns the user turn and the question result; user
  and tool-result messages reported by the harness are dropped (D4). The
  placeholder quiz result is filtered by `persistTurn` as usual.
- `promptText` cold injection is a real `session/prompt`, so the harness runs one
  throwaway model turn before the wake event. The spec's cold-path diagram asks
  for exactly this; `systemPrompt` and `file` avoid it where supported.
- `report_usage` gives a single token count and a cost, not an input/output
  split. The whole count lands in `outputTokens`; the cost rides the assistant
  envelope. `LH_EXTERNAL_TURN_TIMEOUT_MS` bounds a harness that never completes.
