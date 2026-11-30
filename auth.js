/**
 * Brute-force protection for sign-in and one-time setup.
 * Two limits: per client (10 misses / 15 min) and global (100 misses / 15 min),
 * because X-Forwarded-For can be forged to spread guesses across fake clients.
 * The global limit means a determined attacker can lock staff out for up to
 * 15 minutes; for a small office that trade is better than an open door.
 */
const crypto = require('crypto');

const WINDOW_MS = 15 * 60_000;

function createLimiter({ perClient = 10, global = 100 } = {}) {
  const misses = new Map();
  let all = { count: 0, since: Date.now() };
  const fresh = (m) => m && Date.now() - m.since <= WINDOW_MS;
  return {
    /** True when this client (or everyone) must wait. */
    blocked(ip) {
      if (!fresh(all)) all = { count: 0, since: Date.now() };
      const m = misses.get(ip);
      if (m && !fresh(m)) misses.delete(ip);
      return all.count >= global || (fresh(misses.get(ip)) && misses.get(ip).count >= perClient);
    },
    miss(ip) {
      const m = fresh(misses.get(ip)) ? misses.get(ip) : { count: 0, since: Date.now() };
      m.count++; misses.set(ip, m); all.count++;
      if (misses.size > 10_000) misses.clear(); // bound memory under a spoofing flood
    },
    clear(ip) { misses.delete(ip); },
  };
}

/** Client address as reported by the proxy, falling back to the socket. */
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
}

/** Constant-time string comparison (hashing first makes lengths equal). */
function safeEqual(a, b) {
  const h = (v) => crypto.createHash('sha256').update(String(v ?? '')).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

module.exports = { createLimiter, clientIp, safeEqual };
