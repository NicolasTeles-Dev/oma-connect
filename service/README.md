# Oma Connect service

This directory contains the Linux-side service distributed with the Omarchy
plugin. It provides local-network discovery, code-based pairing, TLS-protected
heartbeats, pairing revocation, desktop status, and authenticated actions.

## Run it manually

```sh
node service/oma-connect-service.mjs --pairing-mode --verbose
```

The service listens on UDP port `45454` and answers Android discovery messages
with an `oma.announce` response. It listens for TLS on TCP port `45455`. It
requires Node.js 18 or newer and OpenSSL. OpenSSL creates a local self-signed
certificate the first time it runs. Unless `--name` is passed for manual runs,
the advertised computer name is the machine hostname.

## Network and firewall

The Android phone and desktop must be able to communicate on the same local
network. Allow inbound traffic to the desktop on UDP `45454` for discovery and
TCP `45455` for TLS pairing, heartbeats, status, and remote actions. Restrict
these firewall rules to the trusted LAN; do not forward the ports from the
internet. See the main [plugin README](../README.md#network-and-firewall) for
an example UFW rule.

The service is intentionally separate from the QML panel. The panel reads
connection state and the active pairing code from this service.

## Protocol

Request:

```json
{"type":"oma.discover","version":2}
```

Response:

```json
{
  "type": "oma.announce",
  "version": 2,
  "id": "stable-computer-id",
  "name": "My Omarchy",
  "port": 45455,
  "tlsFingerprint": "64-hex-character-SHA-256-fingerprint"
}
```

Pairing request:

```json
{"type":"oma.pair.request","version":2,"code":"482913","device":{"name":"My phone"}}
```

Pairing mode generates a random six-digit code and shows it with the certificate
fingerprint in the Omarchy panel. The user compares that fingerprint with the
Android app before entering the code. A code expires after five minutes, is
consumed after a successful pairing, and allows at most five incorrect attempts
per remote network address during its lifetime. A successful request receives
a one-time pairing token over TLS:

```json
{"type":"oma.pair.accepted","version":2,"computerId":"...","computerName":"My Omarchy","token":"..."}
```

The service stores the paired device and token at
`~/.local/state/oma-connect/paired-device.json` with restrictive permissions.
The TLS private key is stored in the same directory with mode `0600`. The app
pins the SHA-256 certificate fingerprint after the user confirms it at first
pairing. A changed certificate requires another fingerprint comparison.

The Android app sends `oma.heartbeat` messages while it is running in the
foreground. The service updates `lastSeen` on each heartbeat so the panel can
distinguish a live app from a device that was paired previously. If no
heartbeat arrives for 30 seconds, the service marks the device as disconnected.

Authenticated actions use the same paired token. Supported actions are:

| Action | Result |
| --- | --- |
| `lock.screen` | Locks the Omarchy session. |
| `media.play-pause` | Toggles playback on the selected MPRIS player (first available by default). |
| `media.previous` | Goes to the previous track on the selected player (first available by default). |
| `media.next` | Goes to the next track on the selected player (first available by default). |
| `audio.volume.up` | Raises output volume by 5% and shows the Omarchy OSD. |
| `audio.volume.down` | Lowers output volume by 5% and shows the Omarchy OSD. |
| `audio.volume.set` | Moves the output to a validated 0–100% level and shows the OSD. |
| `audio.mute.toggle` | Toggles output mute and shows the Omarchy OSD. |
| `power.profile.power-saver` | Selects Power Saver for the active power source. |
| `power.profile.balanced` | Selects Balanced for the active power source. |
| `power.profile.performance` | Selects Performance for the active power source. |
| `clipboard.read` | Returns up to 8 KB of plain text from the desktop clipboard. |
| `clipboard.write` | Writes up to 8 KB of plain text to the desktop clipboard. |
| `system.status` | Returns current volume, mute, power profile, and available MPRIS players. |

Media actions use the session D-Bus MPRIS interface through `busctl`. If there
is no MPRIS player, the service rejects the request with `no_media_player`.
Volume actions use Omarchy's `omarchy-audio-output-volume` command.
Power profile actions use `omarchy powerprofiles set autodetect <profile>` so
Omarchy records the selected profile for the active power source.
Clipboard actions use `wl-paste` and `wl-copy` with fixed arguments. They are
explicit user requests over the authenticated TLS channel; the service does
not poll or monitor clipboard changes. Text is limited to 8 KB.

An example screen-lock request is:

```json
{"type":"oma.action.request","version":2,"requestId":"...","token":"...","action":"lock.screen"}
```

The service responds with `oma.action.response` after the action command
finishes.

The service accepts `oma.pair.revoke` to remove the saved pairing through the
authenticated TLS connection. It also accepts `--forget` for the plugin panel.

The TCP service rejects protocol versions it does not support, caps input lines
at 64 KiB, limits simultaneous connections, and rate-limits actions per remote
address. Desktop commands have timeouts and return structured errors.
