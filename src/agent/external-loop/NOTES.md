# External loop notes

The loop belongs to an external harness; LearnHarness keeps the record.
`contract.ts` is the shared wire contract: events `lh.turn_request`,
`lh.learner_answer`, `lh.cancel`; tools `pose_question`, `record_turn`,
`report_usage`, `turn_complete`, `get_history`. Every event and tool call
carries `chatId` and `turnId`.

The bridge is a stateful Streamable HTTP MCP server on `127.0.0.1` at an
ephemeral port, path `/mcp`, bearer-token auth, one transport session. A
transport session auto-subscribes to every event type on initialize (D9).
The draft requests `events/list`, `events/subscribe` (`{ name }` or
`{ names }`), and `events/unsubscribe` are served from a raw fallback
handler; `events/list` answers `{ events: [{ name }] }` for the three
contract events. An explicit subscribe narrows an auto-subscribed session.

`emit()` sends `notifications/events/event` with the draft shape
`{ eventId, name, timestamp, data }`, plus
`_meta["io.modelcontextprotocol/subscriptionId"]` when a subscription id is
known. With no session connected the event is queued (bounded, oldest
dropped) and replayed once to the first session after `initialized`, on a
short delay: the transport drops notifications until the client opens its
standalone SSE stream. Not implemented: `events/stream`,
`subscriptions/listen`, and the stdio transport.

`projectTeachingState` is a deterministic text projection: the newest
graded answer supplies the plan node, the last eight graded answers are
listed, mastery is a plain ratio. `historyCursor` is the record id of the
oldest message still inside the recent window. Pedagogy lives in the
server-side prompt, not in `instructions.ts`.
