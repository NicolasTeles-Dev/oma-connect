# Oma Connect service

This directory contains the Linux-side service distributed with the Omarchy
plugin. It provides local-network discovery, code-based pairing, heartbeats,
and authenticated actions.

## Run it manually

```sh
node service/oma-connect-service.mjs --pairing-mode --verbose
```

The service listens on UDP port `45454` and answers Flutter discovery messages
with an `oma.announce` response. It also listens on TCP port `45455` for
pairing and authenticated messages. It uses only Node.js built-ins and has no
npm dependencies. Unless `--name` is passed for manual runs, the advertised
computer name is the machine hostname.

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

Authenticated actions use the same paired token. Supported actions are:

| Action | Result |
| --- | --- |
| `lock.screen` | Locks the Omarchy session. |
| `media.play-pause` | Toggles playback on the first available MPRIS player. |
| `media.previous` | Goes to the previous track on the first available MPRIS player. |
| `media.next` | Goes to the next track on the first available MPRIS player. |
| `audio.volume.up` | Raises output volume by 5% and shows the Omarchy OSD. |
| `audio.volume.down` | Lowers output volume by 5% and shows the Omarchy OSD. |
| `audio.mute.toggle` | Toggles output mute and shows the Omarchy OSD. |
| `power.profile.power-saver` | Selects Power Saver for the active power source. |
| `power.profile.balanced` | Selects Balanced for the active power source. |
| `power.profile.performance` | Selects Performance for the active power source. |

Media actions use the session D-Bus MPRIS interface through `busctl`. If there
is no MPRIS player, the service rejects the request with `no_media_player`.
Volume actions use Omarchy's `omarchy-audio-output-volume` command.
Power profile actions use `omarchy powerprofiles set autodetect <profile>` so
Omarchy records the selected profile for the active power source.

An example screen-lock request is:

```json
{"type":"oma.action.request","version":1,"requestId":"...","token":"...","action":"lock.screen"}
```

The service responds with `oma.action.response` after the action command
finishes.

The service also accepts `--forget` to remove the saved paired device. The
plugin uses this command from its panel instead of requiring a terminal.
