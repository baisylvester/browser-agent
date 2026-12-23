// Offscreen document: owns the microphone. Detects speech, cuts utterances and sends them
// to the background hub as 16 kHz WAV. Plays nothing; replies are spoken with chrome.tts.
import { concat, downsample, encodeWav, rms, toBase64, Vad, TARGET_RATE } from '../../lib/voice/audio';
import type { CaptureMode, OffscreenPayload, ToOffscreen } from '../../lib/voice/messages';

const PRE_ROLL_MS = 400; // keep the start of a word that began before detection
const MIN_UTTERANCE_MS = 350;
const NO_SPEECH_TIMEOUT_MS = 8000; // tap-to-talk gives up if nothing is said
const LEVEL_EVERY_MS = 100;

let stream: MediaStream | null = null;
let ctx: AudioContext | null = null;
let processor: ScriptProcessorNode | null = null;
let mode: CaptureMode | null = null;
let vad = new Vad();
let preRoll: Float32Array[] = [];
let current: Float32Array[] | null = null;
let ttsSpeaking = false;
let lastLevel = 0;
let noSpeechTimer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let captureId = '';

function emit(msg: OffscreenPayload) {
  chrome.runtime.sendMessage({ ...msg, captureId }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg: ToOffscreen) => {
  if (msg?.target !== 'offscreen') return;
  switch (msg.cmd) {
    case 'start': void start(msg.mode, msg.captureId); break;
    case 'finish':
      // The user says they are done: send the recording even if detection missed a faint voice.
      if (mode === 'once') current ??= preRoll;
      current ? finishUtterance() : stop('stopped');
      break;
    case 'stop': stop('stopped'); break;
    case 'tts': ttsSpeaking = msg.speaking; break;
  }
});

async function start(m: CaptureMode, id: string) {
  const version = ++generation; captureId = id;
  mode = m;
  vad = new Vad();
  current = null;
  preRoll = [];
  clearTimeout(noSpeechTimer);
  if (stream) { listening(); return; }

  try {
    const acquired = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    if (version !== generation) { acquired.getTracks().forEach(track => track.stop()); return; }
    stream = acquired;
  } catch (err) {
    if (version !== generation) return;
    mode = null;
    const e = err as DOMException;
    emit({ source: 'offscreen', event: 'error', name: e.name, message: e.message });
    return;
  }

  ctx = new AudioContext();
  const audioContext = ctx;
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but needs no separate worklet file under the extension CSP.
  processor = ctx.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (e) => { if (version === generation) onFrame(e.inputBuffer.getChannelData(0), audioContext.sampleRate); };
  source.connect(processor);
  processor.connect(ctx.destination); // required for onaudioprocess to fire; output stays silent
  listening();
}

function listening() {
  // Counted from here, not from the tap: answering the permission prompt can take longer than the timeout.
  if (mode === 'once') noSpeechTimer = setTimeout(() => !current && stop('no_speech'), NO_SPEECH_TIMEOUT_MS);
  emit({ source: 'offscreen', event: 'listening' });
}

function onFrame(input: Float32Array, rate: number) {
  if (!mode) return;
  const frame = downsample(input, rate);
  const frameMs = (frame.length / TARGET_RATE) * 1000;
  const level = rms(frame);

  const now = performance.now();
  if (now - lastLevel > LEVEL_EVERY_MS) {
    lastLevel = now;
    emit({ source: 'offscreen', event: 'level', value: Math.min(1, level * 8) });
  }

  const event = vad.push(level, frameMs, ttsSpeaking);
  const keep = Math.floor(PRE_ROLL_MS / frameMs);
  if (event === 'speech_start') {
    clearTimeout(noSpeechTimer);
    current = [...preRoll.slice(-keep), frame];
    preRoll = [];
    emit({ source: 'offscreen', event: 'speech_start' });
  } else if (current) {
    current.push(frame);
  } else {
    preRoll.push(frame);
    if (mode !== 'once') while (preRoll.length > keep) preRoll.shift(); // tap-to-talk is short; see 'finish'
  }
  if (event === 'speech_end') finishUtterance();
}

function finishUtterance() {
  const samples = concat(current ?? []);
  current = null;
  vad.reset();
  const ms = (samples.length / TARGET_RATE) * 1000;
  if (ms >= MIN_UTTERANCE_MS) {
    emit({ source: 'offscreen', event: 'utterance', mime: 'audio/wav', data: toBase64(encodeWav(samples)), ms: Math.round(ms) });
  }
  if (mode === 'once') stop('done');
}

function stop(reason: 'done' | 'no_speech' | 'stopped') {
  generation++;
  clearTimeout(noSpeechTimer);
  mode = null;
  current = null;
  processor?.disconnect();
  processor = null;
  void ctx?.close();
  ctx = null;
  stream?.getTracks().forEach((t) => t.stop()); // turns off the browser's mic indicator
  stream = null;
  emit({ source: 'offscreen', event: 'stopped', reason });
}
