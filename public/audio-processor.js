// AudioWorklet : capte le micro et émet des paquets PCM 16 bits (~8x/seconde à 16 kHz).
class AudioRecorderWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(2048);
    this.idx = 0;
  }
  flush() {
    this.port.postMessage({ int16: this.buffer.slice(0, this.idx).buffer }, [
      this.buffer.slice(0, this.idx).buffer,
    ]);
    this.idx = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        let s = ch[i] * 32768;
        s = Math.max(-32768, Math.min(32767, s));
        this.buffer[this.idx++] = s;
        if (this.idx >= this.buffer.length) this.flush();
      }
    }
    return true;
  }
}
registerProcessor("audio-recorder-worklet", AudioRecorderWorklet);
