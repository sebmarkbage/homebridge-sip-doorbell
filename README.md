# Homebridge SIP Doorbell

A [Homebridge](https://homebridge.io) plugin that exposes SIP compatible doorbells or intercoms along with a camera feed to HomeKit as **Doorbell Camera** accessories.

It connects to a SIP server and listens for calls. When a call is received, the doorbell rings on HomeKit devices such as HomePods. When the Talk button is pressed on the Camera feed, the SIP call is answered. An optional Lock accessory is registered to send a DTMF command through the SIP stream to unlock the door. When the Talk stream is no longer active, the call is hung up.

It's inspired by the approach in [`spbroot/sipdoorbell`](https://github.com/spbroot/sipdoorbell) but as a single contained plugin using a JS SIP implementation for easy installation.

> Status: early development. Streaming uses `cameraURL` as the video source if set, otherwise a black screen.

## Configuration

Configure it in the Homebridge UI, or add a platform to your `config.json`:

```json
{
  "platforms": [
    {
      "platform": "SipDoorbell",
      "name": "SIP Doorbell",
      "cameras": [
        {
          "name": "Front Door",
          "cameraURL": "rtsp://192.168.1.20:554/stream1",
          "sipServerIP": "192.168.1.1",
          "sipUsername": "homebridge",
          "sipPassword": "secret",
          "unlockDTMF": "#"
        }
      ]
    }
  ]
}
```

Each entry in `cameras` is one doorbell with the following options. Only `name` is required.

| Option | Description |
| --- | --- |
| `name` | Name of the doorbell in HomeKit. |
| `id` | Stable unique id. Defaults to `name`. Set it if you want to rename a doorbell without HomeKit treating it as a new accessory. |
| `manufacturer` / `model` / `serialNumber` | Shown in the accessory details in the Home app. |
| `cameraURL` | URL of the camera stream. Can be an RTSP or HTTP stream. |
| `cameraStillImageURL` | URL of a still image from the camera. If not set, a still is taken from `cameraURL`. |

**Video options**

| Option | Description |
| --- | --- |
| `cameraFormat` | ffmpeg input format of `cameraURL`, e.g. `rtsp`, `mjpeg` or `h264`. Auto-detected if not set. |
| `maxStreams` | Maximum number of concurrent streams to this camera (e.g. `2`). |
| `maxWidth` / `maxHeight` | Maximum video size sent to HomeKit (e.g. `1280` × `720`). `0` uses the source resolution. If not set, any size HomeKit requests is used. |
| `maxFPS` | Maximum frame rate (e.g. `30`). `0` uses the source frame rate. If not set, any frame rate HomeKit requests is used. |
| `maxBitrate` | Maximum bitrate in kbit/s (e.g. `299`). If not set, any bitrate HomeKit requests is used. |
| `forceMax` | Override the settings HomeKit requests with the maximums above. |
| `vcodec` | H.264 encoder for video sent to HomeKit (e.g. `libx264`, `h264_omx`, `h264_videotoolbox`, or `copy`). Use a hardware-accelerated encoder if one is available. `copy` passes the camera's H.264 video through as-is, without scaling or frame rate and bitrate limits. |
| `packetSize` | RTP packet size in bytes. Defaults to the MTU requested by HomeKit (usually 1378 on IPv4, 1228 on IPv6). Try a smaller value if video is choppy. |
| `videoFilter` | Comma-delimited list of additional ffmpeg video filters. Including `none` disables the default filters. |
| `encoderOptions` | Options passed to the video encoder (e.g. `-preset ultrafast -tune zerolatency`). |

**SIP**

| Option | Description |
| --- | --- |
| `sipServerIP` | SIP registrar IP or domain to connect to. If left blank, a port is opened locally to receive P2P SIP calls to Homebridge. |
| `sipServerPort` | Port of the SIP registrar, or the local port to listen on for P2P calls. Default `5060`. |
| `sipUsername` | Username for the SIP registrar (required when `sipServerIP` is set). For P2P calls, only calls to this username (e.g. `sip:door@<homebridge-ip>`) are accepted; if left blank, any call is accepted. |
| `sipPassword` | Password for the SIP registrar. Not used for P2P calls. |
| `sipAllowedIps` | Comma-separated list of IP addresses allowed to send SIP requests, e.g. the doorbell's IP, or the SIP server's when using `sipServerIP`. Others get `403 Forbidden`. If empty, any IP is allowed. |
| `sipTransport` | `UDP` (default) or `TCP`. |
| `sipAudioCodec` | `PCMU` (default) or `PCMA`. |
| `answerDTMF` | DTMF digits to send to answer a call, if the doorbell expects one. The call is answered when Talk is pressed after an incoming call. |
| `hangupDTMF` | DTMF digits to send to end a call, if the doorbell expects one. The call is hung up automatically when the Talk stream stops. |

**Lock**

| Option | Description |
| --- | --- |
| `unlockDTMF` | DTMF digits that unlock the door. If set, a lock accessory is added to HomeKit. Put it in the same room as the camera so it appears with the camera view. It only works during a call. |
| `lockName` | Name of the lock accessory. Defaults to the doorbell name + "Lock". |

**Platform options**

| Option | Description |
| --- | --- |
| `videoProcessor` | Path to a custom ffmpeg binary. Defaults to the one from [`ffmpeg-for-homebridge`](https://github.com/homebridge/ffmpeg-for-homebridge), falling back to `ffmpeg` on `PATH`. |
| `debug` | Log ffmpeg output. |

Doorbells removed from the config are removed from HomeKit on the next restart.

Only one call per doorbell is handled at a time; other callers get a busy signal. With a SIP server, Homebridge registers from a random local port and keeps the registration alive. With P2P, make sure `sipServerPort` isn't used by anything else, and that each doorbell in P2P mode has its own port.

## Development

Requires Node.js 22 or later. The project is set up for [VS Code](https://code.visualstudio.com/) with the [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) extension.

```shell
npm install
```

| Script | Description |
| --- | --- |
| `npm run build` | Compile TypeScript from `src/` into `dist/`. |
| `npm run lint` | Lint with ESLint (fails on warnings). |
| `npm run watch` | Build and run a local Homebridge in debug mode with nodemon. It rebuilds and restarts on any change in `src/`. |
| `npm run dev:reset` | Wipe the local Homebridge instance (pairing, cached accessories) and start fresh with a new bridge identity. |

### Local Homebridge instance

`npm run watch` runs the project's own copy of Homebridge with `test/hbConfig/` as its storage directory and loads the plugin straight from this folder (`-P .`). `test/hbConfig/` is git-ignored and created from [`test/config.json`](./test/config.json) on first run. Edit `test/config.json` to change the default dev setup, then run `npm run dev:reset` to apply it.

- Pair the bridge from the Home app with the QR code in the log, or with setup code `031-45-154`.
- The dev bridge uses port 51827, so it can run alongside a global Homebridge on the default port 51826.

`npm run dev:reset` generates a new random bridge username (MAC address) each time, so iOS sees a brand new bridge and doesn't get stuck on a stale pairing. Remove the old bridge from the Home app after a reset.


### Publishing

Bump the version with `npm version patch|minor|major`, then `npm publish`. `prepublishOnly` lints and builds first. Remove `"private": true` from `package.json` before the first publish.

## License

[MIT](./LICENSE) © Sebastian Markbåge
