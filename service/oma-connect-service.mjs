#!/usr/bin/env node

import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const DISCOVERY_PORT = 45454;
const SERVICE_PORT = 45455;
const PROTOCOL_VERSION = 1;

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
const heartbeatTimeout = 30_000;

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
  });
  log('Published a new five-minute pairing code');
}

function markStaleDeviceOffline() {
  const state = readPairedDevice();
  if (!state || state.connected !== true || !state.lastSeen) return;

  if (Date.now() - Date.parse(state.lastSeen) > heartbeatTimeout) {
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

  if (!paired?.authToken || message.token !== paired.authToken) {
    respond(false, {}, 'unauthorized');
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
  const fixedAction = Object.hasOwn(fixedActions, message.action)
    ? fixedActions[message.action]
    : null;
  let command = fixedAction?.[0];
  let commandArgs = fixedAction?.[1];

  if (Object.hasOwn(mediaMethods, message.action)) {
    let players;
    try {
      const output = childProcess.execFileSync(
        'busctl',
        ['--user', 'list', '--no-pager', '--no-legend'],
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      players = output
        .split('\n')
        .map((line) => line.trim().split(/\s+/)[0])
        .filter((name) => /^org\.mpris\.MediaPlayer2\.[A-Za-z0-9_.-]+$/.test(name));
    } catch (error) {
      log(`Could not list MPRIS players: ${error.message}`);
      respond(false, {}, 'media_unavailable');
      return;
    }
    if (players.length === 0) {
      respond(false, {}, 'no_media_player');
      return;
    }
    command = 'busctl';
    commandArgs = [
      '--user',
      'call',
      players[0],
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
  const actionProcess = childProcess.spawn(command, commandArgs, {
    stdio: 'ignore',
  });
  actionProcess.once('error', (error) => {
    log(`Action failed: ${error.message}`);
    respond(false, {}, 'action_unavailable');
  });
  actionProcess.once('exit', (code) => {
    if (code === 0) respond(true, { action: message.action });
    else {
      log(`Action exited with code ${code}`);
      respond(false, {}, 'action_failed');
    }
  });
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
  }));
}

function isDiscoveryRequest(data) {
  try {
    const message = JSON.parse(data.toString('utf8'));
    return message?.type === 'oma.discover';
  } catch {
    return false;
  }
}

const server = dgram.createSocket('udp4');
const pairingServer = net.createServer();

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

pairingServer.on('connection', (connection) => {
  let buffer = '';

  connection.setEncoding('utf8');
  connection.on('data', (chunk) => {
    buffer += chunk;
    const messages = buffer.split('\n');
    buffer = messages.pop() ?? '';

    for (const rawMessage of messages) {
      if (!rawMessage.trim()) continue;

      try {
        const message = JSON.parse(rawMessage);
        if (message.type === 'oma.discover') {
          connection.write(`${announcement().toString()}\n`);
          continue;
        }

        if (message.type === 'oma.heartbeat') {
          const paired = readPairedDevice();
          if (!paired?.authToken || message.token !== paired.authToken) {
            connection.write(`${JSON.stringify({
              type: 'oma.error',
              code: 'unauthorized',
            })}\n`);
            continue;
          }
          savePairedDevice({
            connected: true,
            computerId,
            computerName,
            authToken: paired.authToken,
            mobileDevice: message.device ?? {},
            pairedAt: message.pairedAt ?? new Date().toISOString(),
            lastSeen: new Date().toISOString(),
          });
          continue;
        }

        if (message.type === 'oma.action.request') {
          handleAction(connection, message);
          continue;
        }

        if (message.type !== 'oma.pair.request') continue;

        if (!pairingMode || pairingCompleted) {
          rejectPairing(connection, 'pairing_unavailable');
          continue;
        }
        if (!/^\d{6}$/.test(String(message.code ?? ''))) {
          rejectPairing(connection, 'invalid_pairing_code');
          continue;
        }
        const address = connection.remoteAddress ?? 'unknown';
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

server.bind(DISCOVERY_PORT, '0.0.0.0', () => {
  console.log(`Oma Connect discovery service listening on UDP ${DISCOVERY_PORT}`);
  console.log(`Advertising computer as ${computerName} (${computerId})`);
});

pairingServer.listen(SERVICE_PORT, '0.0.0.0', () => {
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
}, 1000);

function shutdown() {
  server.close(() => process.exit(0));
  pairingServer.close();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
