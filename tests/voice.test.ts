import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserVoice } from '../apps/extension/voice.js';

class FakeRecognition {
  static instances: FakeRecognition[] = [];
  continuous = false;
  interimResults = false;
  lang = '';
  starts = 0;
  onresult: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onend: (() => void) | null = null;
  onspeechstart: (() => void) | null = null;
  constructor() {
    FakeRecognition.instances.push(this);
  }
  start() {
    this.starts++;
  }
  abort() {}
}
class FakeUtterance {
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}
const saved = new Map<string, PropertyDescriptor | undefined>();
let utterances: FakeUtterance[];
let voice: BrowserVoice | undefined;
beforeEach(() => {
  utterances = [];
  FakeRecognition.instances = [];
  const synthesis = {
    cancel() {},
    speak(value: FakeUtterance) {
      utterances.push(value);
    },
  };
  const values: Record<string, unknown> = {
    window: { SpeechRecognition: FakeRecognition, speechSynthesis: synthesis },
    navigator: { language: 'en-US' },
    speechSynthesis: synthesis,
    SpeechSynthesisUtterance: FakeUtterance,
  };
  for (const [name, value] of Object.entries(values)) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
});
afterEach(() => {
  voice?.stop();
  voice = undefined;
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  saved.clear();
});
function result(text: string) {
  return { resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] };
}

test('late voice results after microphone stop cannot create a task', () => {
  const texts: string[] = [];
  voice = new BrowserVoice(
    (text) => texts.push(text),
    () => {},
  );
  voice.start();
  const delayed = FakeRecognition.instances[0].onresult!;
  voice.stop();
  delayed(result('submit this application'));
  assert.deepEqual(texts, []);
});
test('a previous speech completion cannot reopen the microphone during newer playback', () => {
  voice = new BrowserVoice(
    () => {},
    () => {},
  );
  voice.start();
  const recognition = FakeRecognition.instances[0];
  voice.say('First response');
  const firstDone = utterances[0].onend!;
  voice.say('Second response');
  firstDone();
  assert.equal(recognition.starts, 1);
  utterances[1].onend!();
  assert.equal(recognition.starts, 2);
});
test('old recognition errors cannot shut down a new microphone session', () => {
  const statuses: string[] = [];
  voice = new BrowserVoice(
    () => {},
    (status) => statuses.push(status),
  );
  voice.start();
  const delayedError = FakeRecognition.instances[0].onerror!;
  voice.start();
  delayedError({ error: 'not-allowed' });
  assert.equal(statuses.at(-1), 'Listening');
});
