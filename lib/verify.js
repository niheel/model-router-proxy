'use strict';

// Proves a request uses the owner's key without storing any key: VS Code is asked to send
// a request tagged with a one-time code, which carries the key VS Code holds for that model.

const { createHash, randomBytes, timingSafeEqual } = require('crypto');

const TRUST_MS = 5 * 60 * 1000;
const RETRY_MS = 30 * 1000;
const hash = (text) => createHash('sha256').update(text).digest();

function createVerifier(probe, now = Date.now) {
  const waiting = new Map();
  const known = new Map();

  // True when the request is one of ours; the caller then answers it without forwarding it.
  function intercept(upstreamName, raw, auth) {
    for (const [code, entry] of waiting) {
      if (!raw.includes(code)) continue;
      if (entry.upstream === upstreamName) entry.auth = auth;
      return true;
    }
    return false;
  }

  // The Authorization header VS Code sends to this upstream, or undefined. Not cached.
  async function keyFor(upstream) {
    const code = `proxy-key-check-${randomBytes(24).toString('hex')}`;
    const entry = { upstream: upstream.name, auth: undefined };
    waiting.set(code, entry);
    try {
      await probe({ model: upstream.model, code, arrived: () => Boolean(entry.auth) });
    } catch {
      // No answer means no proof.
    } finally {
      waiting.delete(code);
    }
    return entry.auth;
  }

  async function owns(upstream, auth) {
    const given = hash(auth);
    let record = known.get(upstream.name);
    const matches = async () => {
      const expected = await record.digest;
      return Boolean(expected) && timingSafeEqual(expected, given);
    };
    if (record && now() - record.at < TRUST_MS && (await matches())) return true;
    // A mismatch may be a changed key; look again, but not for every bad request.
    record = known.get(upstream.name);
    if (!record || now() - record.at >= RETRY_MS) {
      record = { at: now(), digest: keyFor(upstream).then((key) => key && hash(key)) };
      known.set(upstream.name, record);
    }
    return matches();
  }

  return { intercept, keyFor, owns };
}

module.exports = { createVerifier };
