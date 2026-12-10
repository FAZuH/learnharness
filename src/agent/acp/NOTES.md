# ACP teacher notes

## Non-blocking pose and answer delivery

`pose_question` returns an acknowledgement and never blocks. OpenCode
(verified 2.4.6, the binary floor) cannot bridge an MCP-server-originated
`elicitation/create` to ACP, so the learner answer is never the tool result.
Flow (owner option 2, 2026-11-17; pending store deleted in attempt 5 — the
graded payload rides the routed pose call, the record is authoritative):

- The bridged tool routes the graded payload straight to the owning ACP
  session via `_meta["ai.opencode/sessionID"]` (nothing is stored pending;
  an unrouted pose fails loudly instead of acking into the void).
- The adapter synthesizes a `quiz` tool call plus a non-error tool-result
  placeholder, so the unchanged dock mounts; the placeholder is filtered at
  persist, so the record keeps user / assistant(quiz) / assistant.
- The answer reaches OpenCode through `_session/steering` while a turn is
  running, or through the next `session/prompt` when idle. A steering ack has
  no content and therefore produces no assistant message.
- The learner answer never travels as the MCP tool result.

## Session lifetime

One cached `opencode acp` process serves one teaching chat. The LH record stays
authoritative; AGENTS.md is its cache, re-injected on each turn. A session is
released on chat deletion, at turn end when no question is pending, and on
process exit. `start()` failure also releases it. The cache is bounded
(4 sessions, 10-minute idle TTL, busy sessions never evicted) and a
configuration fingerprint change (binary, version, model pin) cold-restarts
the kept session; the acp-turn reuse path consults the fingerprint on every
turn before prompting a kept session. A prompt that dies mid-flight
(child exit) replays once on a fresh session+adapter in the same turn;
a bridge-unreachable failure is NOT replayed (same process-global bridge
would fail again) and fails the turn loudly. Prompts carry a deadline
(LH_ACP_PROMPT_TIMEOUT_MS, default 10 minutes).

## Boundaries

The ACP driver is opt-in: the `opencodeAcp.enabled` setting (Providers →
External CLI panel, `OpenCode (ACP)`) or `LH_TEACH_DRIVER=acp` enables it;
`LH_TEACH_DRIVER=pi` always wins. Unset everywhere means pi. When enabled
but no qualifying opencode binary (>= 2.4.6) exists, turns fail closed with
an actionable error. Model ownership: OpenCode owns the teaching model, its auth, and its
billing. LH resolves ONE OpenCode service (attempt 13, see service.ts):
the Advanced settings override (opencodeAcp.http: base URL, username,
password, location directory, timeout) always wins; otherwise discovery
reads the CLI service registry <configHome>/opencode/service.json
({port, password} as written by `opencode serve --service`) and dials
loopback at that port; otherwise no service. LearnHarness NEVER spawns
`opencode serve`. The picker list comes from GET /api/model against the
resolved service (Basic auth, stable LH-owned location directory —
wrong directory returns empty), settled-snapshot semantics via the
existing peek cache (5m success TTL, 30s failure TTL, last-good held
marked stale, pending distinguished). Entries are tier-qualified
providerID/id join keys, filtered to enabled non-deprecated chat
models; cost is deliberately null ("Unpriced") — OpenCode catalog
pricing is not LH pi pricing and OpenCode owns billing, so $-figures
from it would mislead. Base URL policy (attempt 14, conscious decision): trusted-remote. Any
valid http(s) override URL is accepted — the owner intent is to point
LH at ANY OpenCode service (desktop, isolated, remote); credentials go
only to the exact configured origin via Basic auth, invalid URLs are
rejected loudly at PUT (never silent discovery fallthrough), and
locationDirectory must stay inside the ACP session root (PUT 400 +
resolution ignores escapes; never mkdirs outside).

Named services (attempt 15; credential lifecycle hardened attempt 16):
the single override became a list. settings.opencodeAcp.services[]
holds entries {id, name, baseUrl, username?, locationDirectory?,
timeoutMs?} and activeServiceId picks one (null = auto-discovered
desktop service, shown in UI as a selectable read-only pseudo-entry
that cannot be edited or removed). Resolution precedence: active
entry > legacy http > discovery (<configHome>/opencode/service.json)
> none. A legacy attempt-13/14 http override migrates on read/write
to services[0] with id legacy-override, name "Override", active; the
migration MOVES the credential (attempt 16): the legacy auth key is
consumed into the per-id key OPENCODE_ACP_SERVICE_PASSWORD_<ID> and
deleted, so an explicit clear can never resurrect from a stale copy.
After migration the legacy-override entry is canonical — legacy http
writes deterministically TARGET it (same fields + credential, option
1b), http:null removes the entry and both credential keys, and
http.password:null clears its credential; a PUT mixing services[] and
http is a loud 400. PUTs are atomic: every validation (activeServiceId
membership, location containment, id rules) runs before any auth-store
mutation, so a rejected PUT leaves the auth store byte-identical.
Service ids that collide after auth-key normalization (case/separator
folding, e.g. svc-a vs svc_a) are rejected at PUT (400 naming the
pair); hand-edited stored lists collapse first-wins at read. The
reserved pseudo id __discovered__ is rejected as a real service id
and dropped from stored lists. Per-service passwords live only in
the auth store (write-only; GET echoes passwordSet). The status
route reports a per-service probe summary (password-free) and
switching the active service invalidates the models cache. Teaching
turns still run via the local opencode acp binary; services govern
the model list only.

Pin-time validation in teacher-session against
the live ACP session advertisement remains the authority (a stale or
unadvertised pin fails closed loudly, naming the pin). Pin precedence:
LH_ACP_MODEL env > persisted UI pin > OpenCode default.

Transport blocker (attempt 13 spike): ACP-over-WebSocket at /acp does
NOT exist on opencode 2.4.6 (upstream PR #33220 not in this build; every
candidate path returns the SPA shell, never 101; no acp-websocket
command). Teaching therefore still runs on the stdio `opencode acp`
spawn as an EXPLICIT fallback — the only spawn LH performs (never
serve). When a WS-capable build is available, transport moves to the
resolved service /acp behind the same AcpClient semantics; until then,
service resolution governs the picker/status surfaces and stdio
teaching is independent of whether a service is running.

Plugin agent contributions thread instruction text into AGENTS.md; plugin
tools are not bridged under ACP. `pose_question` is always-on (quiz
adjudication), so tool toggles do not filter the bridge. Side-question
entries join the ACP history without the pi side-context budget gate.
Child stderr is drained silently (no production consumer; an undrained
pipe would block the child). The bridge HTTP server binds loopback only.
