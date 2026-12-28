import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const servicePath = fileURLToPath(new URL('../oma-connect-service.mjs', import.meta.url));
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitUntilReady(service, statePath) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (service.exitCode !== null) throw new Error('Service exited during startup.');
    try {
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (state.pairingCode && state.tlsFingerprint) return state;
    } catch {
      // Wait for the pairing state to be written.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for the local service.');
}

async function exchange(port, message) {
  let socket;
  let lastError;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
    try {
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      break;
    } catch (error) {
      lastError = error;
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (!socket || !socket.authorized && !socket.encrypted) throw lastError;
  const response = new Promise((resolve, reject) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline >= 0) resolve(JSON.parse(buffer.slice(0, newline)));
    });
    socket.once('error', reject);
  });
  socket.write(`${JSON.stringify(message)}\n`);
  try {
    return await response;
  } finally {
    socket.destroy();
  }
}

test('TLS pairing, heartbeat, status, and revocation work end to end', async (t) => {
  const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'oma-connect-test-'));
  const statePath = path.join(stateHome, 'oma-connect', 'paired-device.json');
  const port = await freePort();
  const service = spawn(process.execPath, [servicePath, '--pairing-mode', '--name', 'Test Omarchy'], {
    env: {
      ...process.env,
      XDG_STATE_HOME: stateHome,
      OMA_CONNECT_BIND_HOST: '127.0.0.1',
      OMA_CONNECT_DISCOVERY_PORT: String(await freePort()),
      OMA_CONNECT_SERVICE_PORT: String(port),
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    service.kill('SIGTERM');
    if (service.exitCode === null) {
      await new Promise((resolve) => service.once('exit', resolve));
    }
    fs.rmSync(stateHome, { recursive: true, force: true });
  });

  const state = await waitUntilReady(service, statePath);
  const peer = await new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
    socket.once('secureConnect', () => {
      resolve(socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase());
      socket.destroy();
    });
    socket.once('error', reject);
  });
  assert.equal(peer, state.tlsFingerprint);

  const wrongVersion = await exchange(port, {
    type: 'oma.pair.request',
    version: 99,
    code: state.pairingCode,
  });
  assert.equal(wrongVersion.code, 'invalid_message');

  const paired = await exchange(port, {
    type: 'oma.pair.request',
    version: 2,
    code: state.pairingCode,
    device: { name: 'Test phone', platform: 'Android' },
  });
  assert.equal(paired.type, 'oma.pair.accepted');
  assert.equal(typeof paired.token, 'string');

  const heartbeat = await exchange(port, {
    type: 'oma.heartbeat',
    version: 2,
    token: paired.token,
    device: { name: 'Test phone', platform: 'Android', battery: 80, charging: false },
  });
  assert.equal(heartbeat.ok, true);

  const status = await exchange(port, {
    type: 'oma.action.request',
    version: 2,
    requestId: 'test-status',
    token: paired.token,
    action: 'system.status',
  });
  assert.equal(status.ok, true);
  assert.ok(Array.isArray(status.data.mediaPlayers));

  const invalidVolume = await exchange(port, {
    type: 'oma.action.request',
    version: 2,
    requestId: 'test-invalid-volume',
    token: paired.token,
    action: 'audio.volume.set',
    volumePercent: 101,
  });
  assert.equal(invalidVolume.ok, false);
  assert.equal(invalidVolume.error, 'invalid_message');

  const revoked = await exchange(port, {
    type: 'oma.pair.revoke',
    version: 2,
    token: paired.token,
  });
  assert.equal(revoked.ok, true);
  assert.equal(fs.existsSync(statePath), false);
});
