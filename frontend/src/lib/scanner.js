/**
 * Client-side image compression and AI photo-to-grid OCR upload helper.
 */

import { HttpError } from "./api.js";

const MAX_CLIENT_SIDE = 1800;

export async function compressImageToJpeg(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (Math.max(width, height) > MAX_CLIENT_SIDE) {
          const scale = MAX_CLIENT_SIDE / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(objUrl);
            if (!blob) reject(new Error("Не удалось подготовить фото."));
            else resolve(blob);
          },
          "image/jpeg",
          0.85
        );
      } catch (err) {
        URL.revokeObjectURL(objUrl);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error("Не удалось загрузить выбранное изображение."));
    };
    img.src = objUrl;
  });
}

export async function uploadCardPhoto(file, gridHint, pin) {
  const jpegBlob = await compressImageToJpeg(file);
  const fd = new FormData();
  fd.append("image", jpegBlob, "card.jpg");
  if (gridHint && gridHint !== "auto" && gridHint.includes("x")) {
    const [r, c] = gridHint.split("x").map((n) => parseInt(n, 10));
    if (r >= 2 && r <= 9) fd.append("rows", String(r));
    if (c >= 2 && c <= 9) fd.append("cols", String(c));
  }

  /** @type {Record<string, string>} */
  const headers = {};
  if (pin) headers["X-Access-Pin"] = pin;

  const resp = await fetch("/api/scan-card", {
    method: "POST",
    headers,
    body: fd,
  });

  if (!resp.ok) {
    let msg = `Ошибка сервера (${resp.status})`;
    try {
      const data = await resp.json();
      if (data && data.detail) msg = data.detail;
    } catch {
      // ignore
    }
    throw new HttpError(msg, resp.status);
  }

  return resp.json();
}
