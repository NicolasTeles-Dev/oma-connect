# Oma Connect service

This directory contains the Linux-side service distributed with the Omarchy
plugin. It provides local-network discovery, code-based pairing, heartbeats,
and authenticated actions.

## Run it manually

```sh
node service/oma-connect-service.mjs --name "My Omarchy" --pairing-mode --verbose
```

The service listens on UDP port `45454` and answers Flutter discovery messages
with an `oma.announce` response. It also listens on TCP port `45455` for
pairing and authenticated messages. It uses only Node.js built-ins and has no
npm dependencies.

The service is intentionally separate from the QML panel. The panel reads
connection state and the active pairing code from this service.

## Protocol

Request:

```json
{"type":"oma.discover","version":1}
```

Response:

```json
{
  "type": "oma.announce",
  "version": 1,
  "id": "stable-computer-id",
  "name": "My Omarchy",
  "port": 45455
}
```

Pairing request:

```json
{"type":"oma.pair.request","version":1,"code":"482913","device":{"name":"My phone"}}
```

Pairing mode generates a random six-digit code and shows it in the Omarchy
panel. The app must send that code to pair. A code expires after five minutes,
is consumed after a successful pairing, and allows at most five incorrect
attempts per remote network address during its lifetime. A successful request
receives a one-time pairing token:

```json
{"type":"oma.pair.accepted","version":1,"computerId":"...","computerName":"My Omarchy","token":"..."}
```

The service stores the paired device and token at
`~/.local/state/oma-connect/paired-device.json` with restrictive permissions.
Heartbeats must include this token; unauthenticated heartbeats are rejected.
The code and token are sent over the local network without transport
encryption, so pairing should happen on a trusted private network.

The mobile app sends `oma.heartbeat` messages while it is running. The service
updates `lastSeen` on each heartbeat so the panel can distinguish a live app
from a device that was paired previously. If no heartbeat arrives for 30
seconds, the service marks the device as disconnected.

Authenticated actions use the same paired token. The first supported action is
screen locking:

```json
{"type":"oma.action.request","version":1,"requestId":"...","token":"...","action":"lock.screen"}
```

The response is an `oma.action.response` with `ok: true` after
`omarchy-system-lock` succeeds.

The service also accepts `--forget` to remove the saved paired device. The
plugin uses this command from its panel instead of requiring a terminal.
