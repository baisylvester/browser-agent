// Pure audio helpers used by the offscreen recorder: resampling, level, voice detection, WAV.
// No browser APIs here, so they can be unit-tested in Node.

export const TARGET_RATE = 16_000;

/** Average-downsample mono float samples to 16 kHz (speech-to-text needs no more). */
export function downsample(input: Float32Array, fromRate: number, toRate = TARGET_RATE): Float32Array {
  if (fromRate === toRate) return input.slice();
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j]!;
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

export function rms(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i]! * frame[i]!;
  return Math.sqrt(sum / Math.max(1, frame.length));
}

export type VadEvent = 'speech_start' | 'speech_end' | null;

export interface VadOptions {
  /** Absolute minimum level counted as voice. */
  minLevel: number;
  /** Voice must exceed the noise floor by this factor. */
  floorFactor: number;
  startMs: number;
  endMs: number;
  maxMs: number;
}

const DEFAULTS: VadOptions = { minLevel: 0.012, floorFactor: 3, startMs: 200, endMs: 800, maxMs: 30_000 };

/**
 * Energy-based voice activity detector with an adaptive noise floor.
 * While the agent is speaking (`loud` = true) it needs louder, longer speech to trigger,
 * so the speaker output is less likely to interrupt itself.
 */
export class Vad {
  private opts: VadOptions;
  private floor = 0.005;
  private voicedMs = 0;
  private silentMs = 0;
  private speechMs = 0;
  inSpeech = false;

  constructor(opts: Partial<VadOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  push(level: number, frameMs: number, loud = false): VadEvent {
    const o = this.opts;
    const threshold = Math.max(o.minLevel, this.floor * o.floorFactor) * (loud ? 2.5 : 1);
    const voiced = level > threshold;

    if (!this.inSpeech) {
      // Track background noise only outside speech, rising slowly so speech is not absorbed.
      const rate = level < this.floor ? 0.2 : 0.02;
      this.floor += (level - this.floor) * rate;
      this.voicedMs = voiced ? this.voicedMs + frameMs : 0;
      if (this.voicedMs >= (loud ? o.startMs * 2 : o.startMs)) {
        this.inSpeech = true;
        this.speechMs = this.voicedMs;
        this.silentMs = 0;
        return 'speech_start';
      }
      return null;
    }

    this.speechMs += frameMs;
    this.silentMs = voiced ? 0 : this.silentMs + frameMs;
    if (this.silentMs >= o.endMs || this.speechMs >= o.maxMs) {
      this.reset();
      return 'speech_end';
    }
    return null;
  }

  reset() {
    this.inSpeech = false;
    this.voicedMs = 0;
    this.silentMs = 0;
    this.speechMs = 0;
  }
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples: Float32Array, rate = TARGET_RATE): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return bytes;
}

export function concat(frames: Float32Array[]): Float32Array {
  const out = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let offset = 0;
  for (const f of frames) { out.set(f, offset); offset += f.length; }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
