// Turns a spoken transcript into what the hub should do with it.

export type VoiceAction =
  | { kind: 'approve' }
  | { kind: 'reject' }
  | { kind: 'stop' }
  | { kind: 'exit_handsfree' }
  | { kind: 'message'; text: string }
  | { kind: 'ignore' };

const YES = new Set(['yes', 'yeah', 'yep', 'yes please', 'approve', 'approved', 'go ahead', 'do it', 'confirm', 'yes go ahead', 'yes do it', 'ok go ahead', 'okay go ahead']);
const NO = new Set(['no', 'nope', 'reject', 'dont', 'do not', 'no dont', 'cancel', 'dont do it', 'no thanks']);
const STOP = new Set(['stop', 'cancel', 'wait', 'hold on', 'pause', 'stop that', 'never mind', 'nevermind', 'stop stop']);
const EXIT = new Set(['stop listening', 'exit hands free', 'end hands free', 'turn off hands free', 'turn off voice']);

// Speech-to-text models often "hear" these in silence or noise.
const NOISE = new Set(['', 'um', 'uh', 'hmm', 'mm', 'ah', 'you', 'thank you', 'thanks for watching', 'bye', 'goodbye']);

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Approvals by voice only count for a short, exact reply ("yes", "go ahead"), so the agent's
 * own speech picked up by the mic ("…say yes or no") can never approve anything.
 */
export function routeTranscript(text: string, ctx: { pendingConfirm: boolean; busy: boolean }): VoiceAction {
  const n = normalize(text);
  if (NOISE.has(n)) return { kind: 'ignore' };
  if (EXIT.has(n)) return { kind: 'exit_handsfree' };
  if (ctx.pendingConfirm) {
    if (YES.has(n)) return { kind: 'approve' };
    if (NO.has(n)) return { kind: 'reject' };
  }
  if (STOP.has(n)) return ctx.busy ? { kind: 'stop' } : { kind: 'ignore' };
  return { kind: 'message', text: text.trim() };
}

/** Make agent text pleasant to hear: no markdown, refs or URLs, and not too long. */
export function speakable(text: string, max = 600): string {
  let s = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'the link')
    .replace(/[*_#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > max) s = `${s.slice(0, s.lastIndexOf('.', max) + 1 || max)} The rest is in the chat.`;
  return s;
}
