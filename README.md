<img src="icon.png" width="96" alt="Nimbus logo">

# Nimbus

Give ChatGPT, Claude, Gemini, and other AI apps access to your vault through [Nimbus](https://nimbus.heyswapnil.in), and keep every device in live sync.

- Edits from your devices and from your AI apps show up in seconds.
- See who else has a note open and who holds the edit lock.
- Offline edits sync when you are back online. If the same lines changed in two places, you choose what to keep.
- Notes and attachments: images, PDFs, and canvases.
- Daily backups, kept in the cloud and on the device.

## What you need

- A free Nimbus account at [nimbus.heyswapnil.in](https://nimbus.heyswapnil.in). Sign in with Google.
- Desktop or mobile. Windows, macOS, Linux, Android, iPhone, and iPad all work.

## Set up

1. Install Nimbus from Community plugins and turn it on.
2. On the Nimbus dashboard, click Connect Obsidian. The link opens Obsidian and signs the plugin in.
3. Repeat on each device.

Turn off other sync tools for the same vault, such as Obsidian Sync, so they do not write the same files twice.

## Network use and accounts

This plugin needs a Nimbus account. It sends your notes and attachments to the Nimbus server you connect, which stores them in a folder it creates in your Google Drive and makes them available to the AI apps you connect. It sends nothing anywhere else and has no telemetry.

Privacy policy: [nimbus.heyswapnil.in/privacy](https://nimbus.heyswapnil.in/privacy)

## Source

The full plugin source is in this repository. Each release is built from its tagged commit by GitHub Actions, which attaches `main.js`, `manifest.json` and `styles.css` with build provenance attestations.

To build it yourself:

```
npm ci
npm run build
```

Check a downloaded file against its release:

```
gh attestation verify main.js --repo swapnilsubhashpatil/nimbus-obsidian
```

## License

MIT
