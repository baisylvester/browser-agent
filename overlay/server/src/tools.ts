import type Anthropic from '@anthropic-ai/sdk';
import type { ToolName } from '../../shared/protocol.ts';

type Tool = Anthropic.Beta.BetaTool & { name: ToolName };

const ref = { type: 'string', description: 'Element ref from the latest read_page, e.g. "e12".' } as const;
const irreversible = {
  type: 'boolean',
  description:
    'true if this action submits, sends, posts, pays, books, deletes or otherwise commits something the user cannot easily undo.',
} as const;

function tool(name: ToolName, description: string, properties: Record<string, unknown>, required: string[]): Tool {
  return {
    name,
    description,
    strict: true,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export const TOOLS: Tool[] = [
  tool('read_page',
    'Read the current page: URL, title, visible text and a numbered list of interactive elements. Call it before acting and again after the page changes; refs from older reads may be stale.',
    {}, []),
  tool('navigate', 'Open a URL in the current tab. Returns the new page, as read_page does.',
    { url: { type: 'string' } }, ['url']),
  tool('click', 'Click an element.', { ref, irreversible }, ['ref', 'irreversible']),
  tool('type_text',
    'Type into a text field or editor. Replaces the existing value unless clear is false. Password, card and one-time-code fields are refused.',
    { ref, text: { type: 'string' }, clear: { type: 'boolean' } }, ['ref', 'text', 'clear']),
  tool('select_option', 'Choose an option in a native <select> by its visible text or value.',
    { ref, option: { type: 'string' } }, ['ref', 'option']),
  tool('press_key', 'Press a key (Enter, Tab, Escape, ArrowDown...) on an element, or on the focused element if ref is empty.',
    { key: { type: 'string' }, ref: { type: 'string', description: 'Element ref, or "" for the focused element.' }, irreversible },
    ['key', 'ref', 'irreversible']),
  tool('scroll', 'Scroll the page up or down, or scroll an element into view.',
    { direction: { type: 'string', enum: ['up', 'down'] }, ref: { type: 'string', description: 'Element ref, or "" to scroll the page.' } },
    ['direction', 'ref']),
  tool('wait', 'Wait for the page to finish loading or animating.',
    { seconds: { type: 'number', description: '1 to 10.' } }, ['seconds']),
  tool('upload_file', 'Attach a document explicitly selected by the user in the overlay. Always requires approval before bytes leave the device; the website may upload immediately. Read the page afterward to verify acceptance.',
    { ref, file_id: { type: 'string', description: 'An id from the user-selected attachment metadata.' } }, ['ref', 'file_id']),
];

const RISKY_LABEL =
  /\b(submit|send|pay|buy|purchase|order|checkout|check out|confirm|delete|remove|post|publish|transfer|sign up|register|book|subscribe|apply|unsubscribe|cancel (?:my )?(?:account|subscription))\b/i;

/**
 * Decides whether a tool call needs the user's OK before it runs.
 * Two signals: the model's own `irreversible` flag, and the label of the element in the
 * latest snapshot, so a missing flag cannot slip a "Place order" click through.
 */
export function confirmationSummary(
  name: string,
  input: Record<string, unknown>,
  elementLines: Map<string, string>,
): string | null {
  if (name === 'upload_file') return `Attach file ${String(input.file_id)} to ${elementLines.get(String(input.ref)) ?? input.ref}`;
  if (name !== 'click' && name !== 'press_key') return null;
  const line = typeof input.ref === 'string' ? elementLines.get(input.ref) : undefined;
  const flagged = input.irreversible === true;
  const riskyClick = name === 'click' && line !== undefined && RISKY_LABEL.test(line);
  const maySubmit = name === 'press_key' && /^(enter|return)$/i.test(String(input.key));
  if (!flagged && !riskyClick && !maySubmit) return null;
  if (name === 'click') return `Click ${line ?? input.ref}`;
  return `Press ${String(input.key)}${line ? ` on ${line}` : ''}`;
}

/** Index "[e12] button "Submit"" lines from a read_page result, for the policy above. */
export function indexElements(snapshotText: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of snapshotText.split('\n')) {
    const m = /^\[(e\d+)\]\s(.*)$/.exec(line);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}
