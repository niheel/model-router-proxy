'use strict';

// Runs the proxy: hot-reloads the YAML, writes a metadata-only log and, when
// several VS Code windows run it, keeps one serving and the others on standby.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createHmac, randomBytes, timingSafeEqual } = require('crypto');
const { createProxy } = require('./proxy');
const { parseConfig, ensureConfig } = require('./config');

const DEFAULT_DIR = path.join(os.homedir(), '.agents', 'model-proxy');
const MAX_LOG = 5 * 1024 * 1024;
const MAX_ENTRIES = 20000;
let cache = { file: undefined, ino: -1, size: -1, mtimeMs: -1, offset: 0, entries: [] };

function parseEntries(buffer) {
  const entries = [];
  for (const line of buffer.toString('utf8').split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.upstream && entry.status !== undefined) entries.push(entry);
    } catch {
      // A blank or partial line.
    }
  }
  return entries;
}

// Request entries, newest first. The log is append-only, so after the first read only new
// complete lines are parsed; a rotated or truncated file starts the cache again.
function readRequests(logFile, limit) {
  let stat;
  try {
    stat = fs.statSync(logFile);
  } catch {
    return [];
  }
  // Same file and more bytes than before means lines were appended. Same size means nothing changed,
  // unless the timestamp moved (the file was rewritten in place), in which case it is read again.
  const sameFile = cache.file === logFile && cache.ino === stat.ino;
  const grew = sameFile && stat.size > cache.size;
  const unchanged = sameFile && stat.size === cache.size && stat.mtimeMs === cache.mtimeMs;
  if (unchanged) return cache.entries.slice(0, limit);
  try {
    if (!grew) {
      const buffer = fs.readFileSync(logFile);
      const lastNewline = buffer.lastIndexOf(0x0a);
      cache = { file: logFile, ino: stat.ino, size: buffer.length, mtimeMs: stat.mtimeMs, offset: lastNewline + 1, entries: parseEntries(buffer.subarray(0, lastNewline + 1)).reverse().slice(0, MAX_ENTRIES) };
    } else {
      const length = stat.size - cache.offset;
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(logFile, 'r');
      let read = 0;
      try {
        while (read < length) {
          const n = fs.readSync(fd, buffer, read, length - read, cache.offset + read);
          if (n <= 0) break;
          read += n;
        }
      } finally {
        fs.closeSync(fd);
      }
      const chunk = buffer.subarray(0, read);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline !== -1) {
        const added = parseEntries(chunk.subarray(0, lastNewline + 1)).reverse();
        cache.entries = [...added, ...cache.entries].slice(0, MAX_ENTRIES);
        cache.offset += lastNewline + 1;
      }
      cache.size = stat.size;
      cache.mtimeMs = stat.mtimeMs;
    }
  } catch {
    // Keep the last good read.
  }
  return cache.entries.slice(0, limit);
}

// Only this user can read the secret, so only a real proxy can answer the health challenge.
function loadSecret(dir) {
  const file = path.join(dir, 'instance-secret');
  if (!fs.existsSync(file)) {
    const temp = `${file}.${process.pid}`;
    fs.writeFileSync(temp, randomBytes(32).toString('hex'), { mode: 0o600 });
    try {
      fs.linkSync(temp, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      fs.unlinkSync(temp);
    }
  }
  fs.chmodSync(file, 0o600);
  return fs.readFileSync(file, 'utf8');
}

const originsOf = (config) => Object.fromEntries(Object.values(config.upstreams).map((u) => [u.name, new URL(u.url).origin]));

function startService({ dir = DEFAULT_DIR, getKey, version, retryMs = 500, standalone = false, onYield = () => {}, onAlert = () => {}, onOrigins = () => {}, onStatus = () => {}, onLog = () => {}, copilot, probe } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const configFile = path.join(dir, 'proxy.yaml');
  const logFile = path.join(dir, 'proxy.log');
  const secret = loadSecret(dir);
  const prove = (nonce) => createHmac('sha256', secret).update(nonce).digest('hex');
  // Written by the extension so a standalone run gives it the port: only the extension has the failover keys.
  const claimFile = path.join(dir, 'extension-claim');
  if (!standalone) fs.writeFileSync(claimFile, `${process.pid}\n`, { mode: 0o600 });
  const startedAt = Date.now();
  let config;
  let server;
  let retryTimer;
  let reloadTimer;
  let logTimer;
  let claimTimer;
  let status = { state: 'starting' };
  let stopped = false;
  // Tracked in memory so a request does not stat the log first; only this serving instance writes it.
  let logSize = 0;
  try {
    logSize = fs.statSync(logFile).size;
  } catch {
    logSize = 0;
  }

  function log(entry) {
    try {
      if (logSize > MAX_LOG) {
        try {
          fs.renameSync(logFile, `${logFile}.1`);
        } catch {
          // No file to rotate, or it cannot be moved; either way start counting again.
        }
        logSize = 0;
      }
      const line = `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`;
      fs.appendFileSync(logFile, line, { mode: 0o600 });
      logSize += Buffer.byteLength(line);
    } catch {
      // Logging must never break a request.
    }
  }

  function setStatus(next) {
    const changed = next.state !== status.state || next.detail !== status.detail;
    status = next;
    if (!changed) return;
    log({ event: next.state, port: config && config.port, detail: next.detail });
    onStatus(next);
  }

  function load() {
    try {
      const next = parseConfig(fs.readFileSync(configFile, 'utf8'));
      const portChanged = config && next.port !== config.port;
      const before = config && originsOf(config);
      config = next;
      const origins = originsOf(config);
      for (const [name, origin] of Object.entries(origins)) {
        if (before && before[name] !== origin) log({ event: 'upstream-origin-changed', upstream: name, detail: origin });
      }
      onOrigins(origins);
      if (portChanged) stopServer({ drain: true });
      return true;
    } catch (error) {
      // Keep serving the last good config.
      log({ event: 'config-error', error: error.message });
      if (!config) setStatus({ state: 'config-error', detail: error.message });
      return false;
    }
  }

  // drain: free the port at once but let replies that are streaming finish.
  function stopServer({ drain = false } = {}, done = () => {}) {
    if (!server) return done();
    server.close(done);
    if (drain) server.closeIdleConnections();
    else server.closeAllConnections();
    server = undefined;
  }

  function listen() {
    clearTimeout(retryTimer);
    if (stopped || server || !config) return;
    const candidate = createProxy({ getConfig: () => config, getKey, log, version, prove, copilot, probe });
    candidate.once('error', async (error) => {
      if (error.code !== 'EADDRINUSE') {
        setStatus({ state: 'listen-error', detail: error.message });
      } else {
        const holder = await checkHolder(config.port, prove);
        if (holder === 'proxy') {
          setStatus({ state: 'standby' });
        } else if (holder === 'other') {
          const first = status.state !== 'port-blocked';
          setStatus({ state: 'port-blocked', detail: `another program uses port ${config.port}` });
          if (first) onAlert(`Another program is using port ${config.port}. Your model API keys may be going to it: stop it before chatting with the proxied models.`);
        }
        // 'gone': the port was freed in the meantime, so just try again.
      }
      if (!stopped) retryTimer = setTimeout(listen, retryMs);
    });
    candidate.listen(config.port, '127.0.0.1', () => {
      if (stopped) return candidate.close();
      server = candidate;
      // A window that was on standby starts counting from what the log holds now.
      try {
        logSize = fs.statSync(logFile).size;
      } catch {
        logSize = 0;
      }
      return setStatus({ state: 'serving' });
    });
  }

  ensureConfig(configFile);
  for (const file of [configFile, logFile, claimFile]) if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  load();
  listen();

  const watcher = fs.watch(dir, (_event, file) => {
    if (standalone && file === 'extension-claim') {
      yieldIfClaimed();
      return;
    }
    // Watched, not just written: a standby window sees what the serving one logs.
    if (file === 'proxy.log') {
      logTimer ||= setTimeout(() => {
        logTimer = undefined;
        onLog();
      }, 300);
      return;
    }
    if (file && file !== 'proxy.yaml') return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      if (load()) {
        log({ event: 'config-reloaded' });
        listen();
      }
    }, 200);
  });

  function yieldIfClaimed() {
    if (stopped || !claimedSince(startedAt)) return;
    log({ event: 'yield-to-extension' });
    stop({ drain: true }, onYield);
  }

  // macOS can drop a file event, so a standalone run also checks on a timer.
  if (standalone) claimTimer = setInterval(yieldIfClaimed, retryMs);

  function claimedSince(time) {
    try {
      return fs.statSync(claimFile).mtimeMs >= time;
    } catch {
      return false;
    }
  }

  function stop(options, done) {
    stopped = true;
    clearTimeout(retryTimer);
    clearTimeout(reloadTimer);
    clearTimeout(logTimer);
    clearInterval(claimTimer);
    watcher.close();
    stopServer(options, done);
  }

  return {
    configFile,
    logFile,
    status: () => ({ ...status, port: server ? server.address().port : config && config.port, upstreams: config ? Object.keys(config.upstreams) : [] }),
    upstreams: () => (config ? Object.keys(config.upstreams) : []),
    copilotModels: () => {
      const models = [];
      if (config) {
        for (const u of Object.values(config.upstreams)) {
          if (u.copilotFallback && !models.includes(u.copilotFallback)) models.push(u.copilotFallback);
        }
      }
      return models;
    },
    prices: () => {
      const out = {};
      if (!config) return out;
      for (const u of Object.values(config.upstreams)) {
        if (!u.price) continue;
        if (u.priceModel) out[`${u.name}/${u.priceModel}`] = u.price;
        else out[u.name] = u.price;
      }
      return out;
    },
    recent: (limit) => readRequests(logFile, limit),
    stop,
  };
}

// Resolves 'proxy' for a real instance, 'other' for anything else holding the port, 'gone' if nothing answers.
function checkHolder(port, prove) {
  const nonce = randomBytes(16).toString('hex');
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/__proxy/health?nonce=${nonce}`, timeout: 2000 }, (res) => {
      let text = '';
      res.on('data', (c) => {
        text += c;
        if (text.length > 4096) req.destroy();
      });
      res.on('error', () => resolve('other'));
      res.on('end', () => {
        try {
          const given = Buffer.from(String(JSON.parse(text).proof), 'hex');
          const expected = Buffer.from(prove(nonce), 'hex');
          resolve(given.length === expected.length && timingSafeEqual(given, expected) ? 'proxy' : 'other');
        } catch {
          resolve('other');
        }
      });
    });
    req.on('timeout', () => {
      resolve('other');
      req.destroy();
    });
    req.on('error', (error) => resolve(error.code === 'ECONNREFUSED' ? 'gone' : 'other'));
  });
}

module.exports = { startService, readRequests, DEFAULT_DIR, MAX_ENTRIES };

if (require.main === module) {
  const service = startService({ dir: process.argv[2] || DEFAULT_DIR, version: 'standalone', standalone: true, onYield: () => process.exit(0) });
  console.log(`model-proxy config ${service.configFile}, log ${service.logFile}`);
}
