import { EventEmitter } from 'node:events';

import type { Dialog } from '@vexyl.ai/sip/stack';
import type { Logging } from 'homebridge';

/**
 * - `ringing`: the doorbell is calling and waiting for us to pick up.
 * - `answering`: we're accepting the call (setting up RTP, sending 200 OK).
 * - `active`: the call is connected.
 * - `ended`: the call is over, for whatever reason. Final.
 */
export type SipCallState = 'ringing' | 'answering' | 'active' | 'ended';

interface SipCallEvents {
  state: [state: SipCallState];
  ended: [reason: string];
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

  constructor(
    readonly dialog: Dialog,
    private readonly payloadType: number,
    private readonly log: Logging,
    private readonly name: string,
  ) {
    super();
    const from = dialog.request?.headers.from;
    this.caller = `${from?.name ?? ''} ${from?.uri ?? 'unknown'}`.trim();

    dialog.on('end', reason => {
      this.endReason = reason;
      this.setState('ended');
      this.emit('ended', reason);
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
   * Declines the call if it's still ringing, otherwise hangs it up.
   */
  async hangUp(): Promise<void> {
    if (this.state === 'answering') {
      // Finish answering so there's a dialog to send BYE in.
      await this.answering?.catch(() => {});
    }
    switch (this.state) {
    case 'ringing':
      await this.dialog.reject(603, 'Decline');
      break;
    case 'active':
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
      await this.dialog.accept({ payloadType: this.payloadType });
    } catch (err) {
      // The caller may have hung up in the meantime.
      if (this.state === 'answering') {
        await this.dialog.reject(500, 'Server Internal Error').catch(() => {});
      }
      throw err;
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
