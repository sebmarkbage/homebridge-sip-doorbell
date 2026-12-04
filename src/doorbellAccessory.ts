import type { DoorbellController, PlatformAccessory } from 'homebridge';

import type { DoorbellConfig } from './config.js';
import type { SipDoorbellPlatform } from './platform.js';
import { PLUGIN_NAME } from './settings.js';
import { SipClient } from './sipClient.js';
import { StreamingDelegate } from './streamingDelegate.js';
import { Talkback } from './talkback.js';

/**
 * A single Doorbell Camera accessory. Uses HAP's DoorbellController, which adds the
 * Doorbell service (programmable switch event) on top of the camera RTP management.
 */
export class DoorbellCameraAccessory {
  private readonly controller: DoorbellController;
  private readonly sip: SipClient;

  constructor(
    private readonly platform: SipDoorbellPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly config: DoorbellConfig,
  ) {
    const { hap } = platform.api;
    const log = platform.log;

    accessory.on('identify', () => {
      log.info('%s identified!', accessory.displayName);
    });

    accessory.getService(hap.Service.AccessoryInformation)!
      .setCharacteristic(hap.Characteristic.Manufacturer, config.manufacturer ?? 'Homebridge')
      .setCharacteristic(hap.Characteristic.Model, config.model ?? PLUGIN_NAME)
      .setCharacteristic(hap.Characteristic.SerialNumber, config.serialNumber ?? accessory.UUID);

    this.sip = new SipClient(log, accessory.displayName, config);
    const talkback = new Talkback(this.sip, log, accessory.displayName);
    this.sip.on('call', () => {
      this.ring();
      // Someone may already be holding Talk, e.g. from an earlier call.
      if (talkback.isTalking) {
        talkback.answer();
      }
    });

    const delegate = new StreamingDelegate(hap, log, accessory.displayName, config, this.sip, talkback, {
      videoProcessor: platform.config.videoProcessor,
      debug: platform.config.debug ?? false,
    });

    this.controller = new hap.DoorbellController({
      cameraStreamCount: config.maxStreams ?? 2, // HomeKit requires at least 2 streams, but 1 is also just fine
      delegate,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          codec: {
            profiles: [hap.H264Profile.BASELINE, hap.H264Profile.MAIN, hap.H264Profile.HIGH],
            levels: [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0],
          },
          resolutions: [
            [1920, 1080, 30], // width, height, framerate
            [1600, 1200, 30],
            [1280, 960, 30],
            [1280, 720, 30],
            [1024, 768, 30],
            [640, 480, 30],
            [640, 360, 30],
            [480, 360, 30],
            [480, 270, 30],
            [320, 240, 30],
            [320, 240, 15], // Apple Watch requires this configuration
            [320, 180, 30],
          ],
        },
        // The SIP call's audio, and Talk audio back to it. AAC-ELD is what iOS reliably
        // exchanges with ffmpeg; the call is only 8kHz G.711, so 16kHz is plenty.
        audio: {
          twoWayAudio: true,
          codecs: [{ type: hap.AudioStreamingCodecType.AAC_ELD, samplerate: hap.AudioStreamingSamplerate.KHZ_16 }],
        },
      },
    });
    delegate.controller = this.controller;

    accessory.configureController(this.controller);

    this.sip.start();
  }

  /**
   * Hangs up and disconnects from SIP. Called when Homebridge shuts down.
   */
  shutdown(): Promise<void> {
    return this.sip.stop();
  }

  /**
   * Fires a doorbell press event in HomeKit.
   */
  ring() {
    this.platform.log.info('%s: ding dong', this.accessory.displayName);
    this.controller.ringDoorbell();
  }
}
