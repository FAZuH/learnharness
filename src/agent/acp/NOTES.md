# ACP teacher notes

## Non-blocking pose and answer delivery

The `pose_question` tool returns an acknowledgement and never blocks. The
learner answer never travels as the MCP tool result. That invariant replaces
the OpenCode 2.3.0 elicitation limit: that version could not bridge an
MCP-server-originated `elicitation/create` call to ACP. The owner chose the
non-elicitation design (2026-11-17).

- The bridged tool stores the graded payload under a `toolCallId` and routes it
  to the owning ACP session through the `_meta` key named by
  `HarnessConfig.correlationMetaKey`. OpenCode's registry entry sets that key
  to `ai.opencode/sessionID`.
- The adapter synthesizes a `quiz` tool call plus a non-error tool-result
  placeholder, so the unchanged dock mounts and the LH record keeps its
  user / assistant(quiz) / toolResult / assistant sequence.
- The answer reaches the harness through the method named by
  `HarnessConfig.steeringMethod` while a turn is running, but only when the
  harness advertises that method. Otherwise the next `session/prompt` carries
  the answer. A steering ack has no content and produces no assistant message.

## Session lifetime

One cached harness process serves one teaching chat. `HarnessConfig.command`
and `HarnessConfig.args` select that process. The LH record stays
authoritative; the session is a cache and may be discarded at any time.
Instructions reach the harness through one of three channels chosen by
`HarnessConfig.instructionChannel` and the harness's advertised capabilities:
file, `systemPrompt`, or prompt text. OpenCode uses the file channel and
rewrites AGENTS.md each turn. A session is released on chat deletion, at turn
end when no question is pending, and on process exit. `start()` failure also
releases it.

## Adding a harness

Add an entry to `harnessRegistry` in `harness-config.ts`. `LH_TEACH_HARNESS`
selects the entry; `opencode` is the default. Capabilities from `initialize`
gate every optional call. The pose MCP bridge uses HTTP when the harness
advertises `mcpCapabilities.http`, else stdio. Stdio config has no `type`
field. The agent spawns the MCP child and posts poses to an authenticated
loopback HTTP callback that LearnHarness owns.

## Boundaries

`LH_TEACH_DRIVER=pi` selects the pi driver. It is an env knob with no settings
UI (owner decision). Mapping OpenCode `configOptions` to LH teaching settings
is a later increment; the composer's OpenCode model label is the agreed minimum.
Child stderr is handled by an optional `onStderr` callback that no production
caller wires; bearer tokens are redacted before it runs.
