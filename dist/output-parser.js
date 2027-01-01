/**
 * Output Parser for Freebuff CLI
 *
 * Parses the output from freebuff CLI and extracts:
 * - Text responses
 * - Tool calls
 * - Errors
 * - Status messages
 */
/**
 * Parse freebuff CLI output
 *
 * The CLI output format includes:
 * - ANSI escape codes (colors, cursor movement)
 * - Progress indicators
 * - Markdown-formatted responses
 * - Tool execution messages
 */
export function parseOutput(rawOutput) {
    const results = [];
    // Strip ANSI escape codes
    const cleanOutput = stripAnsi(rawOutput);
    // Split into lines for analysis
    const lines = cleanOutput.split('\n');
    let currentText = '';
    let inCodeBlock = false;
    let codeBlockLang = '';
    for (const line of lines) {
        // Detect code blocks
        const codeBlockMatch = line.match(/^```(\w+)?/);
        if (codeBlockMatch) {
            if (!inCodeBlock) {
                inCodeBlock = true;
                codeBlockLang = codeBlockMatch[1] || '';
                currentText += line + '\n';
            }
            else {
                inCodeBlock = false;
                currentText += line + '\n';
            }
            continue;
        }
        // Detect tool calls (freebuff shows these as [Tool: name] or similar)
        const toolMatch = line.match(/\[(?:Tool|Running):\s*(\w+)\]/);
        if (toolMatch) {
            if (currentText.trim()) {
                results.push({ type: 'text', content: currentText.trim() });
                currentText = '';
            }
            results.push({
                type: 'tool_call',
                content: line,
                toolCalls: [{
                        id: `tool-${Date.now()}`,
                        name: toolMatch[1],
                        arguments: {},
                    }],
            });
            continue;
        }
        // Detect errors
        const errorMatch = line.match(/^(?:Error|ERROR|❌|✗):\s*(.+)/);
        if (errorMatch) {
            if (currentText.trim()) {
                results.push({ type: 'text', content: currentText.trim() });
                currentText = '';
            }
            results.push({ type: 'error', content: errorMatch[1] });
            continue;
        }
        // Detect status messages
        const statusMatch = line.match(/^(?:⏳|🔄|✓|✔|→):\s*(.+)/);
        if (statusMatch) {
            results.push({ type: 'status', content: statusMatch[1] });
            continue;
        }
        // Accumulate regular text
        currentText += line + '\n';
    }
    // Don't forget remaining text
    if (currentText.trim()) {
        results.push({ type: 'text', content: currentText.trim() });
    }
    return results;
}
/**
 * Strip ANSI escape codes from string
 */
export function stripAnsi(str) {
    // eslint-disable-next-line no-control-regex
    const ansiRegex = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
    return str.replace(ansiRegex, '');
}
/**
 * Extract the last assistant response from a conversation
 */
export function extractLastResponse(output) {
    const parsed = parseOutput(output);
    const textParts = parsed.filter(p => p.type === 'text');
    if (textParts.length === 0) {
        return '';
    }
    return textParts[textParts.length - 1].content;
}
/**
 * Detect if output indicates waiting for input
 */
export function isWaitingForInput(output) {
    const cleanOutput = stripAnsi(output);
    // Common patterns indicating input prompt
    const patterns = [
        />\s*$/, // Ends with >
        /\?\s*$/, // Ends with ?
        /:\s*$/, // Ends with :
        /Press.*to/, // "Press X to..."
        /Enter.*:/, // "Enter value:"
        /\[Y\/n\]/, // Yes/No prompt
        /\(y\/n\)/, // Yes/No prompt
    ];
    return patterns.some(p => p.test(cleanOutput.trim()));
}
export default { parseOutput, stripAnsi, extractLastResponse, isWaitingForInput };
//# sourceMappingURL=output-parser.js.map