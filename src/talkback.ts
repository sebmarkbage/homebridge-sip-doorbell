import type { Logging } from 'homebridge';

import type { SipClient } from './sipClient.js';

/** Talk counts as released once a stream's Talk audio has been silent or absent this long. */
const RELEASE_MS = 500;
/** How long after Talk is released to hang up, in case it's pressed again. */
const HANG_UP_DELAY_MS = 5_000;
/**
 * Peak sample level (of 32767) that counts as Talk audio. A live mic never gets
 * this quiet, but a muted one sends (near-)digital silence, if anything.
 */
const SILENCE_LEVEL = 16;

function isSilent(pcm: Buffer): boolean {
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > SILENCE_LEVEL) {
      return false;
    }
  }
  return true;
}

/**
 * Answers the doorbell's call when Talk is pressed in the Home app, and hangs it
 * up a while after Talk is released.
 *
 * HomeKit doesn't signal Talk directly; it's inferred from the audio of each
 * stream's return channel. Whether iOS stops sending when Talk is off or sends
 * silence, either way there's no audio.
 */
export class Talkback {
  private readonly talking = new Set<Talker>();
  private hangUpTimer?: NodeJS.Timeout;

  constructor(
    private readonly sip: SipClient,
    private readonly log: Logging,
    private readonly name: string,
  ) {}

  /** Whether Talk is currently pressed on any stream. */
  get isTalking(): boolean {
    return this.talking.size > 0;
  }

  /** Tracks Talk on one stream. Call `end()` on it when the stream ends. */
  talker(): Talker {
    return new Talker(this);
  }

  /** Answers the current call if it's ringing. */
  answer(): void {
    const call = this.sip.call;
    if (call?.state !== 'ringing') {
      return;
    }
    this.log.info('[%s] Answering call', this.name);
    call.answer().catch((err: unknown) => {
      this.log.error('[%s] Failed to answer SIP call:', this.name, err);
    });
  }

  /** @internal */
  pressed(talker: Talker): void {
    const first = this.talking.size === 0;
    this.talking.add(talker);
    if (first) {
      this.log.debug('[%s] Talk pressed', this.name);
      clearTimeout(this.hangUpTimer);
      this.hangUpTimer = undefined;
      this.answer();
    }
  }

  /** @internal */
  released(talker: Talker): void {
    if (!this.talking.delete(talker) || this.talking.size > 0) {
      return;
    }
    this.log.debug('[%s] Talk released', this.name);
    const call = this.sip.call;
    if (!call || call.isEnded) {
      return;
    }
    this.hangUpTimer = setTimeout(() => {
      this.hangUpTimer = undefined;
      if (this.sip.call === call && !call.isEnded) {
        this.log.info('[%s] Hanging up %ds after Talk was released', this.name, HANG_UP_DELAY_MS / 1000);
        call.hangUp().catch((err: unknown) => {
          this.log.error('[%s] Failed to hang up SIP call:', this.name, err);
        });
      }
    }, HANG_UP_DELAY_MS);
  }
}

/** Talk on a single stream. */
export class Talker {
  private releaseTimer?: NodeJS.Timeout;
  private ended = false;

  constructor(private readonly talkback: Talkback) {}

  /** Feed the stream's decoded return audio. */
  audio(pcm: Buffer): void {
    if (this.ended || isSilent(pcm)) {
      return;
    }
    if (!this.releaseTimer) {
      this.talkback.pressed(this);
    }
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => this.release(), RELEASE_MS);
  }

  /** The stream ended, so Talk is released if it was pressed. */
  end(): void {
    this.ended = true;
    this.release();
  }

  private release(): void {
    clearTimeout(this.releaseTimer);
    this.releaseTimer = undefined;
    this.talkback.released(this);
  }
}
