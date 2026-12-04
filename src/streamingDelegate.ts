import type { ChildProcess } from 'node:child_process';

import { defaultFfmpegPath, FfmpegProcess } from '@homebridge/camera-utils';
import type {
  CameraController,
  CameraStreamingDelegate,
  HAP,
  Logging,
  PrepareStreamCallback,
  PrepareStreamRequest,
  PrepareStreamResponse,
  SnapshotRequest,
  SnapshotRequestCallback,
  SRTPCryptoSuites,
  StreamingRequest,
  StreamRequestCallback,
  StreamSessionIdentifier,
} from 'homebridge';

import type { DoorbellConfig } from './config.js';
import type { SipClient } from './sipClient.js';

type SessionInfo = {
  address: string; // address of the HAP controller

  videoPort: number;
  videoCryptoSuite: SRTPCryptoSuites; // should be saved if multiple suites are supported
  videoSRTP: Buffer; // key and salt concatenated
  videoSSRC: number; // rtp synchronisation source
};

/**
 * FfmpegProcess doesn't listen for the child's 'error' event, so a failure to spawn
 * (e.g. a bad ffmpeg path) would otherwise surface as an uncaught exception and take
 * down Homebridge. Spawn errors are emitted asynchronously, so attaching here is in time.
 */
function onSpawnError(ffmpeg: FfmpegProcess, handler: (error: Error) => void): void {
  (ffmpeg as unknown as { ff: ChildProcess }).ff.on('error', handler);
}

/**
 * Fit the source within the requested size, preserving its aspect ratio.
 * Dimensions are kept even since H.264 with yuv420p requires it.
 */
function scaleFilter(width: number, height: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

/**
 * Apply a configured maximum to a value requested by HomeKit. Unset maximums leave the request as-is.
 * Otherwise the maximum is used if the request exceeds it, or always when `force` is set.
 */
function applyMax(requested: number, max: number | undefined, force: boolean | undefined): number {
  return max !== undefined && (force || requested > max) ? max : requested;
}

export interface StreamingDelegateOptions {
  videoProcessor?: string;
  debug: boolean;
}

/**
 * Streams video to HomeKit using ffmpeg.
 *
 * Streams `cameraURL` if configured, otherwise a black screen.
 */
export class StreamingDelegate implements CameraStreamingDelegate {
  controller?: CameraController;

  private readonly videoProcessor: string;

  // keep track of sessions
  private readonly pendingSessions: Map<StreamSessionIdentifier, SessionInfo> = new Map();
  private readonly ongoingSessions: Map<StreamSessionIdentifier, FfmpegProcess> = new Map();

  constructor(
    private readonly hap: HAP,
    private readonly log: Logging,
    private readonly name: string,
    private readonly config: DoorbellConfig,
    // Not used yet. Will answer the current call when Talk is pressed and hang it up when the stream ends.
    private readonly sip: SipClient,
    private readonly options: StreamingDelegateOptions,
  ) {
    this.videoProcessor = options.videoProcessor || defaultFfmpegPath;
  }

  handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    const snapshotBuffers: Buffer[] = [];
    let done = false;
    const finish = (error?: Error, buffer?: Buffer) => {
      if (!done) {
        done = true;
        callback(error, buffer);
      }
    };

    const { width, height } = request;
    // Prefer the still image URL, then the first frame of the camera stream, then a black frame.
    const { cameraStillImageURL, cameraURL } = this.config;
    const scale = ['-map', '0:v:0', '-vf', scaleFilter(width, height)];
    const input = cameraStillImageURL
      ? ['-i', cameraStillImageURL, ...scale]
      : cameraURL
        ? [...this.cameraInput(cameraURL), ...scale]
        : ['-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}`];

    const ffmpeg = new FfmpegProcess({
      ffmpegPath: this.videoProcessor,
      ffmpegArgs: ['-hide_banner', ...input, '-frames:v', '1', '-f', 'mjpeg', '-'],
      logger: this.ffmpegLogger,
      logLabel: 'SNAPSHOT',
      stdoutCallback: (data: Buffer) => snapshotBuffers.push(data),
      exitCallback: (code, signal) => {
        if (signal) {
          finish(new Error('Snapshot process was killed with signal ' + signal));
        } else if (code === 0) {
          this.log.debug('[%s] Captured snapshot at %dx%d', this.name, width, height);
          finish(undefined, Buffer.concat(snapshotBuffers));
        } else {
          finish(new Error('Snapshot process exited with code ' + code));
        }
      },
    });
    onSpawnError(ffmpeg, error => {
      this.log.error('[%s] Failed to start snapshot process: %s', this.name, error.message);
      finish(error);
    });
  }

  // called when iOS requests rtp setup
  prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): void {
    const video = request.video;
    const videoSSRC = this.hap.CameraController.generateSynchronisationSource();

    this.pendingSessions.set(request.sessionID, {
      address: request.targetAddress,
      videoPort: video.port,
      videoCryptoSuite: video.srtpCryptoSuite,
      videoSRTP: Buffer.concat([video.srtp_key, video.srtp_salt]),
      videoSSRC,
    });

    // `address` is omitted so HAP-NodeJS fills in the local address of the HAP connection.
    const response: PrepareStreamResponse = {
      video: {
        port: video.port,
        ssrc: videoSSRC,
        srtp_key: video.srtp_key,
        srtp_salt: video.srtp_salt,
      },
      // audio is omitted as we do not support audio yet
    };
    callback(undefined, response);
  }

  // called when iOS device asks stream to start/stop/reconfigure
  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    const sessionId = request.sessionID;

    switch (request.type) {
    case this.hap.StreamRequestTypes.START: {
      const sessionInfo = this.pendingSessions.get(sessionId);
      if (!sessionInfo) {
        callback(new Error('Unknown streaming session ' + sessionId));
        return;
      }
      this.pendingSessions.delete(sessionId);

      const { pt: payloadType, mtu } = request.video;
      const { address, videoPort, videoSSRC, videoCryptoSuite } = sessionInfo;

      // Limit the requested settings to the configured maximums. A value of 0 means "use the source's",
      // since it's always below the request: width/height of 0 aren't scaled, an fps of 0 isn't resampled.
      const { forceMax } = this.config;
      const width = applyMax(request.video.width, this.config.maxWidth, forceMax);
      const height = applyMax(request.video.height, this.config.maxHeight, forceMax);
      const fps = applyMax(request.video.fps, this.config.maxFPS, forceMax);
      const maxBitrate = applyMax(request.video.max_bit_rate, this.config.maxBitrate, forceMax);

      // Use the configured packet size if set, otherwise the MTU HomeKit requested for this network path.
      const packetSize = this.config.packetSize || mtu;

      this.log.info('[%s] Starting video stream (%dx%d, %d fps, %d kbps, %d packet size)', this.name, width, height, fps, maxBitrate, packetSize);

      const { cameraURL } = this.config;
      let vcodec = this.config.vcodec || 'libx264';
      if (vcodec === 'copy' && !cameraURL) {
        vcodec = 'libx264'; // the black screen fallback is raw video, so it can't be copied
      }
      // Default to low-latency x264 settings; other encoders have no sensible shared default.
      const encoderOptions = this.config.encoderOptions ?? (vcodec === 'libx264' ? '-preset ultrafast -tune zerolatency' : '');

      // Use the camera stream if configured (format auto-detected unless `cameraFormat` is set), otherwise a black screen.
      const input = cameraURL
        ? this.cameraInput(cameraURL)
        : ['-f', 'lavfi', '-i', `color=c=black:size=${width || request.video.width}x${height || request.video.height}:rate=${fps || request.video.fps}`];

      // Filters only apply to the camera stream, not the black screen. `videoFilter` filters run before the
      // default scaling, unless it includes `none`, which disables the default filters.
      let videoFilter = '';
      if (cameraURL) {
        const filters = (this.config.videoFilter ?? '').split(',').map((f) => f.trim()).filter(Boolean);
        const noneIndex = filters.indexOf('none');
        if (noneIndex >= 0) {
          filters.splice(noneIndex, 1);
        } else if (width > 0 || height > 0) {
          // scale treats a 0 dimension as the source's.
          filters.push(scaleFilter(width, height));
        }
        videoFilter = filters.join(',');
      }

      // In copy mode the camera's video is passed through as-is: no scaling, frame rate or bitrate control.
      const encoding = vcodec === 'copy'
        ? []
        : [
          ...(videoFilter ? ['-vf', videoFilter] : []),
          '-pix_fmt', 'yuv420p',
          ...(fps > 0 ? ['-r', String(fps)] : []),
          ...(maxBitrate > 0 ? ['-b:v', `${maxBitrate}k`, '-bufsize', `${2 * maxBitrate}k`, '-maxrate', `${maxBitrate}k`] : []),
        ];

      const args = [
        '-hide_banner',
        ...input,
        '-map', '0:v:0',
        '-c:v', vcodec, ...encoderOptions.split(/\s+/).filter(Boolean),
        ...encoding,
        '-an', '-sn', '-dn',
        '-payload_type', String(payloadType), '-ssrc', String(videoSSRC),
        '-f', 'rtp',
      ];
      let target = 'rtp';
      if (videoCryptoSuite === this.hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80) {
        args.push('-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', sessionInfo.videoSRTP.toString('base64'));
        target = 'srtp';
      }
      args.push(`${target}://${address}:${videoPort}?rtcpport=${videoPort}&localrtcpport=${videoPort}&pkt_size=${packetSize}`);

      this.debug('FFMPEG command: ' + this.videoProcessor + ' ' + args.join(' '));

      let started = false;
      const ffmpeg = new FfmpegProcess({
        ffmpegPath: this.videoProcessor,
        ffmpegArgs: args,
        logger: this.ffmpegLogger,
        logLabel: 'VIDEO',
        startedCallback: () => {
          started = true;
          this.log.debug('[%s] ffmpeg started streaming', this.name);
          callback(); // do not forget to execute callback once set up
        },
        exitCallback: (code, signal) => {
          if (this.ongoingSessions.get(sessionId) === ffmpeg) {
            this.ongoingSessions.delete(sessionId);
          }
          if (code && code !== 255) {
            // FfmpegProcess already logged the error.
            if (!started) {
              started = true;
              callback(new Error(`ffmpeg exited with code ${code} and signal ${signal}`));
            } else {
              this.controller?.forceStopStreamingSession(sessionId);
            }
          }
        },
      });
      onSpawnError(ffmpeg, error => {
        this.ongoingSessions.delete(sessionId);
        this.log.error('[%s] Failed to start video stream: %s', this.name, error.message);
        if (!started) {
          started = true;
          callback(new Error('ffmpeg process creation failed'));
        }
      });
      this.ongoingSessions.set(sessionId, ffmpeg);
      break;
    }
    case this.hap.StreamRequestTypes.RECONFIGURE: {
      // not supported yet
      this.log.debug('[%s] Received (unsupported) request to reconfigure to: %s', this.name, JSON.stringify(request.video));
      callback();
      break;
    }
    case this.hap.StreamRequestTypes.STOP: {
      const ffmpeg = this.ongoingSessions.get(sessionId);
      this.ongoingSessions.delete(sessionId);
      this.pendingSessions.delete(sessionId);
      try {
        ffmpeg?.stop();
      } catch (error) {
        this.log.error('[%s] Error terminating the video process: %s', this.name, error);
      }
      this.log.info('[%s] Stopped streaming session', this.name);
      callback();
      break;
    }
    }
  }

  // ffmpeg's stderr output goes to `info`, so only surface it in debug mode.
  private readonly ffmpegLogger = {
    info: (message: string) => this.debug(message),
    error: (message: string) => this.log.error('[%s] %s', this.name, message.trimEnd()),
  };

  /** Input args for the camera stream, with an explicit format if configured. */
  private cameraInput(url: string): string[] {
    const format = this.config.cameraFormat;
    return [...(format ? ['-f', format] : []), '-i', url];
  }

  private debug(message: string) {
    if (this.options.debug) {
      this.log.info('[%s] %s', this.name, message.trimEnd());
    }
  }
}
