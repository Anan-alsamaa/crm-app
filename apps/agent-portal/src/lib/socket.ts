import { io, type Socket } from 'socket.io-client';
import { SOCKET_EVENTS } from '@yiji/shared-types';
import { auth } from './directus.js';
import { resolveUrl } from '@yiji/shared-config';

const SOCKET_URL = resolveUrl(
  'SOCKET_URL',
  import.meta.env.VITE_SOCKET_URL,
  'http://localhost:8080',
);

/**
 * The agent gateway socket is a SINGLETON across the whole app — every page
 * that needs realtime (inbox, conversation view, notification bell, …) calls
 * `getSocket()` and shares one connection.
 *
 * Why we stash it on `globalThis` rather than a module-level `let`:
 * Vite hot-reloads modules on every save during dev. A module-level singleton
 * vanishes when the module is replaced — the new module instance starts fresh
 * with no reference to the previously-opened socket, while the OLD socket is
 * still happily connected to the gateway. A subsequent `disconnectSocket()`
 * call would then no-op on the new module's `null` ref, and the gateway would
 * only notice the agent went away when its Engine.IO heartbeat timed out
 * (~25–45s later). That's exactly the "must reload :5173 before :5175 shows
 * offline" symptom. Hoisting to `globalThis` survives HMR; the matching
 * `import.meta.hot.dispose` below disconnects cleanly when the module is
 * about to be replaced so a fresh `getSocket()` mints a real new connection.
 */
declare global {
  // eslint-disable-next-line no-var
  var __yijiAgentSocket: Socket | undefined;
}

// --- Session-expiry signalling -------------------------------------------
// The gateway only validates the token on the initial handshake; an expired or
// missing token surfaces as a `connect_error`. We notify the app once so it can
// drop the dead session and send the agent to the login screen, instead of
// silently failing every realtime action (send, typing, attachment upload).

let onSessionExpired: (() => void) | null = null;
let sessionExpiredFired = false;

/** Register a handler for "the gateway rejected our token". AuthProvider uses
 *  this to log out + redirect. Pass null to unregister. */
export function setSessionExpiredHandler(fn: (() => void) | null): void {
  onSessionExpired = fn;
}

/** Gateway auth rejections arrive as connect_error with these messages
 *  ("missing token", "invalid agent token", "unauthorized", ...). Plain
 *  network blips (xhr/websocket/timeout) must NOT trip session expiry. */
function isAuthError(err: Error): boolean {
  return /token|unauthorized|inactive vendor/i.test(err.message);
}

/** Signal "the gateway rejected our token" exactly once. Stops the reconnect
 *  storm on the offending socket and notifies the app (logout + redirect).
 *  A later successful `connect` re-arms it. */
function fireSessionExpired(socket?: Socket): void {
  if (sessionExpiredFired) return;
  sessionExpiredFired = true;
  if (socket) {
    socket.io.opts.reconnection = false; // no point hammering with a dead token
    socket.disconnect();
  }
  onSessionExpired?.();
}

/** Connect the agent socket using the current Directus access token. */
export async function getSocket(): Promise<Socket> {
  if (globalThis.__yijiAgentSocket?.connected) return globalThis.__yijiAgentSocket;
  const socket = io(SOCKET_URL, {
    // `auth` is a FUNCTION, not a static object, on purpose. Socket.IO re-invokes
    // it before EVERY (re)connection attempt, so getToken() runs each time and
    // refreshes the Directus access token when it has expired. Without this, the
    // handshake token is captured once at io() time; after the ~15min access-token
    // TTL any auto-reconnect (network blip, gateway restart) resends the now-stale
    // token, the gateway rejects it as "invalid agent token", and Socket.IO loops
    // on that forever — the agent goes silently offline mid-session and uploads /
    // sends fail. Re-fetching lets a reconnect self-heal with a fresh token.
    // If the refresh token is also dead, getToken() resolves null → no token →
    // the connect_error handler below fires session-expiry (logout + redirect).
    auth: (cb: (data: Record<string, unknown>) => void) => {
      void auth
        .getToken()
        .then((token) => cb({ kind: 'agent', token: token ?? undefined }))
        .catch(() => cb({ kind: 'agent' }));
    },
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 10_000,
  });
  socket.on('connect', () => {
    sessionExpiredFired = false; // a good connection re-arms the signal
  });
  socket.on('connect_error', (err: Error) => {
    if (isAuthError(err)) fireSessionExpired(socket);
  });
  /*
   * A TAB THE SERVER CUT, STILL SIGNED IN, RECONNECTS (29 Nov 2026).
   * Socket.IO never reconnects after a SERVER-side disconnect. A tab left like
   * that looked alive, queued every reply and flushed them later - Nada's
   * "not sent, then sent twice". Our own sign-out clears the global first, so
   * it is never mistaken for this.
   */
  socket.on('disconnect', (reason: string) => {
    if (reason === 'io server disconnect' && globalThis.__yijiAgentSocket === socket) {
      socket.connect();
    }
  });
  globalThis.__yijiAgentSocket = socket;
  return socket;
}

export interface UploadedAttachment {
  id: string;
  type: string | null;
  filesize: number | null;
}

/**
 * Upload a file through the gateway, which validates MIME/size and proxies it
 * to Directus via the service account (agents and the widget share this path).
 * Resolves with the Directus file id to reference in `message:send`.
 */
export async function uploadAttachment(file: File): Promise<UploadedAttachment> {
  const socket = await getSocket();
  const content = await file.arrayBuffer();
  return new Promise<UploadedAttachment>((resolve, reject) => {
    // If the gateway rejects our token while the upload is buffered, don't wait
    // out the 20s timeout — fail fast with `session_expired` so the app's
    // session-expiry flow (toast + redirect) takes over immediately.
    const onAuthFail = (err: Error) => {
      if (!isAuthError(err)) return;
      cleanup();
      fireSessionExpired(socket);
      reject(new Error('session_expired'));
    };
    const cleanup = () => socket.off('connect_error', onAuthFail);
    socket.on('connect_error', onAuthFail);
    socket.timeout(20_000).emit(
      'attachment:upload',
      { filename: file.name, mimetype: file.type, content },
      (
        err: Error | null,
        res?: {
          ok?: boolean;
          id?: string;
          type?: string | null;
          filesize?: number | null;
          error?: string;
        },
      ) => {
        cleanup();
        if (err) return reject(new Error('upload_timeout'));
        if (res?.ok && res.id)
          resolve({ id: res.id, type: res.type ?? null, filesize: res.filesize ?? null });
        else reject(new Error(res?.error ?? 'upload_failed'));
      },
    );
  });
}

/**
 * `handover` = the agent chose "Hand them over and sign out": the gateway moves
 * their open chats at once instead of after the 90 s grace (owner, 29 Nov 2026).
 */
export function disconnectSocket(opts: { handover?: boolean } = {}): void {
  const s = globalThis.__yijiAgentSocket;
  // Drop the global reference first so any subsequent getSocket() call
  // mints a fresh connection rather than handing back this stale one.
  globalThis.__yijiAgentSocket = undefined;
  if (!s) return;
  try {
    if (s.connected) s.emit(SOCKET_EVENTS.agentLogout, { handover: opts.handover === true });
  } catch {
    // Best-effort — if emit throws (socket already half-torn) the fallback
    // below still runs.
  }
  // Socket.IO gotcha (documented): calling disconnect() immediately after
  // emit() can tear the transport down before the in-flight packet is
  // flushed, so the server never receives agent:logout. The gateway's
  // handler disconnects us anyway after processing the event, so we just
  // need a short-deferred local disconnect as a fallback for the case
  // where the server never processes the emit (network drop, gateway
  // bounce mid-flight). 500ms is plenty for the packet to leave on a
  // healthy connection.
  setTimeout(() => {
    if (s.connected) s.disconnect();
  }, 500);
}

// Vite HMR: when this module is about to be replaced, kill the old socket
// first so we don't leak a connection. In production this branch is dead
// code (import.meta.hot is undefined) and gets tree-shaken.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    globalThis.__yijiAgentSocket?.disconnect();
    globalThis.__yijiAgentSocket = undefined;
  });
}
