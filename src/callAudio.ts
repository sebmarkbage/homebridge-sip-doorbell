import type { Writable } from 'node:stream';

import type { SipClient } from './sipClient.js';

const SAMPLE_RATE = 8000;
const BYTES_PER_SAMPLE = 2;

/** ffmpeg format args for call audio: what the SIP library decodes G.711 to and encodes from. */
export const CALL_AUDIO_FORMAT = ['-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1'];

const TICK_MS = 20;
/** Fill in silence once the call audio is this far behind real time, e.g. when there's no call. */
const MAX_LAG_MS = 60;
/** Drop call audio that's this far ahead of real time, e.g. after a burst of delayed packets. */
const MAX_LEAD_MS = 200;
/** Drop audio rather than queue more than this for ffmpeg if it falls behind. */
const MAX_BUFFERED_BYTES = SAMPLE_RATE * BYTES_PER_SAMPLE;

function samples(ms: number): number {
  return Math.floor((ms * SAMPLE_RATE) / 1000);
}

/**
 * Writes the audio of the current SIP call to `output` as a continuous real-time
 * stream of 8kHz mono 16-bit PCM, with silence whenever there's no call audio.
 *
 * Keeping the stream continuous means ffmpeg's timestamps follow the wall clock,
 * so a call answered mid-stream plays right away instead of after a gap.
 */
export class CallAudioFeed {
  private readonly startedAt = performance.now();
  /** Samples accounted for so far, including any dropped. */
  private written = 0;
  private readonly timer: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly sip: SipClient,
    private readonly output: Writable,
  ) {
    sip.on('audio', this.onAudio);
    this.timer = setInterval(this.fill, TICK_MS);
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    clearInterval(this.timer);
    this.sip.off('audio', this.onAudio);
  }

  /** Samples that should have been written by now. */
  private due(): number {
    return samples(performance.now() - this.startedAt);
  }

  private readonly onAudio = (pcm: Buffer): void => {
    if (this.written - this.due() > samples(MAX_LEAD_MS)) {
      return;
    }
    this.write(pcm);
  };

  private readonly fill = (): void => {
    const behind = this.due() - this.written;
    if (behind > samples(MAX_LAG_MS)) {
      this.write(Buffer.alloc(behind * BYTES_PER_SAMPLE));
    }
  };

  private write(pcm: Buffer): void {
    this.written += pcm.length / BYTES_PER_SAMPLE;
    if (this.output.writable && this.output.writableLength < MAX_BUFFERED_BYTES) {
      this.output.write(pcm);
    }
  }
}
