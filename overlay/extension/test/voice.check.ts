// Self-checks for the voice logic: `npm run check -w extension`.
import assert from 'node:assert/strict';
import { downsample, encodeWav, rms, Vad, concat } from '../lib/voice/audio';
import { routeTranscript, speakable } from '../lib/voice/commands';

// --- downsample + rms ---
const tone = (ms: number, amp: number, rate = 48_000) =>
  Float32Array.from({ length: (rate * ms) / 1000 }, (_, i) => amp * Math.sin((2 * Math.PI * 220 * i) / rate));
const d = downsample(tone(100, 0.5), 48_000);
assert.equal(d.length, 1600, '100 ms at 16 kHz');
assert.ok(Math.abs(rms(d) - 0.5 / Math.SQRT2) < 0.02, 'rms of a sine survives downsampling');

// --- VAD: silence, then 1 s of speech, then silence ---
function run(levels: number[], loud = false) {
  const vad = new Vad();
  return levels.map((l) => vad.push(l, 85, loud)).map((e, i) => (e ? `${e}@${i}` : null)).filter(Boolean);
}
const quiet = Array(20).fill(0.003);
const speech = Array(12).fill(0.08);
const events = run([...quiet, ...speech, ...quiet]);
assert.deepEqual(events.map((e) => e!.split('@')[0]), ['speech_start', 'speech_end']);
assert.ok(Number(events[0]!.split('@')[1]) <= 23, 'detects speech within ~250 ms');
assert.deepEqual(run([...quiet, 0.08, ...quiet]), [], 'a single click is not speech');
assert.equal(run([...quiet, ...Array(12).fill(0.012), ...quiet]).length, 2, 'a quiet voice is heard');
assert.deepEqual(run(Array(60).fill(0.03)), [], 'steady background noise is not speech');
const noisy = run([...Array(20).fill(0.03), 0.12, 0.15, 0.13, 0.04, 0.12, 0.14, 0.13, ...Array(12).fill(0.03)]);
assert.deepEqual(noisy.map((e) => e!.split('@')[0]), ['speech_start', 'speech_end'], 'speech over noise starts and ends');
// While the agent is speaking, its own moderate output must not trigger barge-in…
assert.deepEqual(run([...quiet, ...Array(12).fill(0.03), ...quiet], true), [], 'quiet speaker echo ignored');
// …but the user talking clearly louder does.
assert.equal(run([...quiet, ...Array(12).fill(0.15), ...quiet], true)[0]?.split('@')[0], 'speech_start');

// --- WAV ---
const wav = encodeWav(concat([new Float32Array(160), new Float32Array(160).fill(0.5)]));
const text = (a: number, b: number) => String.fromCharCode(...wav.subarray(a, b));
assert.equal(text(0, 4), 'RIFF');
assert.equal(text(8, 12), 'WAVE');
const view = new DataView(wav.buffer);
assert.equal(view.getUint32(24, true), 16_000, 'sample rate');
assert.equal(view.getUint32(40, true), 640, 'data bytes');
assert.equal(view.getInt16(44 + 200 * 2, true), Math.round(0.5 * 0x7fff - 0.5), 'sample value');

// --- voice commands ---
const idle = { pendingConfirm: false, busy: false };
const asking = { pendingConfirm: true, busy: true };
assert.deepEqual(routeTranscript('Yes.', asking), { kind: 'approve' });
assert.deepEqual(routeTranscript('Go ahead!', asking), { kind: 'approve' });
assert.deepEqual(routeTranscript("No, don't.", asking), { kind: 'reject' });
assert.equal(routeTranscript('Yes but change the topic to sales first', asking).kind, 'message', 'a longer reply goes to the agent');
assert.deepEqual(routeTranscript('Nope', asking), { kind: 'reject' });
// The agent's own prompt heard through the speakers can never approve.
assert.equal(routeTranscript('I need your OK: Click button "Send message". Say yes or no.', asking).kind, 'message');
assert.deepEqual(routeTranscript('yes', idle), { kind: 'message', text: 'yes' }, 'yes with nothing pending is an answer to the agent');
assert.deepEqual(routeTranscript('Stop!', { pendingConfirm: false, busy: true }), { kind: 'stop' });
assert.deepEqual(routeTranscript('stop', idle), { kind: 'ignore' });
assert.deepEqual(routeTranscript('Thank you.', idle), { kind: 'ignore' }, 'common silence hallucination');
assert.deepEqual(routeTranscript('Goodbye.', idle), { kind: 'ignore' }, 'noise must not turn hands-free off');
assert.deepEqual(routeTranscript('Stop listening', idle), { kind: 'exit_handsfree' });
assert.equal(routeTranscript('Open the pricing page', idle).kind, 'message');

assert.equal(speakable('See **[pricing](https://x.com/p)** at https://x.com now'), 'See pricing at the link now');

console.log('voice checks: ok');
