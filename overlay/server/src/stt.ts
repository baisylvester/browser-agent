// Speech-to-text through any OpenAI-compatible /audio/transcriptions endpoint:
// OpenAI, Groq, or a local Whisper server (speaches, whisper.cpp server, LocalAI).
//
//   STT_BASE_URL  default https://api.openai.com/v1
//   STT_API_KEY   required for hosted services; optional for a local server
//   STT_MODEL     default whisper-1 (Groq: whisper-large-v3-turbo)
//   STT_LANGUAGE  optional ISO code, e.g. "en"; auto-detected when unset

const TIMEOUT_MS = 30_000;

export function sttConfigured(): boolean {
  return Boolean(process.env.STT_API_KEY || process.env.STT_BASE_URL);
}

export async function transcribe(audio: Buffer, mime: string): Promise<string> {
  if (!sttConfigured()) {
    throw new Error('Voice input is not set up: add STT_API_KEY (and STT_BASE_URL / STT_MODEL if not OpenAI) to server/.env.');
  }
  const base = (process.env.STT_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), mime.includes('wav') ? 'speech.wav' : 'speech.webm');
  form.append('model', process.env.STT_MODEL || 'whisper-1');
  form.append('response_format', 'json');
  if (process.env.STT_LANGUAGE) form.append('language', process.env.STT_LANGUAGE);

  const res = await fetch(`${base}/audio/transcriptions`, {
    method: 'POST',
    headers: process.env.STT_API_KEY ? { Authorization: `Bearer ${process.env.STT_API_KEY}` } : {},
    body: form,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`Speech-to-text failed (${res.status}): ${detail}`);
  }
  const body = (await res.json()) as { text?: unknown };
  return typeof body.text === 'string' ? body.text.trim() : '';
}
