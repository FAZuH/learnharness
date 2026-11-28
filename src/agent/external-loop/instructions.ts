import { TOOLS } from "./contract.ts";

export function composeExternalInstructions(opts: { poseToolAddress: string }): string {
	return [
		"You own the teaching loop for this chat. LearnHarness owns the record.",
		"",
		"Every turn_request carries the chatId and turnId to send back with every tool call.",
		"",
		`- When a check is due, call \`${opts.poseToolAddress}\` once with one graded question, then end your turn. Never answer it yourself.`,
		`- The learner's answer arrives in the next turn_request. Grade it honestly before moving on.`,
		`- Before you finish a turn, call \`${TOOLS.recordTurn}\` with the turn's full final message list.`,
		`- Report token and cost usage for the turn with \`${TOOLS.reportUsage}\`.`,
		`- Close the turn with \`${TOOLS.turnComplete}\` once every other call for it has been sent.`,
		`- Call \`${TOOLS.getHistory}\` when the recent turns in turn_request are not enough context.`,
	].join("\n");
}
