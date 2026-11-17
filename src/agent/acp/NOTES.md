# ACP teacher notes

## Non-blocking pose and answer delivery

`pose_question` returns an acknowledgement and never blocks. OpenCode 2.3.0
cannot bridge an MCP-server-originated `elicitation/create` to ACP, so the
learner answer is never the tool result. The owner chose option 2 (2026-11-17):

- The bridged tool stores the graded payload under a `toolCallId` and routes it
  to the owning ACP session via `_meta["ai.opencode/sessionID"]`.
- The adapter synthesizes a `quiz` tool call plus a non-error tool-result
  placeholder, so the unchanged dock mounts and the LH record keeps its
  user / assistant(quiz) / toolResult / assistant sequence.
- The answer reaches OpenCode through `_session/steering` while a turn is
  running, or through the next `session/prompt` when idle. A steering ack has
  no content and therefore produces no assistant message.
- The learner answer never travels as the MCP tool result.

## Session lifetime

One cached `opencode acp` process serves one teaching chat. The LH record stays
authoritative; AGENTS.md is its cache, re-injected on each turn. A session is
released on chat deletion, at turn end when no question is pending, and on
process exit. `start()` failure also releases it.

## Boundaries

`LH_TEACH_DRIVER=pi` selects the pi driver. It is an env knob with no settings
UI (owner decision). Mapping OpenCode `configOptions` to LH teaching settings
is a later increment; the composer's OpenCode model label is the agreed minimum.
Child stderr is handled by an optional `onStderr` callback that no production
caller wires; bearer tokens are redacted before it runs.
