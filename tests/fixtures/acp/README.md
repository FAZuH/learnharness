# ACP conformance fixture

`recorded-acp.ndjson` is one scripted OpenCode ACP exchange: `initialize`,
`session/new`, two `session/prompt` turns, `session/cancel`. Each line is
`{"dir":"send"|"recv","msg":{...}}`.

Re-record (requires `opencode acp` on PATH):

```
node scripts/record-acp-fixture.mjs tests/fixtures/acp/recorded-acp.ndjson
```

The recorder uses an isolated `OPENCODE_CONFIG_DIR` and a scratch cwd with a
controlled `AGENTS.md`. It is a manual tool. No test imports or spawns it;
`tests/acp-harness-conformance.test.ts` replays this file through an injected
fake child and correlates agent messages by method plus occurrence, not by the
recorded session id. The harness id is `recorded-acp`, never `opencode`.

The committed recording is scrubbed: session ids, scratch paths, the active
model id and the local model list are neutral placeholders. Scrub a fresh
recording the same way before committing it; the recorder itself still writes
the real values when run manually.
