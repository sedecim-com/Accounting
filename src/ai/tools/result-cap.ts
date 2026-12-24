/**
 * A tool result longer than this is cut at its end (withResultCap in index.ts,
 * capResult in webhooks/reader-agent.ts): what comes after never reaches the model.
 */
export const MAX_TOOL_RESULT_CHARS = 32000;
