import { parseUri, stringifyUri } from '@vexyl.ai/sip';
import type { Dialog } from '@vexyl.ai/sip/stack';

/** Where the library sends in-dialog requests (BYE, INFO), set up by `accept()`. */
interface DialogRoute {
  _routeSet: { uri: string }[] | null;
  _remoteTarget: string | null;
  _natAddress: { host: string; port: number } | null;
}

/** Marks a URI as reachable over TCP, unless it names a transport already. */
function withTcp(uri: string): string {
  const parsed = parseUri(uri);
  if (!parsed || parsed.params?.transport) {
    return uri;
  }
  parsed.params = { ...parsed.params, transport: 'tcp' };
  return stringifyUri(parsed);
}

/**
 * Corrects where the library sends requests in a call we answered, once it's
 * accepted. Without this a BYE can go astray and the doorbell never hangs up:
 *
 * - The library reverses Record-Route as if we had placed the call. As the
 *   callee, the route set is Record-Route in order (RFC 3261 §12.1.1).
 * - It treats a Contact that differs from where the INVITE came from as NAT
 *   and redirects requests there. When a SIP server forwarded the INVITE, that
 *   address is the server's, not the doorbell's. Over TCP the source port is
 *   ephemeral, so it isn't somewhere to send to either.
 * - It sends to URIs without a transport over UDP, which a TCP-only stack
 *   can't do.
 */
export function fixInboundDialogRoute(dialog: Dialog, transport: 'udp' | 'tcp'): void {
  const route = dialog as unknown as DialogRoute;
  const headers = dialog.request?.headers;

  const recordRoute = headers?.['record-route'] as { uri: string }[] | undefined;
  if (Array.isArray(recordRoute) && recordRoute.length > 0) {
    route._routeSet = recordRoute.slice();
  }

  // A forwarded INVITE has a Via per hop; only the sender's own tells us about its NAT.
  const viaCount = Array.isArray(headers?.via) ? headers.via.length : 0;
  if (viaCount > 1 || transport === 'tcp') {
    route._natAddress = null;
  }

  if (transport === 'tcp') {
    if (route._remoteTarget) {
      route._remoteTarget = withTcp(route._remoteTarget);
    }
    route._routeSet = route._routeSet?.map(r => ({ ...r, uri: withTcp(r.uri) })) ?? null;
  }
}
