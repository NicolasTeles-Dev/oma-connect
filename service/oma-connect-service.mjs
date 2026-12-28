#!/usr/bin/env node

import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const DISCOVERY_PORT = Number(process.env.OMA_CONNECT_DISCOVERY_PORT || 45454);
const SERVICE_PORT = Number(process.env.OMA_CONNECT_SERVICE_PORT || 45455);
const bindHost = process.env.OMA_CONNECT_BIND_HOST || '0.0.0.0';
const PROTOCOL_VERSION = 2;

const args = process.argv.slice(2);
const nameIndex = args.indexOf('--name');
const computerName = nameIndex >= 0 ? args[nameIndex + 1] : os.hostname();
const verbose = args.includes('--verbose');
const computerId = crypto
  .createHash('sha256')
  .update(os.hostname())
  .digest('hex')
  .slice(0, 32);
const pairingMode = args.includes('--pairing-mode');
const pairingCodeLifetime = 5 * 60_000;
const pairingAttempts = new Map();
let activePairingCode = null;
let pairingCodeExpiresAt = 0;
let pairingCompleted = false;
const stateDirectory = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
  'oma-connect',
);
const statePath = path.join(stateDirectory, 'paired-device.json');
const certificatePath = path.join(stateDirectory, 'server-cert.pem');
const privateKeyPath = path.join(stateDirectory, 'server-key.pem');
const heartbeatTimeout = 30_000;
const maximumLineLength = 65_536;
const maximumConnections = 32;
const maximumActionsPerWindow = 20;
const actionWindow = 10_000;
const maximumClipboardLength = 8_192;
const actionAttempts = new Map();
let activeConnections = 0;

if (args.includes('--forget')) {
  try {
    fs.unlinkSync(statePath);
    console.log('Oma Connect paired device forgotten');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.log('Oma Connect had no paired device');
  }
  process.exit(0);
}

function savePairedDevice(device) {
  fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  // Keep the same inode so Quickshell's FileView watcher receives updates
  // when heartbeat or disconnect state changes.
  fs.writeFileSync(statePath, `${JSON.stringify(device, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.chmodSync(statePath, 0o600);
}

function loadTlsCredentials() {
  fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateDirectory, 0o700);
  if (!fs.existsSync(certificatePath) || !fs.existsSync(privateKeyPath)) {
    childProcess.execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', privateKeyPath, '-out', certificatePath,
      '-days', '3650', '-subj', '/CN=Oma Connect Local',
    ], { stdio: 'ignore', timeout: 15_000 });
    fs.chmodSync(privateKeyPath, 0o600);
    fs.chmodSync(certificatePath, 0o600);
  }
  const cert = fs.readFileSync(certificatePath);
  const key = fs.readFileSync(privateKeyPath);
  fs.chmodSync(privateKeyPath, 0o600);
  fs.chmodSync(certificatePath, 0o600);
  const fingerprint = new crypto.X509Certificate(cert).fingerprint256
    .replaceAll(':', '').toLowerCase();
  return { cert, key, fingerprint };
}

const tlsCredentials = loadTlsCredentials();

function readPairedDevice() {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function publishPairingCode() {
  if (!pairingMode || pairingCompleted) return;

  activePairingCode = String(crypto.randomInt(100000, 1000000));
  pairingCodeExpiresAt = Date.now() + pairingCodeLifetime;
  const state = readPairedDevice() ?? {};
  savePairedDevice({
    ...state,
    pairingCode: activePairingCode,
    pairingCodeExpiresAt: new Date(pairingCodeExpiresAt).toISOString(),
    tlsFingerprint: tlsCredentials.fingerprint,
  });
  log('Published a new five-minute pairing code');
}

function markStaleDeviceOffline() {
  const state = readPairedDevice();
  if (!state || state.connected !== true) return;

  const lastSeen = Date.parse(state.lastSeen);
  if (!Number.isFinite(lastSeen) || Date.now() - lastSeen > heartbeatTimeout) {
    savePairedDevice({ ...state, connected: false });
    log('Marked paired device as disconnected');
  }
}

function acceptPairing(connection, device) {
  const authToken = crypto.randomBytes(32).toString('hex');
  const currentState = readPairedDevice() ?? {};
  const { pairingCode, pairingCodeExpiresAt: ignoredExpiry, ...state } = currentState;
  pairingCompleted = true;
  activePairingCode = null;
  pairingAttempts.clear();
  savePairedDevice({
    ...state,
    connected: true,
    computerId,
    computerName,
    authToken,
    tlsFingerprint: tlsCredentials.fingerprint,
    mobileDevice: device,
    pairedAt: new Date().toISOString(),
    lastSeen: new Date().toISOString(),
  });
  connection.write(`${JSON.stringify({
    type: 'oma.pair.accepted',
    version: PROTOCOL_VERSION,
    computerId,
    computerName,
    token: authToken,
  })}\n`);
  log(`Pairing completed for ${connection.remoteAddress}`);
}

function rejectPairing(connection, reason) {
  connection.write(`${JSON.stringify({
    type: 'oma.pair.rejected',
    version: PROTOCOL_VERSION,
    reason,
  })}\n`);
}

function tokenMatches(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const candidateBytes = Buffer.from(candidate);
  const expectedBytes = Buffer.from(expected);
  return candidateBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(candidateBytes, expectedBytes);
}

function isValidDevice(device) {
  return device !== null && typeof device === 'object' && !Array.isArray(device) &&
    (device.name === undefined || (typeof device.name === 'string' && device.name.length <= 128)) &&
    (device.platform === undefined || (typeof device.platform === 'string' && device.platform.length <= 32)) &&
    (device.battery === undefined || (Number.isInteger(device.battery) && device.battery >= 0 && device.battery <= 100)) &&
    (device.charging === undefined || typeof device.charging === 'boolean');
}

function isPairingCodeAllowed(remoteAddress, code) {
  const now = Date.now();
  const attempt = pairingAttempts.get(remoteAddress);
  if (attempt && attempt.resetAt > now && attempt.count >= 5) return false;
  if (code !== activePairingCode || pairingCodeExpiresAt <= now) {
    const next = attempt && attempt.resetAt > now
      ? { count: attempt.count + 1, resetAt: attempt.resetAt }
      : { count: 1, resetAt: now + pairingCodeLifetime };
    pairingAttempts.set(remoteAddress, next);
    return false;
  }
  return true;
}

function handleAction(connection, message) {
  const paired = readPairedDevice();
  const requestId = message.requestId ?? null;
  const respond = (ok, data = {}, error = null) => {
    connection.write(`${JSON.stringify({
      type: 'oma.action.response',
      version: PROTOCOL_VERSION,
      requestId,
      ok,
      data,
      ...(error ? { error } : {}),
    })}\n`);
  };

  if (!paired?.authToken || !tokenMatches(message.token, paired.authToken)) {
    respond(false, {}, 'unauthorized');
    return;
  }

  if (message.version !== PROTOCOL_VERSION || typeof message.requestId !== 'string' ||
      message.requestId.length === 0 || message.requestId.length > 128) {
    respond(false, {}, 'invalid_message');
    return;
  }
  let command;
  let commandArgs;

  if (message.action === 'system.status') {
    const sink = runReadOnlyCommand('omarchy-audio-output-sink', [])?.trim();
    const volumeOutput = sink && /^[A-Za-z0-9_.:-]+$/.test(sink)
      ? runReadOnlyCommand('pactl', ['get-sink-volume', sink])
      : runReadOnlyCommand('wpctl', ['get-volume', '@DEFAULT_AUDIO_SINK@']);
    const muteOutput = sink && /^[A-Za-z0-9_.:-]+$/.test(sink)
      ? runReadOnlyCommand('pactl', ['get-sink-mute', sink])
      : volumeOutput;
    const profile = runReadOnlyCommand('powerprofilesctl', ['get']);
    const media = listMediaPlayers();
    const volumeMatch = volumeOutput?.match(/(?:\s|\/)(\d{1,3})%/)
      ?? volumeOutput?.match(/Volume:\s*([0-9.]+)/);
    const volumePercent = volumeMatch
      ? (volumeMatch[0].includes('%') ? Number(volumeMatch[1]) : Math.round(Number(volumeMatch[1]) * 100))
      : null;
    respond(true, {
      volumePercent,
      muted: muteOutput
        ? (/Mute:\s*yes/i.test(muteOutput) || /\bMUTED\b/.test(muteOutput))
        : null,
      powerProfile: profile?.trim() || null,
      mediaPlayers: media ?? [],
    });
    return;
  }

  const fixedActions = {
    'lock.screen': ['omarchy-system-lock', []],
    'audio.volume.up': ['omarchy-audio-output-volume', ['raise']],
    'audio.volume.down': ['omarchy-audio-output-volume', ['lower']],
    'audio.mute.toggle': ['omarchy-audio-output-volume', ['mute-toggle']],
    'power.profile.power-saver': [
      'omarchy',
      ['powerprofiles', 'set', 'autodetect', 'power-saver'],
    ],
    'power.profile.balanced': [
      'omarchy',
      ['powerprofiles', 'set', 'autodetect', 'balanced'],
    ],
    'power.profile.performance': [
      'omarchy',
      ['powerprofiles', 'set', 'autodetect', 'performance'],
    ],
  };
  const mediaMethods = {
    'media.play-pause': 'PlayPause',
    'media.previous': 'Previous',
    'media.next': 'Next',
  };

  if (message.action === 'clipboard.read') {
    try {
      const text = childProcess.execFileSync('wl-paste', ['--no-newline', '--type', 'text/plain'], {
        encoding: 'utf8', timeout: 1500, maxBuffer: maximumClipboardLength + 1,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (Buffer.byteLength(text, 'utf8') > maximumClipboardLength) {
        respond(false, {}, 'clipboard_too_large');
      } else {
        respond(true, { text });
      }
    } catch {
      respond(false, {}, 'clipboard_unavailable');
    }
    return;
  }

  if (message.action === 'clipboard.write') {
    if (typeof message.text !== 'string' ||
        Buffer.byteLength(message.text, 'utf8') > maximumClipboardLength) {
      respond(false, {}, 'invalid_message');
      return;
    }
    try {
      childProcess.execFileSync('wl-copy', ['--type', 'text/plain'], {
        input: message.text, encoding: 'utf8', timeout: 1500,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      respond(true, { action: message.action });
    } catch {
      respond(false, {}, 'clipboard_unavailable');
    }
    return;
  }
  const fixedAction = Object.hasOwn(fixedActions, message.action)
    ? fixedActions[message.action]
    : null;
  command = fixedAction?.[0];
  commandArgs = fixedAction?.[1];

  if (message.action === 'audio.volume.set') {
    if (!Number.isInteger(message.volumePercent) ||
        message.volumePercent < 0 || message.volumePercent > 100) {
      respond(false, {}, 'invalid_message');
      return;
    }
    const sink = runReadOnlyCommand('omarchy-audio-output-sink', [])?.trim();
    const output = sink && /^[A-Za-z0-9_.:-]+$/.test(sink)
      ? runReadOnlyCommand('pactl', ['get-sink-volume', sink])
      : runReadOnlyCommand('wpctl', ['get-volume', '@DEFAULT_AUDIO_SINK@']);
    const currentMatch = output?.match(/(?:\s|\/)(\d{1,3})%/)
      ?? output?.match(/Volume:\s*([0-9.]+)/);
    if (!currentMatch) {
      respond(false, {}, 'volume_unavailable');
      return;
    }
    const current = currentMatch[0].includes('%')
      ? Number(currentMatch[1])
      : Math.round(Number(currentMatch[1]) * 100);
    const delta = message.volumePercent - current;
    if (delta === 0) {
      respond(true, { action: message.action, volumePercent: current });
      return;
    }
    command = 'omarchy-audio-output-volume';
    commandArgs = [`${delta > 0 ? '+' : ''}${delta}`];
  }

  if (Object.hasOwn(mediaMethods, message.action)) {
    const players = listMediaPlayers();
    if (players === null) {
      respond(false, {}, 'media_unavailable');
      return;
    }
    if (players.length === 0) {
      respond(false, {}, 'no_media_player');
      return;
    }
    command = 'busctl';
    const requestedPlayer = message.player;
    if (requestedPlayer != null && !players.includes(requestedPlayer)) {
      respond(false, {}, 'action_unavailable');
      return;
    }
    commandArgs = [
      '--user',
      'call',
      requestedPlayer ?? players[0],
      '/org/mpris/MediaPlayer2',
      'org.mpris.MediaPlayer2.Player',
      mediaMethods[message.action],
    ];
  }

  if (!command) {
    respond(false, {}, 'unsupported_action');
    return;
  }

  log(`Action ${message.action} requested (${requestId ?? 'no-request-id'})`);
  let responded = false;
  const respondOnce = (...args) => {
    if (responded) return;
    responded = true;
    respond(...args);
  };
  const actionProcess = childProcess.spawn(command, commandArgs, {
    stdio: 'ignore',
    timeout: 4_000,
  });
  actionProcess.once('error', (error) => {
    log(`Action failed: ${error.message}`);
    respondOnce(false, {}, 'action_unavailable');
  });
  actionProcess.once('exit', (code) => {
    if (code === 0) respondOnce(true, { action: message.action });
    else {
      log(`Action exited with code ${code}`);
      respondOnce(false, {}, 'action_failed');
    }
  });
}

function runReadOnlyCommand(command, args) {
  try {
    return childProcess.execFileSync(command, args, {
      encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function listMediaPlayers() {
  const output = runReadOnlyCommand('busctl', ['--user', 'list', '--no-pager', '--no-legend']);
  if (output === null) return null;
  return output.split('\n')
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((name) => /^org\.mpris\.MediaPlayer2\.[A-Za-z0-9_.-]+$/.test(name));
}

function log(...values) {
  if (verbose) console.log(new Date().toISOString(), ...values);
}

function announcement() {
  return Buffer.from(JSON.stringify({
    type: 'oma.announce',
    version: PROTOCOL_VERSION,
    id: computerId,
    name: computerName,
    port: SERVICE_PORT,
    tlsFingerprint: tlsCredentials.fingerprint,
  }));
}

function isDiscoveryRequest(data) {
  try {
    const message = JSON.parse(data.toString('utf8'));
    return message?.type === 'oma.discover' && message?.version === PROTOCOL_VERSION;
  } catch {
    return false;
  }
}

const server = dgram.createSocket('udp4');
const pairingServer = tls.createServer(tlsCredentials);

server.on('error', (error) => {
  console.error('Oma Connect discovery service error:', error.message);
  server.close();
  process.exitCode = 1;
});

server.on('message', (data, remote) => {
  if (!isDiscoveryRequest(data)) return;
  
  server.send(announcement(), remote.port, remote.address, (error) => {
    if (error) console.error('Could not send announcement:', error.message);
    else log(`Announced to ${remote.address}:${remote.port}`);
  });
});

pairingServer.on('secureConnection', (connection) => {
  if (activeConnections >= maximumConnections) {
    connection.destroy();
    return;
  }
  activeConnections += 1;
  connection.setTimeout(10_000, () => connection.destroy());
  connection.once('close', () => { activeConnections -= 1; });
  let buffer = '';

  connection.setEncoding('utf8');
  connection.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > maximumLineLength && !buffer.includes('\n')) {
      connection.destroy();
      return;
    }
    const messages = buffer.split('\n');
    buffer = messages.pop() ?? '';

    for (const rawMessage of messages) {
      if (!rawMessage.trim()) continue;
      if (Buffer.byteLength(rawMessage, 'utf8') > maximumLineLength) {
        connection.write(`${JSON.stringify({ type: 'oma.error', code: 'invalid_message' })}\n`);
        continue;
      }

      try {
        const message = JSON.parse(rawMessage);
        if (!message || typeof message !== 'object' || Array.isArray(message) ||
            message.version !== PROTOCOL_VERSION || typeof message.type !== 'string') {
          connection.write(`${JSON.stringify({ type: 'oma.error', code: 'invalid_message' })}\n`);
          continue;
        }
        if (message.type === 'oma.discover') {
          connection.write(`${announcement().toString()}\n`);
          continue;
        }

        if (message.type === 'oma.heartbeat') {
          const paired = readPairedDevice();
          if (!paired?.authToken || !tokenMatches(message.token, paired.authToken)) {
            connection.write(`${JSON.stringify({
              type: 'oma.error',
              code: 'unauthorized',
            })}\n`);
            continue;
          }
          if (!isValidDevice(message.device)) {
            connection.write(`${JSON.stringify({ type: 'oma.error', code: 'invalid_message' })}\n`);
            continue;
          }
          savePairedDevice({
            connected: true,
            computerId,
            computerName,
            authToken: paired.authToken,
            tlsFingerprint: tlsCredentials.fingerprint,
            mobileDevice: message.device ?? {},
            pairedAt: message.pairedAt ?? new Date().toISOString(),
            lastSeen: new Date().toISOString(),
          });
          connection.write(`${JSON.stringify({ type: 'oma.heartbeat.response', version: PROTOCOL_VERSION, ok: true })}\n`);
          continue;
        }

        if (message.type === 'oma.pair.revoke') {
          const paired = readPairedDevice();
          if (!paired?.authToken || !tokenMatches(message.token, paired.authToken)) {
            connection.write(`${JSON.stringify({ type: 'oma.pair.revoke.response', version: PROTOCOL_VERSION, ok: false, error: 'unauthorized' })}\n`);
            continue;
          }
          fs.unlinkSync(statePath);
          pairingCompleted = true;
          activePairingCode = null;
          connection.write(`${JSON.stringify({ type: 'oma.pair.revoke.response', version: PROTOCOL_VERSION, ok: true })}\n`);
          continue;
        }

        if (message.type === 'oma.action.request') {
          const address = connection.remoteAddress ?? 'unknown';
          const now = Date.now();
          const previous = actionAttempts.get(address);
          const attempt = previous && now - previous.startedAt < actionWindow
            ? { startedAt: previous.startedAt, count: previous.count + 1 }
            : { startedAt: now, count: 1 };
          actionAttempts.set(address, attempt);
          if (attempt.count > maximumActionsPerWindow) {
            connection.write(`${JSON.stringify({ type: 'oma.action.response', version: PROTOCOL_VERSION, requestId: message.requestId ?? null, ok: false, error: 'rate_limited' })}\n`);
            continue;
          }
          handleAction(connection, message);
          continue;
        }

        if (message.type !== 'oma.pair.request') continue;

        if (!pairingMode || pairingCompleted) {
          rejectPairing(connection, 'pairing_unavailable');
          continue;
        }
        const address = connection.remoteAddress ?? 'unknown';
        if (!isValidDevice(message.device)) {
          rejectPairing(connection, 'invalid_message');
          continue;
        }
        if (!isPairingCodeAllowed(address, String(message.code))) {
          const attempts = pairingAttempts.get(address);
          rejectPairing(
            connection,
            attempts?.count >= 5 ? 'too_many_attempts' : 'invalid_pairing_code',
          );
          continue;
        }
        acceptPairing(connection, message.device ?? {});
      } catch {
        connection.write(`${JSON.stringify({
          type: 'oma.error',
          code: 'invalid_message',
        })}\n`);
      }
    }
  });
});

server.bind(DISCOVERY_PORT, bindHost, () => {
  console.log(`Oma Connect discovery service listening on UDP ${DISCOVERY_PORT}`);
  console.log(`Advertising computer as ${computerName} (${computerId})`);
});

pairingServer.listen(SERVICE_PORT, bindHost, () => {
  console.log(`Oma Connect pairing service listening on TCP ${SERVICE_PORT}`);
});

setInterval(markStaleDeviceOffline, 5_000);
if (pairingMode) publishPairingCode();
setInterval(() => {
  if (pairingMode && !pairingCompleted && pairingCodeExpiresAt <= Date.now()) {
    publishPairingCode();
  }
  for (const [address, attempt] of pairingAttempts) {
    if (attempt.resetAt <= Date.now()) pairingAttempts.delete(address);
  }
  for (const [address, attempt] of actionAttempts) {
    if (Date.now() - attempt.startedAt >= actionWindow) actionAttempts.delete(address);
  }
}, 1000);

function shutdown() {
  server.close(() => process.exit(0));
  pairingServer.close();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
