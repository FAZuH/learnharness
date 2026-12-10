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
billing. LH learns the advertised model set from a cached throwaway ACP
probe session (`src/agent/acp/models.ts`: initialize -> session/new ->
model configOption, async advertisement waited on; the mode set to
`lh-teacher` is fatal to the probe if it fails) and surfaces it on
GET /api/models as `teachingDriverModels` when the configured driver is
ACP; the catalog serves last-good and re-probes in the background, never
spawning per request (5m success TTL, 30s failure TTL; a failed re-probe
retains last-good marked stale). The probe is fully DB-isolated: it
spawns with XDG_DATA/CONFIG/STATE/CACHE + OPENCODE_CONFIG_DIR pointed at
a throwaway root under the ACP session root (removed after each probe),
so probe session rows never land in the user's live OpenCode DB. The
probe data home is seeded with a throwaway 0600 copy of the server's
own OpenCode auth (deleted with the root): measured live, unauthenticated
advertisement is degraded (muse-ember missing), and teaching sessions
already run under that same auth boundary. The composer stats-bar chip binds that surface:
picking a model persists `opencodeAcp.model` in settings and the next
turn pins the ACP session to it (fingerprint restart; a stale pin fails
closed loudly, naming the pin). Pin precedence: `LH_ACP_MODEL` env >
persisted UI pin > OpenCode default — the env pin always wins and the
chip renders disabled in that state. Probe failure is fail-soft:
unavailable surface, pi catalog untouched, turns run on OpenCode's
default selection.
Plugin agent contributions thread instruction text into AGENTS.md; plugin
tools are not bridged under ACP. `pose_question` is always-on (quiz
adjudication), so tool toggles do not filter the bridge. Side-question
entries join the ACP history without the pi side-context budget gate.
Child stderr is drained silently (no production consumer; an undrained
pipe would block the child). The bridge HTTP server binds loopback only.
