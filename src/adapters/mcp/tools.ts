// MCP tools from the registry: the tool description and conversion of the execute result to CallToolResult.
// No permission logic here: the list is built from `expose` and `requires` (registry.visibleOps), the rest is execute.
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { AnyOp, ExecResult } from '../../ops/execute.js';
import { getOp, inputJsonSchema, renderOutput, withOwner } from '../../ops/registry.js';
import { errorText } from './errortext.js';

/** `initialize.instructions`: a short memo for the agent. */
export const MCP_INSTRUCTIONS = 'Call start_here once before using other Brain tools.';

/** Tools for MCP: operations the caller can use (executor.advertisedOps). */
export function toolsFor(ops: AnyOp[], owner: string | null): Tool[] {
  return ops.map((op) => ({
    name: op.name,
    title: withOwner(op.summary, owner),
    description: withOwner(op.description, owner),
    inputSchema: inputJsonSchema(op) as Tool['inputSchema'],
    annotations: {
      title: withOwner(op.summary, owner),
      readOnlyHint: op.effect === 'read',
      // An agent write creates a revision and the earlier ones remain; only admin actions are destructive.
      ...(op.effect === 'read' ? {} : { destructiveHint: op.effect === 'admin' }),
      ...(op.effect === 'read' ? { idempotentHint: true } : {}),
      openWorldHint: false,
    },
  }));
}

/**
  * tools/call result: success — `content` with `render(output)` and `structuredContent: output`; the rules of the spaces
  * touched come before both (1.28; `attached_rules` is the first key), so a client that cuts long output keeps them;
  * operation error — `isError: true`, text of errortext.ts and `structuredContent: {error}`.
 */
export function toolResult(res: ExecResult): CallToolResult {
  if (res.ok) {
    const op = getOp(res.op);
    const text = op ? renderOutput(op, res.result) : JSON.stringify(res.result, null, 2);
    const content: CallToolResult['content'] = [...(res.before ?? []), text].map((t) => ({ type: 'text', text: t }));
    // Orientation notes go in a separate text block after the result.
    if (res.notes?.length) content.push({ type: 'text', text: res.notes.join('\n') });
    // 1.14: orientation and Next, each its own block after the existing ones.
    for (const b of res.blocks ?? []) content.push({ type: 'text', text: b });
    return { content, structuredContent: { ...(res.attached ? { attached_rules: res.attached } : {}), ...(res.result as Record<string, unknown>) } };
  }
  const e = res.error;
  return { content: [{ type: 'text', text: errorText(e) }], structuredContent: { error: e }, isError: true };
}
