class CompanionCapture extends AudioWorkletProcessor {
  noise = 0.003;
  previous = [];
  utterance = [];
  voiced = 0;
  quiet = 0;
  speaking = false;
  done = false;

  process(inputs) {
    if (this.done) return false;
    const channel = inputs[0]?.[0];
    if (!channel?.length) return true;

    const pcm = new Int16Array(channel.length);
    let power = 0;
    for (let index = 0; index < channel.length; index++) {
      const sample = channel[index];
      power += sample * sample;
      pcm[index] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
    }
    const volume = Math.sqrt(power / channel.length);
    const duration = channel.length / sampleRate;
    if (!this.speaking) {
      this.previous.push(pcm);
      if (this.previous.length * duration > 0.3) this.previous.shift();
      if (volume >= Math.max(0.009, this.noise * 3)) {
        this.voiced += duration;
      } else {
        this.noise = this.noise * 0.95 + volume * 0.05;
        this.voiced = 0;
      }
      if (this.voiced >= 0.12) {
        this.speaking = true;
        this.utterance = this.previous;
        this.previous = [];
      }
      return true;
    }

    this.utterance.push(pcm);
    this.quiet = volume < Math.max(0.007, this.noise * 1.8) ? this.quiet + duration : 0;
    if (this.quiet < 0.65) return true;

    const audio = new Int16Array(this.utterance.reduce((count, frame) => count + frame.length, 0));
    let position = 0;
    for (const frame of this.utterance) {
      audio.set(frame, position);
      position += frame.length;
    }
    this.done = true;
    this.port.postMessage(audio.buffer, [audio.buffer]);
    return false;
  }
}

registerProcessor("companion-capture", CompanionCapture);
