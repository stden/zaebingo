import test from "node:test";
import assert from "node:assert/strict";
import { AudioRecorderController, PreviewPlayer } from "../static/js/audio.js";

function setupAudioEnv({
  supportedMimes = ["audio/webm;codecs=opus"],
  recorderMode = "normal",
  withAudioCtx = true,
  noMediaDevices = false,
  throwOnStop = false,
} = {}) {
  let trackStopped = false;
  let ctxClosed = false;
  globalThis.window = globalThis;

  if (noMediaDevices) {
    Object.defineProperty(globalThis, "navigator", {
      value: {},
      configurable: true,
    });
  } else {
    Object.defineProperty(globalThis, "navigator", {
      value: {
        mediaDevices: {
          async getUserMedia() {
            return {
              getTracks: () => [
                {
                  stop() {
                    trackStopped = true;
                  },
                },
              ],
            };
          },
        },
      },
      configurable: true,
    });
  }

  globalThis.MediaRecorder = class MockMediaRecorder {
    static isTypeSupported(mime) {
      return supportedMimes.includes(mime);
    }
    constructor(_stream, opts) {
      this.mimeType = opts?.mimeType || supportedMimes[0] || "";
      this.state = "inactive";
    }
    start() {
      this.state = "recording";
      if (recorderMode === "normal") {
        setTimeout(() => {
          this.ondataavailable?.({ data: { size: 128 } });
          this.ondataavailable?.({ data: { size: 0 } });
        }, 10);
      } else if (recorderMode === "error") {
        setTimeout(() => {
          this.onerror?.({ error: new Error("mic fail") });
        }, 10);
      } else if (recorderMode === "error_no_obj") {
        setTimeout(() => {
          this.onerror?.({});
        }, 10);
      }
    }
    stop() {
      if (throwOnStop) throw new Error("stop fail");
      this.state = "inactive";
      this.onstop?.();
    }
  };

  globalThis.Blob = class MockBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts?.type || "";
      this.size = parts.length;
    }
  };

  if (withAudioCtx) {
    globalThis.AudioContext = class MockAudioContext {
      createMediaStreamSource() {
        return { connect() {} };
      }
      createAnalyser() {
        return {
          fftSize: 64,
          frequencyBinCount: 16,
          getByteFrequencyData(buf) {
            buf.fill(110);
          },
        };
      }
      close() {
        ctxClosed = true;
      }
    };
  } else {
    delete globalThis.AudioContext;
    delete globalThis.webkitAudioContext;
  }

  let rafCount = 0;
  globalThis.requestAnimationFrame = (fn) => {
    rafCount++;
    if (rafCount <= 2) setTimeout(fn, 5);
    return rafCount;
  };
  globalThis.cancelAnimationFrame = () => {};

  return {
    getTrackStopped: () => trackStopped,
    getCtxClosed: () => ctxClosed,
  };
}

test("AudioRecorderController rejects when mediaDevices missing", async () => {
  setupAudioEnv({ noMediaDevices: true });
  const ctl = new AudioRecorderController();
  await assert.rejects(() => ctl.recordSample({}), /HTTPS/);
});

test("AudioRecorderController records full sample with visualizer and cleans up", async () => {
  const env = setupAudioEnv({ supportedMimes: ["audio/mp4"], withAudioCtx: true });
  const ctl = new AudioRecorderController();
  const levels = [];
  const ticks = [];
  const res = await ctl.recordSample({
    durationMs: 60,
    onLevel: (b) => levels.push(b),
    onTick: (t) => ticks.push(t),
  });
  assert.equal(res.filename, "sample.m4a");
  assert.equal(res.hadSignal, true);
  assert.ok(levels.length > 0);
  assert.ok(ticks.length > 0);
  assert.equal(env.getTrackStopped(), true);
  assert.equal(env.getCtxClosed(), true);
  // Second stopEarly/cancel when idle is safe
  ctl.stopEarly();
  ctl.cancel();
});

test("AudioRecorderController supports ogg, default webm, early stop, cancel, and error paths", async () => {
  // OGG mime + no AudioContext + early stop
  setupAudioEnv({ supportedMimes: ["audio/ogg;codecs=opus"], withAudioCtx: false });
  const ctl = new AudioRecorderController();
  const p = ctl.recordSample({ durationMs: 500 });
  setTimeout(() => ctl.stopEarly(), 25);
  const res = await p;
  assert.equal(res.filename, "sample.ogg");

  // Error path from MediaRecorder
  setupAudioEnv({ supportedMimes: [], recorderMode: "error" });
  const ctlErr = new AudioRecorderController();
  await assert.rejects(() => ctlErr.recordSample({ durationMs: 300 }), /mic fail/);

  setupAudioEnv({ supportedMimes: [], recorderMode: "error_no_obj" });
  const ctlErr2 = new AudioRecorderController();
  await assert.rejects(() => ctlErr2.recordSample({ durationMs: 300 }), /микрофона/);

  // throwOnStop resolves null safely + parallel recordSample returns null
  setupAudioEnv({ supportedMimes: ["audio/webm"], throwOnStop: true });
  const ctlStopErr = new AudioRecorderController();
  const pStop = ctlStopErr.recordSample({ durationMs: 500 });
  assert.equal(await ctlStopErr.recordSample({}), null);
  setTimeout(() => ctlStopErr.stopEarly(), 15);
  assert.equal(await pStop, null);

  // Long enough (>260ms) to trigger 250ms countdown interval tick
  setupAudioEnv({ supportedMimes: ["audio/webm"], throwOnStop: false });
  const ctlTick = new AudioRecorderController();
  const ticks2 = [];
  const resTick = await ctlTick.recordSample({
    durationMs: 280,
    onTick: (t) => ticks2.push(t),
  });
  assert.ok(resTick);
  assert.ok(ticks2.length >= 2);

  // Cancel while actively recording, including when recorder.stop() throws
  setupAudioEnv({ supportedMimes: ["audio/webm"], recorderMode: "idle", throwOnStop: true });
  const ctlCancel = new AudioRecorderController();
  const pCancel = ctlCancel.recordSample({ durationMs: 500 });
  void pCancel;
  await new Promise((r) => setTimeout(r, 15));
  ctlCancel.cancel();
  assert.equal(ctlCancel.isRecording, false);
});

test("AudioRecorderController propagates getUserMedia errors and cleans isRecording", async () => {
  setupAudioEnv({ supportedMimes: ["audio/webm"] });
  navigator.mediaDevices.getUserMedia = async () => {
    throw new Error("Permission denied");
  };
  const ctl = new AudioRecorderController();
  await assert.rejects(() => ctl.recordSample({}), /Permission denied/);
  assert.equal(ctl.isRecording, false);
});

test("AudioRecorderController handles missing MediaRecorder global and audioCtx close throw", async () => {
  setupAudioEnv({ supportedMimes: ["audio/webm"] });
  const origMR = globalThis.MediaRecorder;
  globalThis.MediaRecorder = class extends origMR {
    static isTypeSupported = undefined;
  };
  globalThis.AudioContext = class {
    createMediaStreamSource() {
      throw new Error("ctx fail");
    }
    close() {
      throw new Error("close fail");
    }
  };
  const ctl = new AudioRecorderController();
  const res = await ctl.recordSample({ durationMs: 40 });
  assert.equal(res.filename, "sample.webm");
});

test("AudioRecorderController detects pure silence via AudioContext analyser", async () => {
  setupAudioEnv({ supportedMimes: ["audio/webm"], withAudioCtx: true });
  globalThis.AudioContext = class SilentAudioCtx {
    createMediaStreamSource() {
      return { connect() {} };
    }
    createAnalyser() {
      return {
        fftSize: 64,
        frequencyBinCount: 16,
        getByteFrequencyData(buf) {
          buf.fill(0);
        },
      };
    }
    close() {}
  };
  const ctlSilent = new AudioRecorderController();
  const resSilent = await ctlSilent.recordSample({ durationMs: 40 });
  assert.equal(resSilent.hadSignal, false);
});

test("PreviewPlayer toggles play/pause, tracks progress, and stops cleanly", () => {
  const listeners = {};
  const mockAudio = {
    src: "",
    paused: true,
    duration: 30,
    currentTime: 0,
    addEventListener(ev, fn) {
      listeners[ev] = fn;
    },
    play() {
      this.paused = false;
      listeners.play?.();
      return Promise.reject(new Error("autoplay blocked"));
    },
    pause() {
      this.paused = true;
      listeners.pause?.();
    },
  };

  const player = new PreviewPlayer(mockAudio);
  const states = [];
  const unsub = player.onChange((s) => states.push(s));

  assert.equal(player.toggle(""), false);
  assert.equal(player.toggle("https://audio/1.m4a"), true);
  assert.equal(mockAudio.src, "https://audio/1.m4a");

  mockAudio.currentTime = 15;
  listeners.timeupdate();
  assert.equal(player.getState().progress, 0.5);
  assert.equal(player.getState().currentTime, 15);

  // Toggle same URL pauses it
  assert.equal(player.toggle("https://audio/1.m4a"), false);
  assert.equal(mockAudio.paused, true);

  // Switch URL plays new one; finite duration=0 edge case
  mockAudio.duration = NaN;
  player.toggle("https://audio/2.m4a");
  assert.equal(player.getState().playing, true);
  listeners.ended();
  mockAudio.duration = 0;
  assert.equal(player.getState().progress, 0);

  player.stop();
  assert.equal(mockAudio.currentTime, 0);
  unsub();
  assert.ok(states.length >= 4);
});
