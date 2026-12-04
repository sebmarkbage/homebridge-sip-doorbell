import type { PlatformConfig } from 'homebridge';

/**
 * Per-doorbell config. Mirrors `cameras.items` in config.schema.json.
 */
export interface DoorbellConfig {
  /** Name of the camera as shown in HomeKit. */
  name: string;
  /** Stable identifier for this doorbell. Defaults to the name. */
  id?: string;

  // Branding
  manufacturer?: string;
  model?: string;
  serialNumber?: string;

  // Camera
  /** URL of the camera stream. Can be an RTSP or HTTP stream. */
  cameraURL?: string;
  /** ffmpeg input format of `cameraURL`, passed as `-f`. Auto-detected if unset. */
  cameraFormat?: string;
  /** URL of a still image from the camera. If not set, a still is generated from `cameraURL`. */
  cameraStillImageURL?: string;

  // Video options
  /** Maximum number of concurrent streams to this camera. */
  maxStreams?: number;
  /** Maximum video width. 0 = use the source resolution. Unset = whatever HomeKit requests. */
  maxWidth?: number;
  /** Maximum video height. 0 = use the source resolution. Unset = whatever HomeKit requests. */
  maxHeight?: number;
  /** Maximum frame rate. 0 = use the source frame rate. Unset = whatever HomeKit requests. */
  maxFPS?: number;
  /** Maximum bitrate in kbit/s. Unset = whatever HomeKit requests. */
  maxBitrate?: number;
  /** Override HomeKit's requested settings with the configured maximums. */
  forceMax?: boolean;
  /** H.264 encoder for video sent to HomeKit, e.g. `libx264`, `h264_videotoolbox` or `copy`. */
  vcodec?: string;
  /** RTP packet size in bytes. Unset = the MTU HomeKit requests. */
  packetSize?: number;
  /** Comma-delimited extra ffmpeg video filters. Including `none` disables the default filters. */
  videoFilter?: string;
  /** Extra options passed to the video encoder, e.g. `-preset ultrafast -tune zerolatency`. */
  encoderOptions?: string;

  // SIP
  /** SIP registrar to connect to. If unset, listens locally for P2P SIP calls. */
  sipServerIP?: string;
  /** Port of the SIP registrar, or the local port to listen on for P2P calls. Default 5060. */
  sipServerPort?: number;
  /** Username for the SIP registrar, or the username that receives P2P calls. */
  sipUsername?: string;
  /** Password for the SIP registrar. */
  sipPassword?: string;
  /** Comma-separated IPs to accept SIP requests from. Empty or unset = any IP. */
  sipAllowedIps?: string;
  /** Default `UDP`. */
  sipTransport?: 'UDP' | 'TCP';
  /** Default `PCMU`. */
  sipAudioCodec?: 'PCMU' | 'PCMA';
  /** DTMF digits to send to answer a call when Talk is pressed. */
  answerDTMF?: string;
  /** DTMF digits to send before hanging up, 5s after Talk is released. */
  hangupDTMF?: string;

  // Lock
  /** Name of the lock accessory. Defaults to the camera name + " Lock". */
  lockName?: string;
  /** DTMF digits that unlock the door. If set, a lock accessory is added. Only works during a call. */
  unlockDTMF?: string;
}

/**
 * Platform config. Mirrors config.schema.json.
 */
export interface SipDoorbellPlatformConfig extends PlatformConfig {
  cameras?: DoorbellConfig[];
  /** Path to a custom ffmpeg binary. */
  videoProcessor?: string;
  /** Log ffmpeg output. */
  debug?: boolean;
}
