import { setTimeout as sleep } from 'node:timers/promises';

import type { SipRequest, SipResponse } from '@vexyl.ai/sip';
import { buildRfc2833, buildSipInfoDtmf } from '@vexyl.ai/sip/dtmf';
import type { Dialog } from '@vexyl.ai/sip/stack';

/**
 * - `rfc4733`: RTP telephone-event packets (RFC 4733, formerly RFC 2833).
 *   Exact and codec-independent; what nearly every PBX and doorbell expects.
 * - `sip-info`: SIP INFO with application/dtmf-relay. Signalling only, for
 *   peers that didn't negotiate telephone-event but accept INFO.
 * - `inband`: Audible dual tones mixed into the audio. Works with anything
 *   that carries the G.711 audio, but is lossy and needs a tone detector.
 */
export type DtmfMethod = 'rfc4733' | 'sip-info' | 'inband';

export interface DtmfOptions {
  /** Force a method instead of picking the best one the peer supports. */
  method?: DtmfMethod;
  /** How long each digit is held. Most receivers need at least 40ms. */
  toneMs?: number;
  /** Silence between digits. */
  gapMs?: number;
}

const RTP_CLOCK_RATE = 8000;
const PACKET_MS = 20;

/**
 * The payload type the peer wants telephone-events on, from its SDP offer,
 * e.g. `a=rtpmap:101 telephone-event/8000`. Peers pick their own number
 * (96, 100 and 101 are all common), so it can't be hardcoded.
 */
function telephoneEventPayloadType(dialog: Dialog): number | undefined {
  const audio = dialog.remoteSdp?.m?.find(m => m.media === 'audio');
  if (!audio) {
    return undefined;
  }
  for (const attr of audio.a ?? []) {
    const match = /^rtpmap:(\d+)\s+telephone-event\/8000/i.exec(attr);
    if (match && audio.fmt.map(Number).includes(Number(match[1]))) {
      return Number(match[1]);
    }
  }
  return undefined;
}

function allowsInfo(dialog: Dialog): boolean {
  const allow = dialog.request?.headers.allow;
  return typeof allow === 'string' && /\bINFO\b/i.test(allow);
}

/** Picks the best DTMF method the peer advertised in its INVITE. */
export function chooseDtmfMethod(dialog: Dialog): DtmfMethod {
  if (telephoneEventPayloadType(dialog) !== undefined) {
    return 'rfc4733';
  }
  if (allowsInfo(dialog)) {
    return 'sip-info';
  }
  return 'inband';
}

/**
 * One digit as RFC 4733 events: every packet of an event carries the same
 * timestamp and a growing duration, and the final packet (end bit set) is
 * sent three times because RTP may drop it (RFC 4733 §2.5.1.4).
 */
async function sendTelephoneEvent(dialog: Dialog, digit: string, toneMs: number): Promise<void> {
  const rtp = dialog.rtpSession;
  const payloadType = telephoneEventPayloadType(dialog);
  if (!rtp || payloadType === undefined) {
    throw new Error('Peer did not negotiate telephone-event');
  }
  const units = (ms: number) => (ms * RTP_CLOCK_RATE) / 1000;
  const start = rtp.timestamp;
  const send = (durationMs: number, end: boolean, marker: boolean) => {
    rtp.sendPayload(buildRfc2833(digit, end, 10, units(durationMs))!, {
      payloadType,
      marker: marker ? 1 : 0,
    });
    // sendPayload advances the timestamp per packet; events must not.
    rtp.timestamp = start;
  };

  for (let elapsed = PACKET_MS; elapsed < toneMs; elapsed += PACKET_MS) {
    send(elapsed, false, elapsed === PACKET_MS);
    await sleep(PACKET_MS);
  }
  for (let i = 0; i < 3; i++) {
    send(toneMs, true, toneMs <= PACKET_MS && i === 0);
  }
  // Audio sent after the event continues on the media clock.
  rtp.timestamp = start + units(toneMs);
}

/** The library sends in-dialog requests (BYE, REFER) this way, but doesn't expose it. */
interface DialogInternals {
  _cseqOut: number;
  _buildRequest(method: string): SipRequest;
  _sipSend(request: SipRequest, callback: (response: SipResponse) => void): void;
}

function sendInfo(dialog: Dialog, digit: string, toneMs: number): Promise<void> {
  const internals = dialog as unknown as DialogInternals;
  const { contentType, body } = buildSipInfoDtmf(digit, toneMs);
  internals._cseqOut++;
  const request = internals._buildRequest('INFO');
  request.headers['content-type'] = contentType;
  request.content = body;

  return new Promise((resolve, reject) => {
    internals._sipSend(request, response => {
      if (response.status >= 200 && response.status < 300) {
        resolve();
      } else {
        reject(new Error(`INFO rejected: ${response.status} ${response.reason}`));
      }
    });
  });
}

// Each key is one low (row) and one high (column) frequency.
const ROWS = [697, 770, 852, 941];
const COLUMNS = [1209, 1336, 1477, 1633];
const KEYPAD = ['123A', '456B', '789C', '*0#D'];

/** 16-bit little-endian PCM at 8kHz, as the library's G.711 encoders expect. */
function dualTone(digit: string, ms: number): Buffer {
  const row = KEYPAD.findIndex(keys => keys.includes(digit));
  const low = ROWS[row]!;
  const high = COLUMNS[KEYPAD[row]!.indexOf(digit)]!;
  const samples = (ms * RTP_CLOCK_RATE) / 1000;
  const pcm = Buffer.alloc(samples * 2);
  // Each tone around -10 dBm0: loud enough to detect without clipping.
  const amplitude = 0.3 * 32767;
  for (let n = 0; n < samples; n++) {
    const t = n / RTP_CLOCK_RATE;
    const value = amplitude * (Math.sin(2 * Math.PI * low * t) + Math.sin(2 * Math.PI * high * t));
    pcm.writeInt16LE(Math.round(value), n * 2);
  }
  return pcm;
}

function silence(ms: number): Buffer {
  return Buffer.alloc(((ms * RTP_CLOCK_RATE) / 1000) * 2);
}

/** Sends a string of digits (0-9, *, #, A-D). Resolves once all are sent. */
export async function sendDtmf(
  dialog: Dialog,
  digits: string,
  { method = chooseDtmfMethod(dialog), toneMs = 100, gapMs = 100 }: DtmfOptions = {},
): Promise<DtmfMethod> {
  for (const digit of digits.toUpperCase()) {
    if (!/^[0-9*#A-D]$/.test(digit)) {
      throw new Error(`Not a DTMF digit: ${JSON.stringify(digit)}`);
    }
    if (dialog.state !== 'active') {
      throw new Error('Call is not active');
    }

    switch (method) {
    case 'rfc4733':
      await sendTelephoneEvent(dialog, digit, toneMs);
      await sleep(gapMs);
      break;
    case 'sip-info':
      await sendInfo(dialog, digit, toneMs);
      await sleep(gapMs);
      break;
    case 'inband':
      // The gap is sent as silence so the audio clock keeps running.
      await dialog.sendAudioPaced(Buffer.concat([dualTone(digit, toneMs), silence(gapMs)]));
      break;
    }
  }
  return method;
}
