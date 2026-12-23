'use strict';

// Runs the proxy: hot-reloads the YAML, writes a metadata-only log and, when
// several VS Code windows run it, keeps one serving and the others on standby.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createProxy } = require('./proxy');
const { parseConfig, ensureConfig } = require('./config');

const DEFAULT_DIR = path.join(os.homedir(), '.agents', 'model-proxy');
const MAX_LOG = 5 * 1024 * 1024;

function startService({ dir = DEFAULT_DIR, getKey, version, retryMs = 2000, standalone = false, onYield = () => {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const configFile = path.join(dir, 'proxy.yaml');
  const logFile = path.join(dir, 'proxy.log');
  // Written by the extension so a standalone run gives it the port: only the extension has the failover keys.
  const claimFile = path.join(dir, 'extension-claim');
  if (!standalone) fs.writeFileSync(claimFile, `${process.pid}\n`);
  const startedAt = Date.now();
  let config;
  let server;
  let retryTimer;
  let reloadTimer;
  let status = { state: 'starting' };
  let stopped = false;

  function log(entry) {
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG) fs.renameSync(logFile, `${logFile}.1`);
      fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`, { mode: 0o600 });
    } catch {
      // Logging must never break a request.
    }
  }

  function setStatus(next) {
    if (next.state !== status.state || next.detail !== status.detail) log({ event: next.state, port: config && config.port, detail: next.detail });
    status = next;
  }

  function load() {
    try {
      const next = parseConfig(fs.readFileSync(configFile, 'utf8'));
      const portChanged = config && next.port !== config.port;
      config = next;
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
    const candidate = createProxy({ getConfig: () => config, getKey, log, version });
    candidate.once('error', async (error) => {
      if (error.code !== 'EADDRINUSE') {
        setStatus({ state: 'listen-error', detail: error.message });
      } else if (await isProxy(config.port)) {
        setStatus({ state: 'standby' });
      } else {
        setStatus({ state: 'port-blocked', detail: `another program uses port ${config.port}` });
      }
      retryTimer = setTimeout(listen, retryMs);
    });
    candidate.listen(config.port, '127.0.0.1', () => {
      if (stopped) return candidate.close();
      server = candidate;
      return setStatus({ state: 'serving' });
    });
  }

  ensureConfig(configFile);
  load();
  listen();

  const watcher = fs.watch(dir, (_event, file) => {
    if (standalone && file === 'extension-claim' && claimedSince(startedAt)) {
      log({ event: 'yield-to-extension' });
      stop({ drain: true }, onYield);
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
    watcher.close();
    stopServer(options, done);
  }

  return {
    configFile,
    logFile,
    status: () => ({ ...status, port: server ? server.address().port : config && config.port, upstreams: config ? Object.keys(config.upstreams) : [] }),
    upstreams: () => (config ? Object.keys(config.upstreams) : []),
    stop,
  };
}

function isProxy(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/__proxy/health', timeout: 1000 }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve(text.includes('"model-proxy"')));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

module.exports = { startService, DEFAULT_DIR };

if (require.main === module) {
  const service = startService({ dir: process.argv[2] || DEFAULT_DIR, version: 'standalone', standalone: true, onYield: () => process.exit(0) });
  console.log(`model-proxy config ${service.configFile}, log ${service.logFile}`);
}
