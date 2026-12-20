import test from "node:test";
import assert from "node:assert/strict";
import { compressImageToJpeg, uploadCardPhoto } from "../static/js/scanner.js";

function setupDomForScanner({ imgW = 2400, imgH = 1200, imgFail = false, blobNull = false, canvasThrow = false } = {}) {
  let revoked = false;
  globalThis.URL = {
    createObjectURL: () => "blob:mock-1",
    revokeObjectURL: () => {
      revoked = true;
    },
  };
  globalThis.Image = class MockImage {
    set src(_v) {
      queueMicrotask(() => {
        if (imgFail) {
          this.onerror?.();
        } else {
          this.width = imgW;
          this.height = imgH;
          this.onload?.();
        }
      });
    }
  };
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "canvas");
      return {
        width: 0,
        height: 0,
        getContext() {
          if (canvasThrow) throw new Error("canvas boom");
          return {
            fillStyle: "",
            fillRect() {},
            drawImage() {},
          };
        },
        toBlob(cb) {
          cb(blobNull ? null : new Blob(["jpg"], { type: "image/jpeg" }));
        },
      };
    },
  };
  return { getRevoked: () => revoked };
}

test("compressImageToJpeg scales large images and handles errors", async () => {
  const env = setupDomForScanner({ imgW: 2400, imgH: 1200 });
  const out = await compressImageToJpeg(new Blob(["raw"]));
  assert.ok(out);
  assert.equal(env.getRevoked(), true);

  setupDomForScanner({ imgW: 800, imgH: 600 });
  assert.ok(await compressImageToJpeg(new Blob(["raw"])));

  setupDomForScanner({ imgFail: true });
  await assert.rejects(() => compressImageToJpeg(new Blob(["raw"])), /изображение/);

  setupDomForScanner({ blobNull: true });
  await assert.rejects(() => compressImageToJpeg(new Blob(["raw"])), /подготовить/);

  setupDomForScanner({ canvasThrow: true });
  await assert.rejects(() => compressImageToJpeg(new Blob(["raw"])), /canvas boom/);
});

test("uploadCardPhoto sends FormData with hints and PIN and handles HTTP errors", async () => {
  setupDomForScanner({ imgW: 1000, imgH: 800 });

  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url, init };
    return {
      ok: true,
      status: 200,
      async json() {
        return { rows: 4, cols: 5, cells: [] };
      },
    };
  };

  const ok = await uploadCardPhoto(new Blob(["x"]), "4x5", "424242");
  assert.equal(ok.rows, 4);
  assert.equal(captured.url, "/api/scan-card");
  assert.equal(captured.init.headers["X-Access-Pin"], "424242");
  assert.equal(captured.init.body.get("rows"), "4");
  assert.equal(captured.init.body.get("cols"), "5");

  // Error with JSON detail
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    async json() {
      return { detail: "Плохой PIN" };
    },
  });
  await assert.rejects(() => uploadCardPhoto(new Blob(["x"]), "auto", ""), (err) => {
    assert.equal(err.status, 401);
    assert.equal(err.message, "Плохой PIN");
    return true;
  });

  // Error with non-JSON body falls back to generic status message
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    async json() {
      throw new Error("not json");
    },
  });
  await assert.rejects(() => uploadCardPhoto(new Blob(["x"]), "1x9", ""), (err) => {
    assert.equal(err.status, 502);
    assert.ok(err.message.includes("502"));
    return true;
  });
});
