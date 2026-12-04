import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { EventEmitter, once } from 'node:events';
import { connect, createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  generateBranch,
  generateTag,
  parse,
  parseUri,
  stringify,
  stringifyUri,
  type SipMessage,
  type SipRemoteInfo,
  type SipRequest,
  type SipResponse,
} from '@vexyl.ai/sip';
import digest from '@vexyl.ai/sip/digest';
import { SipStack, type Dialog } from '@vexyl.ai/sip/stack';
import type { Logging } from 'homebridge';

import type { DoorbellConfig } from './config.js';
import { PLUGIN_NAME } from './settings.js';
import { SipCall, type SipCallOptions } from './sipCall.js';

/** Sent as User-Agent on requests and Server on responses. */
const USER_AGENT = PLUGIN_NAME;

const REGISTRATION_EXPIRES_SECONDS = 300;
// The registrar reaches us through the NAT mapping (UDP) or the connection
// (TCP) we opened, so keep it alive. UDP NAT mappings typically expire after
// 30-120s of silence; the library closes idle TCP connections after 120s.
const KEEPALIVE_MS = 25_000;
/** How long to wait before trying again when we can't reach the registrar. */
const RETRY_MS = 30_000;
// Homebridge force-exits 5s after it starts shutting down, so these
// together must stay well under that.
/** How long to wait for a call to hang up, including any hangup DTMF. */
const HANGUP_TIMEOUT_MS = 2_000;
const UNREGISTER_TIMEOUT_MS = 2_000;

type Transport = 'udp' | 'tcp';

/** Where the registrar can reach us. */
interface Binding {
  /** Port the stack listens on. */
  localPort: number;
  /** Our address as the registrar sees it (after any NAT). */
  publicHost: string;
  /** UDP: the NAT's port for localPort. TCP: localPort (the connection is reused). */
  publicPort: number;
}

interface Session {
  stack: SipStack;
  /** Unset in P2P mode. */
  registration?: Registration;
}

interface Registration {
  binding: Binding;
  contact: string;
  callId: string;
  fromTag: string;
  cseq: number;
  /** TCP: local port of the connection our registration is bound to. */
  flowPort: number | undefined;
  /** Local port each response arrived on, by Call-ID. */
  responseFlows: Map<string, number>;
  keepalive: NodeJS.Timeout;
  refresh: NodeJS.Timeout;
}

/**
 * The library builds the Contact of its 200 OK to INVITE without a transport
 * parameter, which tells the server to send the ACK and BYE over UDP. Tag
 * every outgoing Contact as TCP.
 */
function addTcpTransport(m: SipMessage): void {
  const contacts = m.headers.contact;
  if (!Array.isArray(contacts)) {
    return;
  }
  for (const c of contacts) {
    if (!/;transport=/i.test(c.uri)) {
      c.uri += ';transport=tcp';
    }
  }
}

/** Lets the OS pick a free TCP port. */
async function freeTcpPort(): Promise<number> {
  const server = createServer();
  server.listen(0, '0.0.0.0');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  return port;
}

/**
 * The local address the OS would use to reach `remote`. Connecting a UDP
 * socket only picks a route; nothing is sent.
 */
async function localAddressFor(remote: string): Promise<string> {
  const socket = createSocket('udp4');
  try {
    socket.connect(9, remote);
    await once(socket, 'connect');
    return socket.address().address;
  } finally {
    socket.close();
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface SipClientEvents {
  /** A new incoming call that's ringing. */
  call: [call: SipCall];
  /** Audio from the current call. See SipCall's `audio` event. */
  audio: [pcm: Buffer];
}

/**
 * Keeps a SIP user agent running that waits for the doorbell to call.
 *
 * With `sipServerIP` set, it registers with that registrar as `sipUsername`
 * from a random local port. Otherwise it listens on `sipServerPort` for
 * direct (P2P) calls, only to `sipUsername` if one is set.
 *
 * Only one call is handled at a time; others get 486 Busy Here.
 */
export class SipClient extends EventEmitter<SipClientEvents> {
  /** The current call, until it ends. */
  call?: SipCall;

  private readonly server?: string;
  private readonly port: number;
  private readonly username?: string;
  private readonly password?: string;
  private readonly transport: Transport;
  private readonly callOptions: SipCallOptions;
  private readonly allowedIps?: string[];

  private session?: Session;
  private starting?: Promise<void>;
  private restarting?: Promise<void>;
  private retryTimer?: NodeJS.Timeout;
  private stopped = true;

  constructor(
    private readonly log: Logging,
    private readonly name: string,
    config: DoorbellConfig,
  ) {
    super();
    this.server = config.sipServerIP?.trim() || undefined;
    this.port = config.sipServerPort ?? 5060;
    this.username = config.sipUsername?.trim() || undefined;
    this.password = config.sipPassword || undefined;
    this.transport = config.sipTransport === 'TCP' ? 'tcp' : 'udp';
    this.callOptions = {
      // 0 = PCMU (G.711 µ-law), 8 = PCMA (A-law).
      payloadType: config.sipAudioCodec === 'PCMA' ? 8 : 0,
      transport: this.transport,
      answerDtmf: config.answerDTMF?.trim() || undefined,
      hangupDtmf: config.hangupDTMF?.trim() || undefined,
    };
    const allowedIps = String(config.sipAllowedIps ?? '').split(',').map(ip => ip.trim()).filter(ip => ip !== '');
    this.allowedIps = allowedIps.length ? allowedIps : undefined;
  }

  private get aor(): string {
    return `sip:${this.username}@${this.server}`;
  }

  /**
   * With `transport=tcp` the stack opens one TCP connection to the registrar
   * and reuses it for every request we send there.
   */
  private get registrar(): string {
    return `sip:${this.server}:${this.port};transport=${this.transport}`;
  }

  /**
   * Starts waiting for calls. Keeps retrying in the background if the
   * registrar can't be reached.
   */
  start(): void {
    if (!this.stopped) {
      return;
    }
    if (this.server && !this.username) {
      this.log.error('[%s] Set a SIP username to register with %s.', this.name, this.server);
      return;
    }
    this.stopped = false;
    this.connect();
  }

  /**
   * Unregisters, hangs up any call and closes all sockets.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    await this.starting?.catch(() => {});
    await this.restarting?.catch(() => {});
    const session = this.session;
    this.session = undefined;
    if (session) {
      await this.stopSession(session);
    }
  }

  private connect(): void {
    this.starting = this.startSession()
      .then(session => {
        if (this.stopped) {
          return this.stopSession(session);
        }
        this.session = session;
      })
      .catch((err: unknown) => {
        if (this.stopped) {
          return;
        }
        this.log.error('[%s] Failed to start SIP: %s. Retrying in %ds.', this.name, errorMessage(err), RETRY_MS / 1000);
        this.retryTimer = setTimeout(() => this.connect(), RETRY_MS);
      })
      .finally(() => {
        this.starting = undefined;
      });
  }

  private async startSession(): Promise<Session> {
    const binding = this.server ? await this.discoverBinding() : undefined;
    const responseFlows = new Map<string, number>();

    const stack = new SipStack({
      // IPv4 listener, so peer addresses aren't reported as ::ffff:-mapped.
      address: '0.0.0.0',
      port: binding?.localPort ?? this.port,
      // P2P: filled in per call, once we know which interface the caller reaches us on.
      publicAddress: binding?.publicHost,
      udp: this.transport === 'udp',
      tcp: this.transport === 'tcp',
      credentials: this.username && this.password
        ? { user: this.username, password: this.password }
        : undefined,
      // Unset allows any IP.
      allowedIps: this.allowedIps,
      logger: {
        error: err => this.log.error('[%s] SIP:', this.name, err),
        // The library hands the parsed message objects to these hooks.
        recv: (msg, remote) => {
          const m = msg as unknown as SipMessage;
          this.log.debug('[%s] SIP << %s:%s\n%s', this.name, remote?.address, remote?.port, stringify(m));
          if ('status' in m && remote?.local) {
            responseFlows.set(m.headers['call-id']!, remote.local.port);
          }
        },
        // Runs on every outgoing message right before it is serialized, after
        // the library has filled in its own defaults.
        send: (msg, target) => {
          const m = msg as unknown as SipMessage;
          // The library hardcodes "Vexyl-SIP/1.0" with no option to change it.
          if ('method' in m) {
            m.headers['user-agent'] = USER_AGENT;
          } else {
            m.headers.server = USER_AGENT;
          }
          if (this.transport === 'tcp') {
            addTcpTransport(m);
          }
          const to = target as { protocol?: string; address?: string; port?: number } | undefined;
          this.log.debug('[%s] SIP >> %s %s:%s\n%s', this.name, to?.protocol, to?.address, to?.port, stringify(m));
        },
      },
    });
    stack.on('invite', (dialog, remote) => void this.onInvite(stack, dialog, remote));
    stack.on('error', err => this.log.error('[%s] SIP stack error:', this.name, err));
    await stack.start();

    const session: Session = { stack };
    if (!binding) {
      this.log.info('[%s] Listening for P2P SIP calls on %s port %d', this.name, this.transport.toUpperCase(), this.port);
      return session;
    }

    const transportParam = this.transport === 'tcp' ? ';transport=tcp' : '';
    const registration: Registration = {
      binding,
      contact: `sip:${this.username}@${binding.publicHost}:${binding.publicPort}${transportParam}`,
      callId: randomUUID(),
      fromTag: generateTag(),
      cseq: 1,
      flowPort: undefined,
      responseFlows,
      keepalive: setInterval(() => {
        void this.keepAlive(session).catch((err: unknown) => {
          this.log.warn('[%s] SIP keepalive failed: %s', this.name, errorMessage(err));
        });
      }, KEEPALIVE_MS),
      refresh: setInterval(() => {
        void this.register(session)
          .then(({ binding }) => this.checkBinding(session, binding))
          .catch((err: unknown) => {
            this.log.error('[%s] SIP registration refresh failed: %s', this.name, errorMessage(err));
          });
      }, (REGISTRATION_EXPIRES_SECONDS * 1000) / 2),
    };
    session.registration = registration;

    try {
      await this.register(session);
    } catch (err) {
      await this.stopSession(session, false);
      throw err;
    }
    this.log.info(
      '[%s] Registered %s over %s (local port %d)',
      this.name, registration.contact, this.transport.toUpperCase(), binding.localPort,
    );
    return session;
  }

  private async stopSession(session: Session, unregister = true): Promise<void> {
    // Hang up ourselves before the stack stops: it would send BYE for an
    // active call without the hangup DTMF, and drop a ringing one without
    // telling the caller.
    if (this.call && !this.call.isEnded) {
      await Promise.race([
        this.call.hangUp().catch(() => {}),
        sleep(HANGUP_TIMEOUT_MS, undefined, { ref: false }),
      ]);
    }
    const { registration } = session;
    if (registration) {
      clearInterval(registration.keepalive);
      clearInterval(registration.refresh);
      if (unregister) {
        // Don't hold up shutdown on an unreachable registrar; the
        // registration expires on its own.
        await Promise.race([
          this.register(session, 0).catch(() => {}),
          sleep(UNREGISTER_TIMEOUT_MS, undefined, { ref: false }),
        ]);
      }
    }
    await session.stack.stop();
  }

  private async onInvite(stack: SipStack, dialog: Dialog, remote: SipRemoteInfo): Promise<void> {
    // P2P: anyone on the network can reach the port, so only take calls
    // addressed to the configured user. (A registrar only routes our own
    // calls to us.)
    if (!this.server && this.username) {
      const uri = dialog.request?.uri;
      const parsed = typeof uri === 'string' ? parseUri(uri) : uri;
      if (parsed?.user !== this.username) {
        const target = typeof uri === 'string' ? uri : uri ? stringifyUri(uri) : 'unknown';
        this.log.info('[%s] Rejecting SIP call to %s from %s', this.name, target, remote.address);
        await dialog.reject(404, 'Not Found').catch(() => {});
        return;
      }
    }

    if (this.call && !this.call.isEnded) {
      this.log.info('[%s] Rejecting call while another is in progress', this.name);
      await dialog.reject(486, 'Busy Here').catch(() => {});
      return;
    }

    if (!this.server) {
      // P2P: the stack listens on all interfaces, so advertise (in Contact
      // and SDP) the one this caller reaches us on.
      try {
        stack.options.publicAddress = await localAddressFor(remote.address);
      } catch (err) {
        this.log.error('[%s] No route back to SIP caller %s: %s', this.name, remote.address, errorMessage(err));
        await dialog.reject(500, 'Server Internal Error').catch(() => {});
        return;
      }
    }

    const call = new SipCall(dialog, this.callOptions, this.log, this.name);
    this.call = call;
    this.log.info('[%s] Incoming call from %s', this.name, call.caller);
    call.on('ended', reason => {
      this.log.info('[%s] Call ended: %s', this.name, reason);
      if (this.call === call) {
        this.call = undefined;
      }
    });
    call.on('audio', pcm => this.emit('audio', pcm));

    try {
      await call.ring();
    } catch (err) {
      this.log.error('[%s] Failed to ring: %s', this.name, errorMessage(err));
      return;
    }
    if (!call.isEnded) {
      this.emit('call', call);
    }
  }

  private async keepAlive(session: Session): Promise<void> {
    const { binding, flowPort } = await this.request(session, {
      method: 'OPTIONS',
      uri: this.registrar,
      headers: {
        to: { uri: this.registrar },
        from: { uri: this.aor, params: { tag: generateTag() } },
        'call-id': randomUUID(),
        cseq: { method: 'OPTIONS', seq: 1 },
        'max-forwards': 70,
      },
    });
    if (await this.checkBinding(session, binding)) {
      return;
    }

    // TCP: if the server or a NAT dropped our connection, the stack
    // transparently opened a new one for this request. The registrar still
    // points at the dead connection, so re-register on the new one.
    if (this.transport === 'tcp' && flowPort !== undefined && flowPort !== session.registration!.flowPort) {
      this.log.info('[%s] TCP connection to SIP registrar was re-established; re-registering', this.name);
      await this.register(session);
    }
  }

  /**
   * A new public address or NAT port invalidates everything we advertised
   * (Via, Contact, SDP), so start over with a fresh stack rather than patching
   * the running one. Returns true if a restart happened.
   */
  private async checkBinding(session: Session, seen: Binding): Promise<boolean> {
    if (session !== this.session || this.restarting || this.stopped) {
      return true;
    }
    const current = session.registration!.binding;
    if (seen.publicHost === current.publicHost && seen.publicPort === current.publicPort) {
      return false;
    }
    this.log.info(
      '[%s] Public address changed to %s:%d; restarting SIP stack',
      this.name, seen.publicHost, seen.publicPort,
    );
    this.session = undefined;
    this.restarting = (async () => {
      await this.stopSession(session);
      if (!this.stopped) {
        this.connect();
      }
    })().finally(() => {
      this.restarting = undefined;
    });
    await this.restarting;
    return true;
  }

  private registerRequest(registration: Registration, expires: number): SipRequest {
    return {
      method: 'REGISTER',
      uri: this.registrar,
      headers: {
        to: { uri: this.aor },
        from: { uri: this.aor, params: { tag: registration.fromTag } },
        'call-id': registration.callId,
        cseq: { method: 'REGISTER', seq: registration.cseq++ },
        contact: [{ uri: registration.contact }],
        expires,
        'max-forwards': 70,
      },
    };
  }

  /**
   * Sends a request. Reports our binding as the server saw it, and which local
   * port (i.e. which TCP connection) the response came back on.
   */
  private request(
    session: Session,
    req: SipRequest,
  ): Promise<{ response: SipResponse; binding: Binding; flowPort: number | undefined }> {
    const registration = session.registration!;
    return new Promise(resolve => {
      session.stack.send(req, response => {
        const callId = req.headers['call-id']!;
        const flowPort = registration.responseFlows.get(callId);
        registration.responseFlows.delete(callId);
        resolve({ response, binding: this.seenBinding(response, registration.binding), flowPort });
      });
    });
  }

  /** Registers (or with expires=0, unregisters). */
  private async register(session: Session, expires = REGISTRATION_EXPIRES_SECONDS): Promise<{ binding: Binding }> {
    const registration = session.registration!;
    let result = await this.request(session, this.registerRequest(registration, expires));

    if (result.response.status === 401 || result.response.status === 407) {
      const retry = this.registerRequest(registration, expires);
      digest.signRequest({}, retry, result.response, {
        user: this.username!,
        password: this.password ?? '',
      });
      result = await this.request(session, retry);
    }

    const { response, binding, flowPort } = result;
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`REGISTER failed: ${response.status} ${response.reason}`);
    }
    registration.flowPort = flowPort;
    return { binding };
  }

  /**
   * Our address as the server saw it, from the `received` and `rport`
   * parameters it adds to our Via (RFC 3261 §18.2.1, RFC 3581). rport only
   * means anything over UDP: a TCP connection's source port is ephemeral.
   */
  private seenBinding(response: SipResponse, current: Binding): Binding {
    const params = response.headers.via?.[0]?.params ?? {};
    const rport = Number(params.rport);
    return {
      localPort: current.localPort,
      publicHost: params.received ?? current.publicHost,
      publicPort:
        this.transport === 'udp' && Number.isInteger(rport) && rport > 0
          ? rport
          : current.publicPort,
    };
  }

  /**
   * Like most softphones (e.g. Linphone's "random port"), let the OS pick a
   * free port so several clients can run on one machine, then ask the
   * registrar where we appear from its side.
   */
  private discoverBinding(): Promise<Binding> {
    return this.transport === 'udp' ? this.discoverUdpBinding() : this.discoverTcpBinding();
  }

  /**
   * Probe from the port the stack will then bind. The NAT mapping is keyed on
   * the local port, so it carries over from the probe socket to the stack.
   */
  private async discoverUdpBinding(): Promise<Binding> {
    const socket = createSocket('udp4');
    try {
      socket.bind(0);
      await once(socket, 'listening');
      socket.connect(this.port, this.server);
      await once(socket, 'connect');
      const { address: localHost, port: localPort } = socket.address();
      const probe = this.probeRequest('UDP', localHost, localPort);

      // UDP is lossy: retransmit with backoff like SIP timer A.
      for (const timeout of [500, 1000, 2000, 4000]) {
        socket.send(probe);
        try {
          const [data] = await once(socket, 'message', {
            signal: AbortSignal.timeout(timeout),
          });
          return this.seenBinding(parse(data as Buffer) as SipResponse, {
            localPort,
            publicHost: localHost,
            publicPort: localPort,
          });
        } catch (err) {
          if ((err as Error).name !== 'AbortError') {
            throw err;
          }
        }
      }
      throw new Error(`No response from ${this.registrar}`);
    } finally {
      socket.close();
    }
  }

  /**
   * Over TCP only our public IP matters: the registrar sends to us over the
   * connection we open, whatever port the NAT gave it.
   */
  private async discoverTcpBinding(): Promise<Binding> {
    const localPort = await freeTcpPort();
    const socket = connect(this.port, this.server!);
    socket.setTimeout(5000, () => {
      socket.destroy(new Error(`No response from ${this.registrar}`));
    });
    try {
      await once(socket, 'connect');
      const localHost = socket.localAddress!;
      socket.write(this.probeRequest('TCP', localHost, socket.localPort!), 'latin1');

      let data = '';
      for await (const chunk of socket) {
        data += (chunk as Buffer).toString('latin1');
        if (data.includes('\r\n\r\n')) {
          break;
        }
      }
      const response = parse(data) as SipResponse | undefined;
      if (!response) {
        throw new Error(`Bad response from ${this.registrar}`);
      }
      return this.seenBinding(response, {
        localPort,
        publicHost: localHost,
        publicPort: localPort,
      });
    } finally {
      socket.destroy();
    }
  }

  private probeRequest(protocol: 'UDP' | 'TCP', host: string, port: number): string {
    return stringify({
      method: 'OPTIONS',
      uri: this.registrar,
      headers: {
        via: [
          {
            version: '2.0',
            protocol,
            host,
            port,
            params: { branch: generateBranch(), rport: undefined },
          },
        ],
        to: { uri: this.registrar },
        from: { uri: this.aor, params: { tag: generateTag() } },
        'call-id': randomUUID(),
        cseq: { method: 'OPTIONS', seq: 1 },
        'max-forwards': 70,
        'user-agent': USER_AGENT,
      },
    });
  }
}
