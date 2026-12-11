import { planTreeToText, serializeForSummary } from "../../core/compaction.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import type { PlanTree } from "../../core/contracts/plan.ts";
import { composeInstructions } from "../teacher-agent.ts";

// Segments the ACP driver cannot honor: the jobs/demo/image
// doctrines and the learner-filesystem doctrine promise tools the bridge
// does not ship. Pi composes them; ACP turns exclude them.
const ACP_EXCLUDED_SEGMENTS = ["shared/30-learner-files.md", "teacher/40-jobs.md", "teacher/50-demos.md", "teacher/55-images.md"] as const;

// ACP-only clause rewrites: a retained sentence may still route the teacher to
// a tool this driver does not ship. Rewrite the sentence, never fork the
// segment file (pi composition keeps the source text).
const ACP_CLAUSE_REWRITES: Array<[RegExp, string]> = [
	[/where your picture of the field is less than clear, dispatch research to check it: planning is the natural moment for verification, and a clear picture of the ideas is what the lesson stands on\./,
		"where your picture of the field is less than clear, verify the specific claim with web_search or web_fetch before you plan around it: planning is the natural moment for verification, and a clear picture of the ideas is what the lesson stands on."],
];
function acpRewriteClauses(text: string): string {
	return ACP_CLAUSE_REWRITES.reduce((acc, [pattern, to]) => acc.replace(pattern, to), text);
}

// Honest tool inventory for ACP turns (the remaining prose may still mention
// unbridged tools; this note is the authoritative correction).
const ACP_TOOLS_NOTE = "## Tools in this session\n\nYou have pose_question (ask the learner), web_search, web_fetch and plan_init. Nothing else: no shell, file, demo, research-job, graph or subagent tools. Do not promise or attempt them.";

export interface HistorySource {
	messages: readonly LhMessage[];
	tree?: PlanTree;
	kind?: string;
}

/**
 * Pre-compacted history string. The plan calls for
 * serializeForSummary + planTreeToText + buildCompactionPrompt; the latter is
 * a summarizer INSTRUCTION, not a history payload, so using it verbatim here
 * would feed the teacher a prompt about how to summarize instead of the
 * transcript. We keep its section discipline (learner understanding, arc,
 * plan tree, current moment) with the serialized transcript as the body.
 * Compaction scheduling stays the workflow's job; this slice only formats.
 */
export function buildHistoryBlock(source: HistorySource): string {
	const transcript = serializeForSummary(source.messages).trim();
	const tree = planTreeToText(source.tree, source.messages);
	const parts = [
		"## Prior session history (compacted by the workflow)",
		transcript.length > 0 ? transcript : "(no prior turns)",
		"",
		"## Plan dependency tree",
		tree ?? "No plan tree exists in this session.",
	];
	return parts.join("\n");
}

const POSE_CONTRACT = `## The pose_question tool (your only way to ask the learner something)

Call \`tools["lh-teacher-bridge"].pose_question\` with a FULL graded question:
- question: the question text
- options: 2+ objects {label, value}
- correctAnswer: the value of the correct option
- explanation: revealed after the learner answers
- type: "predict" | "check"
- nodeId: short stable slug for the topic

Immediately after the call, END YOUR TURN. Never answer your own question. The learner answers in the app; their answer arrives in your next turn.

## Teaching loop

1. Read the compacted history and the current step below.
2. Teach the next reasoning step concisely in text (or pose a prediction question first).
3. When a check is due, call pose_question exactly ONCE and stop.
4. On the next turn, grade the learner's committed answer honestly, then continue or pose the next question.`;

/**
 * Root AGENTS.md for the per-chat ACP cwd. Rewritten between turns with a
 * refreshed compacted prefix and a new "current step" section so OpenCode's
 * upward-discovery instruction update delivers it before the next request
 * (D2). This file is a projected cache of the authoritative LH record, not a
 * second source of truth; the pedagogy prompt comes from the same
 * composeInstructions source as the pi teacher.
 */
export function composeAgentsMd(opts: {
	history: string;
	step: string;
	enabledSegmentKeys?: Record<string, boolean>;
	/** Plugin instruction contributions (prompt text only; plugin tools are
	 *  not bridged under ACP — see NOTES.md). Mirrors the pi seam. */
	pluginInstructions?: readonly string[];
}): string {
	return [
		"# LearnHarness teacher session",
		"",
		acpRewriteClauses(composeInstructions("teacher", opts.enabledSegmentKeys, ACP_EXCLUDED_SEGMENTS)),
		"",
		ACP_TOOLS_NOTE,
		...(opts.pluginInstructions?.length ? ["", ...opts.pluginInstructions] : []),
		"",
		POSE_CONTRACT,
		"",
		"## Session history supplied by the workflow (authoritative)",
		opts.history,
		"",
		"## Current step (updated by the workflow before each prompt)",
		opts.step.trim(),
	].join("\n");
}

/**
 * ACP permissions are allow-by-default: only the six named actions are
 * denied (shell, edit, subagent, webfetch, websearch, skill), so the declared
 * bridge tools stay callable. Keep denies targeted.
 * A blanket `action: "*" effect: deny` also removes MCP tools (spike C).
 */
export const RESTRICTED_AGENT_MD = `---
description: Restricted teaching agent for the LearnHarness PoC
mode: primary
permissions:
  - action: shell
    resource: "*"
    effect: deny
  - action: edit
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
  - action: webfetch
    resource: "*"
    effect: deny
  - action: websearch
    resource: "*"
    effect: deny
  - action: skill
    resource: "*"
    effect: deny
---

You are the LearnHarness teacher. Follow the root AGENTS.md exactly. Use only the lh-teacher-bridge tools (pose_question, web_search, web_fetch, plan_init) and nothing else. Never run shell commands, edit files, fetch the web directly, or spawn subagents.`;
