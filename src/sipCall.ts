import { EventEmitter } from 'node:events';

import type { Dialog } from '@vexyl.ai/sip/stack';
import type { Logging } from 'homebridge';

import { CallAudioSender } from './callAudioSender.js';
import { sendDtmf } from './dtmf.js';

/**
 * - `ringing`: the doorbell is calling and waiting for us to pick up.
 * - `answering`: we're accepting the call (setting up RTP, sending 200 OK).
 * - `active`: the call is connected.
 * - `ended`: the call is over, for whatever reason. Final.
 */
export type SipCallState = 'ringing' | 'answering' | 'active' | 'ended';

export interface SipCallOptions {
  /** RTP payload type of the audio codec: 0 = PCMU, 8 = PCMA. */
  payloadType: number;
  /** DTMF digits to send right after picking up. */
  answerDtmf?: string;
  /** DTMF digits to send before hanging up an active call. */
  hangupDtmf?: string;
}

interface SipCallEvents {
  state: [state: SipCallState];
  ended: [reason: string];
  /** Audio from the caller as 8kHz mono 16-bit little-endian PCM, once active. */
  audio: [pcm: Buffer];
}

/**
 * An incoming call from the doorbell, from the moment it starts ringing until it ends.
 */
export class SipCall extends EventEmitter<SipCallEvents> {
  state: SipCallState = 'ringing';
  /** Why the call ended, e.g. `cancelled`, `remote-bye`, `local-bye`, `rejected`. */
  endReason?: string;

  readonly ringingSince = new Date();
  answeredAt?: Date;

  /** The caller as a SIP URI, with display name if one was given. */
  readonly caller: string;

  private answering?: Promise<void>;
  private hangingUp?: Promise<void>;
  private readonly audioSender: CallAudioSender;
  /** Sends are queued so digits from different callers don't interleave. */
  private dtmfQueue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dialog: Dialog,
    private readonly options: SipCallOptions,
    private readonly log: Logging,
    private readonly name: string,
  ) {
    super();
    this.audioSender = new CallAudioSender(dialog);
    const from = dialog.request?.headers.from;
    this.caller = `${from?.name ?? ''} ${from?.uri ?? 'unknown'}`.trim();

    dialog.on('end', reason => {
      this.audioSender.pause();
      this.endReason = reason;
      this.setState('ended');
      this.emit('ended', reason);
    });
    dialog.on('audio', (_payload, header) => {
      // The library also emits packets it can't decode (telephone-events,
      // comfort noise) with their raw payload; only G.711 gets `pcm`.
      if (header.pcm) {
        this.emit('audio', header.pcm);
      }
    });
    dialog.on('error', err => {
      this.log.error('[%s] SIP call error:', this.name, err);
    });
  }

  get isEnded(): boolean {
    return this.state === 'ended';
  }

  /**
   * Tells the caller we got the INVITE and are ringing.
   */
  async ring(): Promise<void> {
    await this.dialog.trying();
    await this.dialog.ringing();
  }

  /**
   * Picks up the call. Safe to call more than once.
   */
  answer(): Promise<void> {
    if (this.state === 'ended') {
      return Promise.reject(new Error(`Call already ended: ${this.endReason}`));
    }
    this.answering ??= this.accept();
    return this.answering;
  }

  /**
   * Declines the call if it's still ringing, otherwise hangs it up. Safe to
   * call more than once.
   */
  hangUp(): Promise<void> {
    this.hangingUp ??= this.end();
    return this.hangingUp;
  }

  /**
   * Sends DTMF digits (0-9, *, #, A-D) to the caller. Only works once the
   * call is active.
   */
  sendDtmf(digits: string): Promise<void> {
    const send = this.dtmfQueue.then(async () => {
      // Events and in-band tones go out on the same RTP stream as the audio,
      // so hold the audio off until they're done.
      this.audioSender.pause();
      try {
        const method = await sendDtmf(this.dialog, digits);
        this.log.debug('[%s] Sent DTMF %s via %s', this.name, digits, method);
      } finally {
        this.audioSender.resume();
      }
    });
    this.dtmfQueue = send.catch(() => {});
    return send;
  }

  /**
   * Sends audio to the caller as 8kHz mono 16-bit little-endian PCM, as it
   * comes in. Dropped unless the call is active.
   */
  sendAudio(pcm: Buffer): void {
    this.audioSender.write(pcm);
  }

  private async end(): Promise<void> {
    if (this.state === 'answering') {
      // Finish answering so there's a dialog to send BYE in.
      await this.answering?.catch(() => {});
    }
    switch (this.state) {
    case 'ringing':
      await this.dialog.reject(603, 'Decline');
      break;
    case 'active':
      if (this.options.hangupDtmf) {
        // Some doorbells end the call themselves on these digits; BYE is
        // then a no-op.
        await this.sendDtmf(this.options.hangupDtmf).catch(err => {
          this.log.error('[%s] Failed to send hangup DTMF:', this.name, err);
        });
      }
      await this.dialog.bye();
      break;
    case 'answering':
    case 'ended':
      break;
    }
  }

  private async accept(): Promise<void> {
    this.setState('answering');
    try {
      await this.dialog.accept({ payloadType: this.options.payloadType });
    } catch (err) {
      // The caller may have hung up in the meantime.
      if (this.state === 'answering') {
        await this.dialog.reject(500, 'Server Internal Error').catch(() => {});
      }
      throw err;
    }
    if (this.options.answerDtmf && this.state === 'answering') {
      // The SIP call is up either way, so don't fail the answer over this.
      await this.sendDtmf(this.options.answerDtmf).catch(err => {
        this.log.error('[%s] Failed to send answer DTMF:', this.name, err);
      });
    }
    if (this.state === 'answering') {
      this.answeredAt = new Date();
      this.setState('active');
    }
  }

  private setState(state: SipCallState): void {
    if (this.state === state || this.state === 'ended') {
      return;
    }
    this.state = state;
    this.emit('state', state);
  }
}
