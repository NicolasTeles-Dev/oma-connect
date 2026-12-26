# Oma Connect

Omarchy Quattro bar widget and local connection service for the Oma Connect
Flutter app. The plugin discovers the phone on the local network, displays its
connection and battery state, and can lock the computer from an authenticated
mobile action.

## Install for development

Copy or clone this directory into:

```sh
~/.config/omarchy/plugins/io.github.nicolas.oma-connect
```

Then validate and enable the plugin:

```sh
omarchy plugin validate ~/.config/omarchy/plugins/io.github.nicolas.oma-connect
omarchy plugin enable io.github.nicolas.oma-connect
omarchy bar put io.github.nicolas.oma-connect --section right
```

The plugin requires the Omarchy Quattro shell runtime and Node.js. Open its bar
panel and enable **Pairing mode**. A six-digit code appears on the computer;
choose the computer in the mobile app and enter that code. The code expires after
five minutes and accepts up to five incorrect attempts per network address.

Pairing codes and later authenticated messages travel over the local network
without transport encryption. Use a trusted private network for testing.

The panel starts and stops the bundled Node service with pairing mode and keeps
it running while a phone is paired. See [`service/README.md`](service/README.md)
for the protocol details.
