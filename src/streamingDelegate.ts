import type { ChildProcess } from 'node:child_process';

import { defaultFfmpegPath, FfmpegProcess, reservePorts, ReturnAudioTranscoder, RtpSplitter } from '@homebridge/camera-utils';
import type {
  AudioInfo,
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

import { CALL_AUDIO_FORMAT, CallAudioFeed } from './callAudio.js';
import type { DoorbellConfig } from './config.js';
import type { SipClient } from './sipClient.js';
import type { Talkback, Talker } from './talkback.js';

type SessionInfo = {
  address: string; // address of the HAP controller

  videoPort: number;
  videoCryptoSuite: SRTPCryptoSuites; // should be saved if multiple suites are supported
  videoSRTP: Buffer; // key and salt concatenated
  videoSSRC: number; // rtp synchronisation source

  audioPort: number;
  audioCryptoSuite: SRTPCryptoSuites;
  audioSRTP: Buffer;
  audioSSRC: number;

  /**
   * The audio port we gave HomeKit. It receives the return (Talk) audio, and RTCP for
   * both directions, which it routes to the ffmpeg processes on localhost.
   */
  returnAudioSplitter: RtpSplitter;
  /** Local port the outgoing audio's ffmpeg gets HomeKit's RTCP on. */
  audioRtcpPort: number;
  prepareRequest: PrepareStreamRequest;
  /** Cleans up if HomeKit never starts the session. */
  expiry: NodeJS.Timeout;
};

type AudioStream = {
  /** Call audio to HomeKit. */
  ffmpeg: FfmpegProcess;
  feed: CallAudioFeed;
  /** Talk audio from HomeKit to the call. */
  returnAudio: ReturnAudioTranscoder;
  talker: Talker;
};

type OngoingSession = {
  video?: FfmpegProcess;
  /** Unset if the audio couldn't be started. */
  audio?: AudioStream;
};

/** Small enough for any network path; audio packets are tiny anyway. */
const AUDIO_PACKET_SIZE = 188;
/** HomeKit starts a prepared stream within seconds, if at all. */
const PENDING_SESSION_TIMEOUT_MS = 30_000;

/**
 * Splits a stream of 16-bit PCM into whole samples. Pipe reads can end
 * mid-sample, which would garble everything after it.
 */
class SampleAligner {
  private partial: Buffer = Buffer.alloc(0);

  /** Returns the whole samples received so far, keeping back any partial one. */
  push(data: Buffer): Buffer {
    const buffer = this.partial.length ? Buffer.concat([this.partial, data]) : data;
    const end = buffer.length - (buffer.length % 2);
    this.partial = buffer.subarray(end);
    return buffer.subarray(0, end);
  }
}

/** FfmpegProcess doesn't expose its child process. */
function childOf(ffmpeg: FfmpegProcess): ChildProcess {
  return (ffmpeg as unknown as { ff: ChildProcess }).ff;
}

/**
 * FfmpegProcess doesn't listen for the child's 'error' event, so a failure to spawn
 * (e.g. a bad ffmpeg path) would otherwise surface as an uncaught exception and take
 * down Homebridge. Spawn errors are emitted asynchronously, so attaching here is in time.
 */
function onSpawnError(ffmpeg: FfmpegProcess, handler: (error: Error) => void): void {
  childOf(ffmpeg).on('error', handler);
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
 * Streams video and audio to HomeKit using ffmpeg.
 *
 * Video is `cameraURL` if configured, otherwise a black screen. Audio is the
 * current SIP call, otherwise silence. They're separate ffmpeg processes so that
 * a slow or stalled camera can't hold back (and add latency to) the call audio.
 */
export class StreamingDelegate implements CameraStreamingDelegate {
  controller?: CameraController;

  private readonly videoProcessor: string;

  // keep track of sessions
  private readonly pendingSessions: Map<StreamSessionIdentifier, SessionInfo> = new Map();
  private readonly ongoingSessions: Map<StreamSessionIdentifier, OngoingSession> = new Map();

  constructor(
    private readonly hap: HAP,
    private readonly log: Logging,
    private readonly name: string,
    private readonly config: DoorbellConfig,
    /** The call whose audio is streamed, and that Talk audio goes to. */
    private readonly sip: SipClient,
    /** Answers and hangs up the call as Talk is pressed and released. */
    private readonly talkback: Talkback,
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
    this.prepare(request).then(response => callback(undefined, response), (error: Error) => {
      this.log.error('[%s] Failed to prepare stream: %s', this.name, error.message);
      callback(error);
    });
  }

  private async prepare(request: PrepareStreamRequest): Promise<PrepareStreamResponse> {
    const { sessionID, video, audio } = request;
    const videoSSRC = this.hap.CameraController.generateSynchronisationSource();
    const audioSSRC = this.hap.CameraController.generateSynchronisationSource();

    const returnAudioSplitter = new RtpSplitter();
    let returnAudioPort: number;
    let audioRtcpPort: number;
    try {
      [returnAudioPort, [audioRtcpPort]] = await Promise.all([returnAudioSplitter.portPromise, reservePorts({ count: 1 })]);
    } catch (error) {
      returnAudioSplitter.close();
      throw error;
    }

    this.discardPending(sessionID);
    this.pendingSessions.set(sessionID, {
      address: request.targetAddress,
      videoPort: video.port,
      videoCryptoSuite: video.srtpCryptoSuite,
      videoSRTP: Buffer.concat([video.srtp_key, video.srtp_salt]),
      videoSSRC,
      audioPort: audio.port,
      audioCryptoSuite: audio.srtpCryptoSuite,
      audioSRTP: Buffer.concat([audio.srtp_key, audio.srtp_salt]),
      audioSSRC,
      returnAudioSplitter,
      audioRtcpPort: audioRtcpPort!,
      prepareRequest: request,
      expiry: setTimeout(() => this.discardPending(sessionID), PENDING_SESSION_TIMEOUT_MS).unref(),
    });

    // `address` is omitted so HAP-NodeJS fills in the local address of the HAP connection.
    const response: PrepareStreamResponse = {
      video: {
        port: video.port,
        ssrc: videoSSRC,
        srtp_key: video.srtp_key,
        srtp_salt: video.srtp_salt,
      },
      audio: {
        port: returnAudioPort!,
        ssrc: audioSSRC,
        srtp_key: audio.srtp_key,
        srtp_salt: audio.srtp_salt,
      },
    };
    return response;
  }

  /** Forgets a prepared session that wasn't started, and releases its port. */
  private discardPending(sessionId: StreamSessionIdentifier): void {
    const sessionInfo = this.pendingSessions.get(sessionId);
    if (sessionInfo) {
      this.pendingSessions.delete(sessionId);
      clearTimeout(sessionInfo.expiry);
      sessionInfo.returnAudioSplitter.close();
    }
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
      clearTimeout(sessionInfo.expiry);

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
        ...this.rtpOutput(address, videoPort, videoPort, videoCryptoSuite, sessionInfo.videoSRTP, packetSize),
      ];

      this.debug('FFMPEG command: ' + this.videoProcessor + ' ' + args.join(' '));

      let started = false;
      const session: OngoingSession = { audio: this.startAudio(sessionInfo, request.audio) };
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
          this.stopAudio(session);
          if (this.ongoingSessions.get(sessionId) === session) {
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
        this.stopAudio(session);
        this.ongoingSessions.delete(sessionId);
        this.log.error('[%s] Failed to start video stream: %s', this.name, error.message);
        if (!started) {
          started = true;
          callback(new Error('ffmpeg process creation failed'));
        }
      });
      session.video = ffmpeg;
      this.ongoingSessions.set(sessionId, session);
      break;
    }
    case this.hap.StreamRequestTypes.RECONFIGURE: {
      // not supported yet
      this.log.debug('[%s] Received (unsupported) request to reconfigure to: %s', this.name, JSON.stringify(request.video));
      callback();
      break;
    }
    case this.hap.StreamRequestTypes.STOP: {
      const session = this.ongoingSessions.get(sessionId);
      this.ongoingSessions.delete(sessionId);
      this.discardPending(sessionId);
      if (session) {
        this.stopAudio(session);
        try {
          session.video?.stop();
        } catch (error) {
          this.log.error('[%s] Error terminating the video process: %s', this.name, error);
        }
      }
      this.log.info('[%s] Stopped streaming session', this.name);
      callback();
      break;
    }
    }
  }

  /**
   * Streams the current SIP call's audio (silence when there's none) to HomeKit,
   * and HomeKit's Talk audio to the call. Audio is best-effort: if it fails, the
   * video keeps going without it.
   */
  private startAudio(sessionInfo: SessionInfo, audio: AudioInfo): AudioStream | undefined {
    if (audio.codec !== this.hap.AudioStreamingCodecType.AAC_ELD) {
      this.log.warn('[%s] Unsupported audio codec %s requested; streaming without audio', this.name, audio.codec);
      sessionInfo.returnAudioSplitter.close();
      return undefined;
    }
    const { address, audioPort, audioRtcpPort, audioSSRC, audioCryptoSuite, audioSRTP } = sessionInfo;
    const bitrate = audio.max_bit_rate || 24;
    this.log.debug('[%s] Starting audio stream (%s, %d kHz, %d kbps)', this.name, audio.codec, audio.sample_rate, bitrate);

    const args = [
      '-hide_banner',
      ...CALL_AUDIO_FORMAT, '-i', 'pipe:0',
      '-map', '0:a:0',
      '-c:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-flags', '+global_header',
      '-ar', String(audio.sample_rate * 1000), '-ac', String(audio.channel || 1), '-b:a', `${bitrate}k`,
      '-vn', '-sn', '-dn',
      '-payload_type', String(audio.pt), '-ssrc', String(audioSSRC),
      ...this.rtpOutput(address, audioPort, audioRtcpPort, audioCryptoSuite, audioSRTP, AUDIO_PACKET_SIZE),
    ];
    this.debug('FFMPEG audio command: ' + this.videoProcessor + ' ' + args.join(' '));

    let stream: AudioStream | undefined = undefined;
    const ffmpeg = new FfmpegProcess({
      ffmpegPath: this.videoProcessor,
      ffmpegArgs: args,
      logger: this.ffmpegLogger,
      logLabel: 'AUDIO',
      // FfmpegProcess already logs a failed exit.
      exitCallback: () => stream?.feed.stop(),
    });
    onSpawnError(ffmpeg, error => {
      this.log.error('[%s] Failed to start audio stream: %s', this.name, error.message);
      stream?.feed.stop();
    });

    const samples = new SampleAligner();
    const talker = this.talkback.talker();
    const returnAudio = new ReturnAudioTranscoder({
      ffmpegPath: this.videoProcessor,
      prepareStreamRequest: sessionInfo.prepareRequest,
      startStreamRequest: { audio },
      returnAudioSplitter: sessionInfo.returnAudioSplitter,
      // HomeKit's RTCP about the audio we send goes to that ffmpeg.
      incomingAudioOptions: { ssrc: audioSSRC, rtcpPort: audioRtcpPort },
      // Decode to what the SIP call takes. Flush every packet, or a pipe only
      // gets written once ffmpeg's 32KB buffer (2s of audio) fills up.
      outputArgs: [...CALL_AUDIO_FORMAT, '-flush_packets', '1', 'pipe:1'],
      stdoutCallback: (data: Buffer) => {
        const pcm = samples.push(data);
        if (pcm.length) {
          talker.audio(pcm);
          this.sip.call?.sendAudio(pcm);
        }
      },
      logger: this.ffmpegLogger,
      logLabel: 'RETURN AUDIO',
    });
    onSpawnError(returnAudio.ffmpegProcess, error => {
      this.log.error('[%s] Failed to start return audio: %s', this.name, error.message);
    });
    returnAudio.start().catch((error: Error) => {
      this.log.error('[%s] Failed to start return audio: %s', this.name, error.message);
    });

    stream = { ffmpeg, feed: new CallAudioFeed(this.sip, childOf(ffmpeg).stdin!), returnAudio, talker };
    return stream;
  }

  private stopAudio(session: OngoingSession): void {
    const { audio } = session;
    if (!audio) {
      return;
    }
    session.audio = undefined;
    audio.feed.stop();
    audio.talker.end();
    try {
      audio.ffmpeg.stop();
      audio.returnAudio.stop();
    } catch (error) {
      this.log.error('[%s] Error terminating the audio process: %s', this.name, error);
    }
  }

  /** ffmpeg output args to send RTP (or SRTP, depending on the suite) to HomeKit. */
  private rtpOutput(
    address: string,
    port: number,
    localRtcpPort: number,
    cryptoSuite: SRTPCryptoSuites,
    srtp: Buffer,
    packetSize: number,
  ): string[] {
    const args = ['-f', 'rtp'];
    let target = 'rtp';
    if (cryptoSuite === this.hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80) {
      args.push('-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', srtp.toString('base64'));
      target = 'srtp';
    }
    args.push(`${target}://${address}:${port}?rtcpport=${port}&localrtcpport=${localRtcpPort}&pkt_size=${packetSize}`);
    return args;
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
