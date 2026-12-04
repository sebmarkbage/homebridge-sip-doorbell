import { codecs } from '@vexyl.ai/sip/rtp';
import type { Dialog } from '@vexyl.ai/sip/stack';

const SAMPLE_RATE = 8000;
const BYTES_PER_SAMPLE = 2;
const FRAME_MS = 20;

function bytes(ms: number): number {
  return ((ms * SAMPLE_RATE) / 1000) * BYTES_PER_SAMPLE;
}

const FRAME_BYTES = bytes(FRAME_MS);
/** Buffer this much before starting to send, to ride out jitter in what we're given. */
const PREBUFFER_MS = 60;
/** Drop the oldest audio beyond this, so latency stays bounded if the input runs fast. */
const MAX_QUEUE_MS = 300;

/**
 * Sends 8kHz mono 16-bit PCM to the caller as G.711 RTP, paced by the wall clock.
 *
 * The library's own paced sending chains 20ms timeouts, which drift, so a continuous
 * stream would build up latency. Audio is sent in talkspurts: when the input dries up
 * (e.g. Talk is released) sending stops, and the next talkspurt starts with the marker
 * bit and the RTP timestamp advanced past the pause, as RFC 3551 §4.1 expects.
 */
export class CallAudioSender {
  private queue = Buffer.alloc(0);
  private timer?: NodeJS.Timeout;
  private paused = false;
  private marker = false;
  /** When the next frame is due, on the `performance.now()` clock. */
  private nextFrameAt = 0;
  /** RTP timestamp following our last frame, and when that timestamp was due. */
  private last?: { timestamp: number; at: number };

  constructor(private readonly dialog: Dialog) {}

  /** `pcm` must be whole samples. */
  write(pcm: Buffer): void {
    if (this.paused || this.dialog.state !== 'active' || !this.dialog.rtpSession) {
      return;
    }
    this.queue = Buffer.concat([this.queue, pcm]);
    const max = bytes(MAX_QUEUE_MS);
    if (this.queue.length > max) {
      this.queue = this.queue.subarray(this.queue.length - max);
    }
    if (!this.timer && this.queue.length >= bytes(PREBUFFER_MS)) {
      this.startTalkspurt();
    }
  }

  /** Stops sending and discards anything queued, e.g. while DTMF is sent on the same RTP stream. */
  pause(): void {
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = Buffer.alloc(0);
  }

  resume(): void {
    this.paused = false;
  }

  private startTalkspurt(): void {
    const rtp = this.dialog.rtpSession!;
    const now = performance.now();
    if (this.last) {
      // Keep the media clock running through the pause. DTMF may have advanced it already.
      const elapsed = Math.round(((now - this.last.at) * SAMPLE_RATE) / 1000);
      rtp.timestamp = Math.max(rtp.timestamp, this.last.timestamp + elapsed);
    }
    this.marker = true;
    this.nextFrameAt = now;
    this.tick();
  }

  private readonly tick = (): void => {
    this.timer = undefined;
    const rtp = this.dialog.rtpSession;
    if (!rtp || this.dialog.state !== 'active') {
      this.queue = Buffer.alloc(0);
      return;
    }
    const codec = codecs[rtp.payloadType]!;
    const now = performance.now();
    // Catch up on every frame that's due, so timer lateness doesn't accumulate.
    while (this.nextFrameAt <= now) {
      if (this.queue.length < FRAME_BYTES) {
        // Ran dry: end of the talkspurt. The next write that fills the prebuffer starts a new one.
        return;
      }
      const frame = this.queue.subarray(0, FRAME_BYTES);
      this.queue = this.queue.subarray(FRAME_BYTES);
      // Advances the RTP timestamp by one frame.
      rtp.sendPayload(codec.encode(frame), { marker: this.marker ? 1 : 0 });
      this.marker = false;
      this.nextFrameAt += FRAME_MS;
      this.last = { timestamp: rtp.timestamp, at: this.nextFrameAt };
    }
    this.timer = setTimeout(this.tick, this.nextFrameAt - now);
  };
}
