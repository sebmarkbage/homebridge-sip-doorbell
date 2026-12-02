# Homebridge SIP Doorbell

A [Homebridge](https://homebridge.io) plugin that exposes one or more SIP doorbells to HomeKit as **Doorbell Camera** accessories (doorbell press notifications plus live video and snapshots).

> Status: early development. Streaming currently uses an ffmpeg test pattern as the video source.

## Configuration

Configure it in the Homebridge UI, or add a platform to your `config.json`:

```json
{
  "platforms": [
    {
      "platform": "SipDoorbell",
      "name": "SIP Doorbell",
      "cameras": [
        { "name": "Front Door" },
        { "name": "Back Door", "id": "back-door", "manufacturer": "Acme", "model": "D100" }
      ]
    }
  ]
}
```

| Option | Description |
| --- | --- |
| `cameras[].name` | Name of the doorbell in HomeKit (required). |
| `cameras[].id` | Stable unique id. Defaults to `name`. Set it if you want to rename a doorbell without HomeKit treating it as a new accessory. |
| `cameras[].manufacturer` / `model` / `serialNumber` | Shown in the accessory details in the Home app. |
| `videoProcessor` | Path to a custom ffmpeg binary. Defaults to the one from [`ffmpeg-for-homebridge`](https://github.com/homebridge/ffmpeg-for-homebridge), falling back to `ffmpeg` on `PATH`. |
| `debug` | Log ffmpeg output. |

Doorbells removed from the config are removed from HomeKit on the next restart.

## Development

Requires Node.js 22 or later. The project is set up for [VS Code](https://code.visualstudio.com/) with the [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) extension.

```shell
npm install
```

| Script | Description |
| --- | --- |
| `npm run build` | Compile TypeScript from `src/` into `dist/`. |
| `npm run lint` | Lint with ESLint (fails on warnings). |
| `npm run watch` | Build, `npm link` the plugin, and run a local Homebridge instance with nodemon. It rebuilds and restarts on any change in `src/`. |
| `npm run dev:reset` | Wipe the local Homebridge instance (pairing, cached accessories, Config UI state) and start fresh with a new bridge identity. |

### Local Homebridge instance

`npm run watch` runs Homebridge with `test/hbConfig/` as its storage directory. That directory is git-ignored and created from [`test/config.json`](./test/config.json) on first run. Edit `test/config.json` to change the default dev setup, then run `npm run dev:reset` to apply it.

- Pair the bridge from the Home app with setup code `031-45-154`.
- The Homebridge Config UI is available at http://localhost:8581 (no login), which is handy for trying out `config.schema.json`.

`npm run dev:reset` generates a new random bridge username (MAC address) each time, so iOS sees a brand new bridge and doesn't get stuck on a stale pairing. Remove the old bridge from the Home app after a reset.

### Project layout

- [`src/index.ts`](./src/index.ts): registers the platform with Homebridge.
- [`src/platform.ts`](./src/platform.ts): creates, restores and removes one accessory per configured doorbell.
- [`src/doorbellAccessory.ts`](./src/doorbellAccessory.ts): a Doorbell Camera accessory using HAP's `DoorbellController`. Call `ring()` to send a doorbell press to HomeKit.
- [`src/streamingDelegate.ts`](./src/streamingDelegate.ts): ffmpeg-based snapshots and SRTP video streaming.
- [`src/settings.ts`](./src/settings.ts): plugin and platform names.
- [`config.schema.json`](./config.schema.json): config form for the Homebridge UI.

### Publishing

Bump the version with `npm version patch|minor|major`, then `npm publish`. `prepublishOnly` lints and builds first. Remove `"private": true` from `package.json` before the first publish.

## License

[MIT](./LICENSE) © Sebastian Markbåge
