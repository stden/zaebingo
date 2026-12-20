/**
 * Audio capture (one-tap Shazam + continuous Auto-Shazam), live volume meter,
 * and shared 30-second preview audio player.
 */

const PREFERRED_MIMES = [
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/webm",
  "audio/ogg;codecs=opus",
];

function pickMimeType() {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) {
    return "";
  }
  for (const mime of PREFERRED_MIMES) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "";
}

function extForMime(mime) {
  if (!mime) return "webm";
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

export class AudioRecorderController {
  constructor() {
    this.mediaRecorder = null;
    this.stream = null;
    this.audioCtx = null;
    this.analyser = null;
    this.rafId = null;
    this.timerId = null;
    this.countdownId = null;
    this.chunks = [];
    this.isRecording = false;
    this._resolveStop = null;
  }

  async recordSample({ durationMs = 6000, onLevel, onTick }) {
    if (this.isRecording) return null;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Браузер не поддерживает запись с микрофона (нужен HTTPS).");
    }

    this.isRecording = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
    } catch (err) {
      this.isRecording = false;
      throw err;
    }

    this.stream = stream;
    this.chunks = [];

    // Live audio level meter + silence check
    let maxPeak = 0;
    let sawAnalyser = false;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        this.audioCtx = new AudioCtx();
        const src = this.audioCtx.createMediaStreamSource(stream);
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 64;
        src.connect(this.analyser);
        const buf = new Uint8Array(this.analyser.frequencyBinCount);
        sawAnalyser = true;
        const loop = () => {
          if (!this.isRecording || !this.analyser) return;
          this.analyser.getByteFrequencyData(buf);
          const bars = [];
          const step = Math.max(1, Math.floor(buf.length / 10));
          for (let i = 0; i < 10; i++) {
            const raw = buf[i * step] || 0;
            if (raw > maxPeak) maxPeak = raw;
            bars.push(Math.min(1, raw / 220));
          }
          if (onLevel) onLevel(bars);
          this.rafId = requestAnimationFrame(loop);
        };
        this.rafId = requestAnimationFrame(loop);
      }
    } catch {
      // Visualizer is optional
    }

    const mimeType = pickMimeType();
    const options = mimeType ? { mimeType, audioBitsPerSecond: 96000 } : {};
    const recorder = new MediaRecorder(stream, options);
    this.mediaRecorder = recorder;

    return new Promise((resolve, reject) => {
      const finish = () => {
        const type = recorder.mimeType || mimeType || "audio/webm";
        const blob = new Blob(this.chunks, { type });
        const filename = `sample.${extForMime(type)}`;
        const hadSignal = !sawAnalyser || maxPeak >= 4;
        this._cleanup();
        resolve({ blob, filename, hadSignal });
      };

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
      };
      recorder.onstop = finish;
      recorder.onerror = (ev) => {
        this._cleanup();
        reject(ev.error || new Error("Ошибка записи с микрофона."));
      };

      this._resolveStop = () => {
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          this._cleanup();
          resolve(null);
        }
      };

      const startAt = Date.now();
      if (onTick) onTick(Math.ceil(durationMs / 1000));
      this.countdownId = setInterval(() => {
        const left = Math.max(0, Math.ceil((durationMs - (Date.now() - startAt)) / 1000));
        if (onTick) onTick(left);
      }, 250);

      recorder.start(250);
      this.timerId = setTimeout(() => this.stopEarly(), durationMs);
    });
  }

  stopEarly() {
    if (!this.isRecording) return;
    if (this.timerId) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this._resolveStop) {
      const fn = this._resolveStop;
      this._resolveStop = null;
      fn();
    }
  }

  cancel() {
    if (this.timerId) clearTimeout(this.timerId);
    if (this.countdownId) clearInterval(this.countdownId);
    this.chunks = [];
    if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
      try {
        this.mediaRecorder.onstop = null;
        this.mediaRecorder.stop();
      } catch {
        // ignore
      }
    }
    this._cleanup();
  }

  _cleanup() {
    this.isRecording = false;
    this._resolveStop = null;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this.countdownId) {
      clearInterval(this.countdownId);
      this.countdownId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.audioCtx) {
      try {
        this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
      this.analyser = null;
    }
    this.mediaRecorder = null;
  }
}

export class PreviewPlayer {
  constructor(audioEl) {
    this.audio = audioEl;
    this.currentUrl = null;
    this.listeners = new Set();

    this.audio.addEventListener("timeupdate", () => this._emit());
    this.audio.addEventListener("ended", () => this._emit());
    this.audio.addEventListener("pause", () => this._emit());
    this.audio.addEventListener("play", () => this._emit());
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    const state = this.getState();
    for (const fn of this.listeners) fn(state);
  }

  getState() {
    const duration = Number.isFinite(this.audio.duration) ? this.audio.duration : 30;
    return {
      url: this.currentUrl,
      playing: Boolean(!this.audio.paused && this.currentUrl),
      currentTime: this.audio.currentTime || 0,
      progress: duration > 0 ? Math.min(1, this.audio.currentTime / duration) : 0,
    };
  }

  toggle(url) {
    if (!url) return false;
    if (this.currentUrl === url && !this.audio.paused) {
      this.audio.pause();
      return false;
    }
    if (this.currentUrl !== url) {
      this.currentUrl = url;
      this.audio.src = url;
    }
    this.audio.play().catch(() => {});
    return true;
  }

  stop() {
    this.audio.pause();
    this.audio.currentTime = 0;
    this._emit();
  }
}
