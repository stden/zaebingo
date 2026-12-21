import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioRecorderController, PreviewPlayer } from "../src/lib/audio.js";
import { buildPdfFromJpegs, downloadCardsPdf, renderCardToJpeg, wrapCanvasText } from "../src/lib/pdf.js";
import { compressImageToJpeg, uploadCardPhoto } from "../src/lib/scanner.js";
import { createCard } from "../src/lib/storage.js";

describe("audio.js", () => {
  const origMediaDevices = navigator.mediaDevices;
  const origMR = globalThis.MediaRecorder;
  const origAudioCtx = globalThis.AudioContext;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(navigator, "mediaDevices", { value: origMediaDevices, configurable: true });
    globalThis.MediaRecorder = origMR;
    globalThis.AudioContext = origAudioCtx;
  });

  it("rejects without microphone permission or API", async () => {
    const rec = new AudioRecorderController();
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    await expect(rec.recordSample({})).rejects.toThrow();

    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    await expect(rec.recordSample({})).rejects.toThrow("denied");
    expect(rec.isRecording).toBe(false);
  });

  it("records audio sample with analyser, stops early, and handles cancel & errors", async () => {
    vi.useFakeTimers();
    const trackStop = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: trackStop }] }) },
      configurable: true,
    });

    const ctxClose = vi.fn().mockImplementation(() => {
      throw new Error("close fail");
    });
    globalThis.AudioContext = class {
      createMediaStreamSource() {
        return { connect: vi.fn() };
      }
      createAnalyser() {
        return {
          frequencyBinCount: 10,
          getByteFrequencyData(buf) {
            buf.fill(80);
          },
        };
      }
      close = ctxClose;
    };

    let rafFn = null;
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafFn = cb;
      return 42;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    let lastMr;
    class FakeMR {
      static isTypeSupported = vi.fn((m) => m === "audio/mp4");
      constructor(_s, _o) {
        this.state = "recording";
        this.mimeType = "audio/mp4";
        lastMr = this;
      }
      start() {}
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }
    globalThis.MediaRecorder = FakeMR;

    const onLevel = vi.fn();
    const onTick = vi.fn();
    const rec = new AudioRecorderController();
    const pending = rec.recordSample({ durationMs: 2000, onLevel, onTick });
    await vi.waitFor(() => expect(lastMr).toBeTruthy());

    // Cover duplicate recordSample while active
    expect(await rec.recordSample({})).toBeNull();

    // Exercise RAF loop and ondataavailable (empty + non-empty)
    rafFn();
    rec.analyser = null;
    rafFn();
    lastMr.ondataavailable({ data: { size: 0 } });
    lastMr.ondataavailable({ data: new Blob(["abc"]) });
    vi.advanceTimersByTime(300);

    rec.stopEarly();
    const res = await pending;
    expect(res.filename).toBe("sample.m4a");
    expect(res.hadSignal).toBe(true);
    expect(onLevel).toHaveBeenCalled();
    expect(onTick).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();

    // Extra calls on inactive recorder + working AudioContext with no onLevel callback
    rec.stopEarly();
    rec.cancel();
    const pNoCb = rec.recordSample({ durationMs: 1000 });
    await vi.waitFor(() => expect(lastMr).toBeTruthy());
    rafFn();
    rec.stopEarly();
    await pNoCb;
  });

  it("handles fallback mimes, missing analyser/timers, recorder errors, and cancel on active", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) },
      configurable: true,
    });
    globalThis.AudioContext = undefined;
    window.webkitAudioContext = undefined;

    let lastMr;
    class FallbackMR {
      static isTypeSupported = vi.fn(() => false);
      constructor() {
        this.state = "recording";
        this.mimeType = "";
        lastMr = this;
      }
      start() {}
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }
    globalThis.MediaRecorder = FallbackMR;

    const rec = new AudioRecorderController();
    const p1 = rec.recordSample({});
    await vi.waitFor(() => expect(lastMr).toBeTruthy());
    vi.advanceTimersByTime(6000);
    const res1 = await p1;
    expect(res1.filename).toBe("sample.webm");

    // ogg mime + stop throws + error event + cancel
    class OggMR {
      constructor() {
        this.state = "recording";
        this.mimeType = "audio/ogg;codecs=opus";
        lastMr = this;
      }
      start() {}
      stop() {
        throw new Error("stop fail");
      }
    }
    globalThis.MediaRecorder = OggMR;
    const p2 = rec.recordSample({ durationMs: 1000 });
    await vi.waitFor(() => expect(lastMr).toBeTruthy());
    rec.timerId = null;
    rec.stopEarly();
    expect(await p2).toBeNull();

    const p3 = rec.recordSample({ durationMs: 1000 });
    await vi.waitFor(() => expect(lastMr).toBeTruthy());
    lastMr.onerror({ error: null });
    await expect(p3).rejects.toThrow("Ошибка записи");

    rec.recordSample({ durationMs: 1000 });
    await vi.waitFor(() => expect(lastMr).toBeTruthy());
    rec.stopEarly();
    // Test cancel while recording
    rec.recordSample({ durationMs: 1000 });
    await vi.waitFor(() => expect(lastMr).toBeTruthy());
    rec.cancel();

    // inactive recorder path in stopEarly & ogg/ctx success close
    globalThis.AudioContext = class {
      createMediaStreamSource() {
        throw new Error("ctx err");
      }
      close() {}
    };
    class QuietMR {
      constructor() {
        this.state = "inactive";
        this.mimeType = "audio/ogg";
        lastMr = this;
      }
      start() {}
      stop() {}
    }
    globalThis.MediaRecorder = QuietMR;
    const p4 = rec.recordSample({ durationMs: 1000 });
    await vi.waitFor(() => expect(lastMr).toBeTruthy());
    rec.stopEarly();
    lastMr.onstop();
    expect((await p4).filename).toBe("sample.ogg");
  });

  it("controls PreviewPlayer play/pause/stop and listeners", () => {
    const el = document.createElement("audio");
    let paused = true;
    Object.defineProperty(el, "paused", { get: () => paused, configurable: true });
    Object.defineProperty(el, "duration", { get: () => NaN, configurable: true });
    el.currentTime = 5;
    el.play = vi.fn(() => {
      paused = false;
      return Promise.reject(new Error("autoplay"));
    });
    el.pause = vi.fn(() => {
      paused = true;
    });

    const player = new PreviewPlayer(el);
    const seen = [];
    const unsub = player.onChange((s) => seen.push(s));

    expect(player.toggle("")).toBe(false);
    expect(player.toggle("https://a/1.m4a")).toBe(true);
    expect(player.toggle("https://a/1.m4a")).toBe(false);
    expect(player.toggle("https://a/1.m4a")).toBe(true);
    expect(player.toggle("https://a/2.m4a")).toBe(true);

    ["timeupdate", "ended", "pause", "play"].forEach((ev) => el.dispatchEvent(new Event(ev)));
    expect(seen.length).toBe(4);

    Object.defineProperty(el, "duration", { get: () => 0, configurable: true });
    expect(player.getState().progress).toBe(0);

    unsub();
    player.stop();
  });
});

describe("scanner.js & pdf.js", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("compresses and uploads card photos across all error paths", async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const origImage = globalThis.Image;
    URL.createObjectURL = vi.fn(() => "blob:pic");
    URL.revokeObjectURL = vi.fn();

    let nextImgBehavior = "large";
    globalThis.Image = class {
      set src(_v) {
        queueMicrotask(() => {
          if (nextImgBehavior === "error") {
            this.onerror?.();
            return;
          }
          this.width = nextImgBehavior === "large" ? 3600 : 800;
          this.height = nextImgBehavior === "large" ? 1800 : 600;
          this.onload?.();
        });
      }
    };

    let ctxThrow = false;
    let blobResult = new Blob(["jpg"], { type: "image/jpeg" });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
      if (ctxThrow) throw new Error("no 2d");
      return { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
    });
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(blobResult));

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ rows: 4, cols: 9, cells: [] }),
    });
    const res = await uploadCardPhoto(new Blob(["in"]), "4x9", "1234");
    expect(res.cols).toBe(9);
    const body = globalThis.fetch.mock.calls[0][1].body;
    expect(body.get("rows")).toBe("4");
    expect(body.get("cols")).toBe("9");

    // small image, auto hint, error JSON + non-JSON
    nextImgBehavior = "small";
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ detail: "Bad img" }),
    });
    await expect(uploadCardPhoto(new Blob(["in"]), "1x12", "")).rejects.toMatchObject({
      status: 400,
      message: "Bad img",
    });

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error("bad");
      },
    });
    await expect(uploadCardPhoto(new Blob(["in"]), "auto", "")).rejects.toMatchObject({
      status: 502,
      message: "Ошибка сервера (502)",
    });

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({}),
    });
    await expect(uploadCardPhoto(new Blob(["in"]), "5x5", "")).rejects.toMatchObject({ status: 500 });

    blobResult = null;
    await expect(compressImageToJpeg(new Blob(["in"]))).rejects.toThrow();

    ctxThrow = true;
    await expect(compressImageToJpeg(new Blob(["in"]))).rejects.toThrow("no 2d");

    nextImgBehavior = "error";
    await expect(compressImageToJpeg(new Blob(["in"]))).rejects.toThrow();

    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevoke;
    globalThis.Image = origImage;
  });

  it("wraps text, renders 4x9 & 5x5 pages, builds valid PDF 1.4, and triggers download", async () => {
    const measureCtx = {
      measureText: (s) => ({ width: s.length * 10 }),
    };
    expect(wrapCanvasText(measureCtx, "", 100)).toEqual([]);
    expect(wrapCanvasText(measureCtx, "Short Track", 200)).toEqual(["Short Track"]);
    expect(wrapCanvasText(measureCtx, "Alpha Beta Gamma DeltaSuperLongWordTail", 90, 3)).toEqual([
      "Alpha",
      "Beta",
      "Gamma De…",
    ]);
    expect(wrapCanvasText(measureCtx, "One Two Three", 60, 3)).toEqual(["One", "Two", "Three"]);

    expect(() => buildPdfFromJpegs([])).toThrow();
    const pdfSample = buildPdfFromJpegs([
      {
        jpegBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        imgWidth: 100,
        imgHeight: 50,
        pageWidthPt: 841.89,
        pageHeightPt: 595.28,
      },
    ]);
    const txt = new TextDecoder("latin1").decode(pdfSample);
    expect(txt.startsWith("%PDF-1.4\n")).toBe(true);
    expect(txt).toContain("/Filter /DCTDecode");
    expect(txt).toContain("startxref\n");
    expect(txt.endsWith("%%EOF\n")).toBe(true);

    const ctxSpy = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "",
      textBaseline: "",
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      fillText: vi.fn(),
      measureText: (s) => ({ width: s.length * 10 }),
    };
    const getCtxMock = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctxSpy);
    const toBlobMock = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer });
    });

    const pCard = createCard("Личная 4×9", 4, 9, [
      { artist: "ABBA", title: "SOS", marked: true },
      { artist: "", title: "SoloOnly", marked: false },
    ]);
    // 10+ column letter fallback check by custom rows/cols
    const page1 = await renderCardToJpeg(pCard, { includeMarks: true, brandName: "" });
    expect(page1.imgWidth).toBeGreaterThan(page1.imgHeight);

    const tCard = createCard("Командная 5×5", 5, 5, [{ artist: "Кино", title: "Перемен" }]);
    const page2 = await renderCardToJpeg(tCard, { hostLabel: "" });
    expect(page2.imgHeight).toBeGreaterThan(page2.imgWidth);

    const origCreateObjectURL = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:pdf");
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await expect(downloadCardsPdf([])).rejects.toThrow();
    const downloaded = await downloadCardsPdf([pCard, tCard], { hostLabel: "example.test" });
    expect(downloaded.length).toBeGreaterThan(100);
    expect(clickSpy).toHaveBeenCalled();

    // Error branches: null blob + missing 2d ctx
    toBlobMock.mockImplementationOnce((cb) => cb(null));
    await expect(renderCardToJpeg({ rows: 2, cols: 10, name: "Wide", cells: [] })).rejects.toThrow();

    getCtxMock.mockReturnValueOnce(null);
    await expect(renderCardToJpeg(pCard)).rejects.toThrow();

    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevoke;
  });
});
