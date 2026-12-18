type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onend: (() => void) | null;
  onspeechstart: (() => void) | null;
  start(): void;
  abort(): void;
};
export class BrowserVoice {
  private recognition?: Recognition;
  private listening = false;
  private speaking = false;
  private sessionVersion = 0;
  private playbackVersion = 0;
  private restart?: ReturnType<typeof setTimeout>;
  constructor(
    private onText: (text: string, final: boolean) => void,
    private onStatus: (status: string) => void,
  ) {}
  get supported() {
    return Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
  }
  start() {
    if (!this.supported)
      throw new Error('Speech recognition is unavailable in this browser. Chat remains available.');
    this.stop();
    this.listening = true;
    const Constructor =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    const recognition: Recognition = new Constructor();
    this.recognition = recognition;
    const sessionVersion = this.sessionVersion;
    const isCurrent = () =>
      this.listening && this.recognition === recognition && this.sessionVersion === sessionVersion;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || 'en-US';
    recognition.onresult = (event) => {
      if (!isCurrent() || this.speaking) return;
      for (let index = event.resultIndex; index < event.results.length; index++) {
        if (!isCurrent() || this.speaking) break;
        this.onText(
          event.results[index][0].transcript.trim(),
          Boolean(event.results[index].isFinal),
        );
      }
    };
    recognition.onerror = (event) => {
      if (!isCurrent() || event.error === 'aborted') return;
      if (event.error === 'no-speech') return;
      this.listening = false;
      this.onStatus(`Voice unavailable: ${event.error}. Use chat or try the microphone again.`);
    };
    recognition.onend = () => {
      if (isCurrent() && !this.speaking) {
        clearTimeout(this.restart);
        this.restart = setTimeout(() => {
          if (!isCurrent() || this.speaking) return;
          try {
            recognition.start();
          } catch {}
        }, 300);
      }
    };
    recognition.onspeechstart = () => {
      if (isCurrent() && !this.speaking) speechSynthesis.cancel();
    };
    recognition.start();
    this.onStatus('Listening');
  }
  say(text: string) {
    if (!('speechSynthesis' in window)) return;
    // Half-duplex avoids treating our own spoken output as a user instruction.
    const playbackVersion = ++this.playbackVersion;
    this.speaking = true;
    this.recognition?.abort();
    clearTimeout(this.restart);
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const done = () => {
      if (playbackVersion !== this.playbackVersion) return;
      this.playbackVersion++;
      this.speaking = false;
      if (this.listening) {
        try {
          this.recognition?.start();
          this.onStatus('Listening');
        } catch {}
      }
    };
    utterance.onend = done;
    utterance.onerror = done;
    speechSynthesis.speak(utterance);
    this.onStatus('Speaking · use Stop speech to interrupt');
  }
  stopSpeech() {
    this.playbackVersion++;
    speechSynthesis.cancel();
    this.speaking = false;
    if (this.listening) {
      try {
        this.recognition?.start();
      } catch {}
      this.onStatus('Listening');
    }
  }
  stop() {
    this.sessionVersion++;
    this.playbackVersion++;
    this.listening = false;
    this.speaking = false;
    clearTimeout(this.restart);
    this.recognition?.abort();
    this.recognition = undefined;
    speechSynthesis.cancel();
    this.onStatus('Microphone off');
  }
}
