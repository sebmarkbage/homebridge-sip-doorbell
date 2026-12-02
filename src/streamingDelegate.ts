import { type ChildProcess, spawn } from 'node:child_process';

import ffmpegForHomebridge from 'ffmpeg-for-homebridge';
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

type SessionInfo = {
  address: string; // address of the HAP controller

  videoPort: number;
  videoCryptoSuite: SRTPCryptoSuites; // should be saved if multiple suites are supported
  videoSRTP: Buffer; // key and salt concatenated
  videoSSRC: number; // rtp synchronisation source
};

export interface StreamingDelegateOptions {
  videoProcessor?: string;
  debug: boolean;
}

/**
 * Streams video to HomeKit using ffmpeg.
 *
 * For now this streams an ffmpeg test pattern. The SIP side will replace the input source.
 */
export class StreamingDelegate implements CameraStreamingDelegate {
  controller?: CameraController;

  private readonly videoProcessor: string;

  // keep track of sessions
  private readonly pendingSessions: Map<StreamSessionIdentifier, SessionInfo> = new Map();
  private readonly ongoingSessions: Map<StreamSessionIdentifier, ChildProcess> = new Map();

  constructor(
    private readonly hap: HAP,
    private readonly log: Logging,
    private readonly name: string,
    private readonly options: StreamingDelegateOptions,
  ) {
    this.videoProcessor = options.videoProcessor || ffmpegForHomebridge || 'ffmpeg';
  }

  handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    const args = ['-f', 'lavfi', '-i', `testsrc=s=${request.width}x${request.height}`, '-frames:v', '1', '-f', 'mjpeg', '-'];
    const ffmpeg = spawn(this.videoProcessor, args, { env: process.env });

    const snapshotBuffers: Buffer[] = [];
    let done = false;
    const finish = (error?: Error, buffer?: Buffer) => {
      if (!done) {
        done = true;
        callback(error, buffer);
      }
    };

    ffmpeg.stdout.on('data', data => snapshotBuffers.push(data));
    ffmpeg.stderr.on('data', data => this.debug('SNAPSHOT: ' + String(data)));
    ffmpeg.on('error', error => {
      this.log.error('[%s] Failed to start snapshot process: %s', this.name, error.message);
      finish(error);
    });
    ffmpeg.on('exit', (code, signal) => {
      if (signal) {
        this.log.error('[%s] Snapshot process was killed with signal %s', this.name, signal);
        finish(new Error('killed with signal ' + signal));
      } else if (code === 0) {
        this.log.debug('[%s] Captured snapshot at %dx%d', this.name, request.width, request.height);
        finish(undefined, Buffer.concat(snapshotBuffers));
      } else {
        this.log.error('[%s] Snapshot process exited with code %d', this.name, code);
        finish(new Error('Snapshot process exited with code ' + code));
      }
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

      const { width, height, fps, pt: payloadType, max_bit_rate: maxBitrate, mtu } = request.video;
      const { address, videoPort, videoSSRC, videoCryptoSuite } = sessionInfo;

      this.log.info('[%s] Starting video stream (%dx%d, %d fps, %d kbps, %d mtu)', this.name, width, height, fps, maxBitrate, mtu);

      const args = [
        '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=${fps}`,
        '-map', '0:0',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', String(fps),
        '-an', '-sn', '-dn',
        '-b:v', `${maxBitrate}k`, '-bufsize', `${2 * maxBitrate}k`, '-maxrate', `${maxBitrate}k`,
        '-payload_type', String(payloadType), '-ssrc', String(videoSSRC),
        '-f', 'rtp',
      ];
      let target = 'rtp';
      if (videoCryptoSuite === this.hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80) {
        args.push('-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', sessionInfo.videoSRTP.toString('base64'));
        target = 'srtp';
      }
      args.push(`${target}://${address}:${videoPort}?rtcpport=${videoPort}&localrtcpport=${videoPort}&pkt_size=${mtu}`);

      this.debug('FFMPEG command: ' + this.videoProcessor + ' ' + args.join(' '));

      const ffmpeg = spawn(this.videoProcessor, args, { env: process.env });
      this.ongoingSessions.set(sessionId, ffmpeg);

      let started = false;
      ffmpeg.stderr.on('data', data => {
        if (!started) {
          started = true;
          this.log.debug('[%s] ffmpeg started streaming', this.name);
          callback(); // do not forget to execute callback once set up
        }
        this.debug('VIDEO: ' + String(data));
      });
      ffmpeg.on('error', error => {
        this.log.error('[%s] Failed to start video stream: %s', this.name, error.message);
        if (!started) {
          started = true;
          callback(new Error('ffmpeg process creation failed'));
        }
      });
      ffmpeg.on('exit', (code, signal) => {
        this.ongoingSessions.delete(sessionId);
        const message = `ffmpeg exited with code ${code} and signal ${signal}`;
        if (code == null || code === 255) {
          this.log.debug('[%s] %s (video stream stopped)', this.name, message);
        } else {
          this.log.error('[%s] %s', this.name, message);
          if (!started) {
            started = true;
            callback(new Error(message));
          } else {
            this.controller?.forceStopStreamingSession(sessionId);
          }
        }
      });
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
        ffmpeg?.kill('SIGKILL');
      } catch (error) {
        this.log.error('[%s] Error terminating the video process: %s', this.name, error);
      }
      this.log.info('[%s] Stopped streaming session', this.name);
      callback();
      break;
    }
    }
  }

  private debug(message: string) {
    if (this.options.debug) {
      this.log.info('[%s] %s', this.name, message.trimEnd());
    }
  }
}
