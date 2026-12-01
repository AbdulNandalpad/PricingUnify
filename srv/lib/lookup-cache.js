'use strict';

/**
 * Short-lived, in-memory cache for C4C master-data lookups (supplier / warehouse / stock-class rows of the
 * Origin of Data object, product descriptions). They are the same for every user and change rarely, but opening a
 * quote asked C4C for them again every time — the slowest part of opening the app tab. A few minutes of reuse makes
 * the second quote with the same parts (and every reload) instant. It is per process (each instance warms its own),
 * expires on its own, and a screen reload with "fresh" bypasses it. TTL 0 switches it off.
 */
function createLookupCache({ ttlSeconds = 300, max = 20000, now = () => Date.now() } = {}) {
  const map = new Map();
  const ttl = Math.max(0, Number(ttlSeconds) || 0) * 1000;
  return {
    enabled: ttl > 0,
    get(key) {
      if (!ttl) return undefined;
      const e = map.get(key);
      if (!e) return undefined;
      if (e.exp <= now()) { map.delete(key); return undefined; }
      return e.value;
    },
    set(key, value) {
      if (!ttl) return;
      map.delete(key);
      map.set(key, { value, exp: now() + ttl });
      while (map.size > max) map.delete(map.keys().next().value); // oldest first
    },
    clear() { map.clear(); },
    get size() { return map.size; },
  };
}

module.exports = { createLookupCache };
