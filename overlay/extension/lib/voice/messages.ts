// Messages between the background hub and the offscreen audio document.

export type CaptureMode = 'once' | 'continuous';

export type ToOffscreen =
  | { target: 'offscreen'; cmd: 'start'; mode: CaptureMode; captureId: string }
  /** Send what was heard so far (tap-to-talk tapped again), or stop if nothing was heard. */
  | { target: 'offscreen'; cmd: 'finish' }
  | { target: 'offscreen'; cmd: 'stop' }
  /** While the agent talks, voice detection needs louder speech to trigger (barge-in). */
  | { target: 'offscreen'; cmd: 'tts'; speaking: boolean };

export type OffscreenPayload =
  | { source: 'offscreen'; event: 'listening' }
  | { source: 'offscreen'; event: 'speech_start' }
  | { source: 'offscreen'; event: 'utterance'; mime: string; data: string; ms: number }
  | { source: 'offscreen'; event: 'level'; value: number }
  | { source: 'offscreen'; event: 'stopped'; reason: 'done' | 'no_speech' | 'stopped' }
  | { source: 'offscreen'; event: 'error'; name: string; message: string };
export type FromOffscreen = (OffscreenPayload & { captureId: string }) | { source: 'mic_page'; event: 'granted' };
