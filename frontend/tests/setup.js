class MemoryStorage {
  constructor() {
    this._map = new Map();
  }

  get length() {
    return this._map.size;
  }

  key(i) {
    return Array.from(this._map.keys())[i] ?? null;
  }

  getItem(k) {
    return this._map.has(String(k)) ? this._map.get(String(k)) : null;
  }

  setItem(k, v) {
    this._map.set(String(k), String(v));
  }

  removeItem(k) {
    this._map.delete(String(k));
  }

  clear() {
    this._map.clear();
  }
}

const mem = new MemoryStorage();

Object.defineProperty(globalThis, "Storage", {
  value: MemoryStorage,
  configurable: true,
  writable: true,
});

Object.defineProperty(globalThis, "localStorage", {
  value: mem,
  configurable: true,
  writable: true,
});

Object.defineProperty(window, "localStorage", {
  value: mem,
  configurable: true,
  writable: true,
});
