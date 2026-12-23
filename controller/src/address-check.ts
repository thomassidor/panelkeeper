import { WebSocket } from 'ws';
import { CloseCode } from '@panelkeeper/protocol';

/**
 * What the controller found when it called its own public address the way a tablet does:
 * `ok`; `certificate` (not one tablets trust); `websocket` (HTTPS works, but the proxy doesn't pass
 * WebSockets); `other` (something else answers there); `unreachable` (from here: the controller's
 * container may not know a name that the tablets do).
 */
export interface AddressCheck {
  result: 'ok' | 'certificate' | 'websocket' | 'other' | 'unreachable';
  /** The technical reason, such as `ENOTFOUND` or `DEPTH_ZERO_SELF_SIGNED_CERT`. */
  detail: string | null;
}

/** OpenSSL's reasons to refuse a certificate, as Node gives them in `err.code`. */
const CERTIFICATE = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ALTNAME|CA_/;

/**
 * Opens a tablet's WebSocket at the public address, without credentials. The controller answers
 * that by closing with 4003, so that one answer proves the name, the certificate, the proxy and
 * its WebSocket headers at once.
 */
export function checkAddress(wsUrl: string, timeoutMs = 8_000): Promise<AddressCheck> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs, followRedirects: false });
    const timer = setTimeout(() => finish('unreachable', 'ETIMEDOUT'), timeoutMs);
    const finish = (result: AddressCheck['result'], detail: string | null) => {
      clearTimeout(timer);
      resolve({ result, detail });
      ws.terminate();
    };
    ws.on('close', (code) =>
      code === CloseCode.AuthFailed ? finish('ok', null) : finish('other', `closed with ${code}`),
    );
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      // 5xx: the proxy is there, but not what is behind it.
      finish((res.statusCode ?? 0) >= 500 ? 'other' : 'websocket', `HTTP ${res.statusCode}`);
    });
    ws.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ?? err.message;
      finish(CERTIFICATE.test(code) ? 'certificate' : 'unreachable', code);
    });
  });
}
