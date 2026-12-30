# Oma Connect

Oma Connect links an Omarchy desktop to the Oma Connect companion app for
Android. The Omarchy plugin shows the phone's connection and battery state and
lets the phone control desktop media, output volume, power profile, and screen
lock over the local network.

The plugin is open source under the MIT license. The Android companion app is
maintained as a separate project in
[NicolasTeles-Dev/oma-connect-app](https://github.com/NicolasTeles-Dev/oma-connect-app).

## Features

- Discover an Omarchy desktop on the local network and pair with a short-lived
  six-digit code.
- Show phone connection, battery, charging, and last-seen state in the bar
  panel.
- Control MPRIS playback, output volume and mute, power profiles, and screen
  lock from the Android app.
- Send or receive plain-text clipboard content manually from the Android app.
- Protect desktop TCP traffic with TLS and a pinned SHA-256 certificate
  fingerprint.
- Pause the connection or revoke a paired phone from the desktop panel.

## Install

After Oma Connect is listed in the Omarchy plugin marketplace, install it from
the marketplace and enable **Oma Connect** in the bar. The plugin ID is
`io.github.nicolas.oma-connect`.

Until the marketplace listing is available, install the plugin manually:

```sh
git clone https://github.com/NicolasTeles-Dev/oma-connect.git \
  ~/.config/omarchy/plugins/io.github.nicolas.oma-connect
omarchy plugin validate ~/.config/omarchy/plugins/io.github.nicolas.oma-connect
omarchy plugin enable io.github.nicolas.oma-connect
omarchy bar put io.github.nicolas.oma-connect --section right
```

The desktop requires the Omarchy Quattro shell runtime, Node.js 18 or newer,
and OpenSSL. OpenSSL creates the local TLS certificate on first start. The
plugin keeps the certificate and paired-device data in
`~/.local/state/oma-connect/` with restrictive file permissions.

## Network and firewall

The desktop and Android phone must be able to reach each other on the same
local network. Allow these **inbound connections to the desktop** in the host
firewall:

| Port | Protocol | Purpose |
| --- | --- | --- |
| `45454` | UDP | Find the desktop during discovery. |
| `45455` | TCP | TLS pairing, heartbeats, status, and remote controls. |

Limit both rules to the trusted local network. Do not forward either port from
the internet. A firewall rule for UFW can look like this; replace the example
subnet with the CIDR used by your LAN:

```sh
sudo ufw allow from 192.168.1.0/24 to any port 45454 proto udp
sudo ufw allow from 192.168.1.0/24 to any port 45455 proto tcp
```

Guest Wi-Fi, client isolation, VPN routing, or a firewall can block local
discovery even when both devices use the same router. If discovery fails,
check the network's device isolation and the UDP `45454` rule first.

## Pair the Android app

1. Install and open the Oma Connect app on Android.
2. Open the plugin panel on the desktop and enable **Pairing mode**.
3. In the app, enable **Search from this phone**, search, and select the desktop.
4. Compare the SHA-256 certificate fingerprint in the app with the fingerprint
   shown in the plugin panel. Confirm the match.
5. Enter the six-digit code shown by the plugin and connect.

The code expires after five minutes, is single-use, and allows up to five
incorrect attempts per network address. The app and plugin must both support
protocol version 2.

## Connection and privacy

Discovery uses UDP on the local network. Pairing and all later TCP messages use
TLS. On first pairing, compare the fingerprint shown on both devices; the app
pins that certificate for later connections. If the desktop certificate
changes, compare the new fingerprint before pairing again.

The service sends heartbeats while the Android app is open. Android may pause
the app in the background; in that case the desktop panel marks the phone
disconnected after 30 seconds. No cloud service is used for discovery or
control.

The plugin starts and stops its bundled Node service as needed. See
[`service/README.md`](service/README.md) for the protocol, service behavior, and
supported actions.

## Development

To validate a local checkout:

```sh
omarchy plugin validate .
cd service && npm test
```
