/**
 * Output Parser for Freebuff CLI
 *
 * Parses the output from freebuff CLI and extracts:
 * - Text responses
 * - Tool calls
 * - Errors
 * - Status messages
 */
export interface ParsedOutput {
    type: 'text' | 'tool_call' | 'error' | 'status' | 'unknown';
    content: string;
    toolCalls?: ToolCall[];
    metadata?: Record<string, unknown>;
}
export interface ToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
}
/**
 * Parse freebuff CLI output
 *
 * The CLI output format includes:
 * - ANSI escape codes (colors, cursor movement)
 * - Progress indicators
 * - Markdown-formatted responses
 * - Tool execution messages
 */
export declare function parseOutput(rawOutput: string): ParsedOutput[];
/**
 * Strip ANSI escape codes from string
 */
export declare function stripAnsi(str: string): string;
/**
 * Extract the last assistant response from a conversation
 */
export declare function extractLastResponse(output: string): string;
/**
 * Detect if output indicates waiting for input
 */
export declare function isWaitingForInput(output: string): boolean;
declare const _default: {
    parseOutput: typeof parseOutput;
    stripAnsi: typeof stripAnsi;
    extractLastResponse: typeof extractLastResponse;
    isWaitingForInput: typeof isWaitingForInput;
};
export default _default;
//# sourceMappingURL=output-parser.d.ts.map