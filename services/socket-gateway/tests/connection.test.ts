import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SocketServer } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { SOCKET_EVENTS, rooms } from '@yiji/shared-types';

// validateAgentToken is imported directly by connection.ts (not injected), so
// we mock the module. Every other dependency (directus, verifier, producer) is
// injected and can be stubbed per-test.
vi.mock('../src/auth/agent-jwt.js', () => ({
  validateAgentToken: vi.fn(),
  tokenHasAdminAccess: vi.fn(async () => null),
}));

import { tokenHasAdminAccess, validateAgentToken } from '../src/auth/agent-jwt.js';
import { registerConnection, getAgentPresenceSnapshot } from '../src/connection.js';
import type { GatewayDirectus } from '../src/directus.js';
import type { CustomerVerifier } from '../src/auth/customer-jwt.js';
import { CustomerTokenError } from '../src/auth/customer-jwt.js';
import type { SideEffectProducer } from '../src/queue.js';

const mockedValidateAgentToken = vi.mocked(validateAgentToken);

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as never;

interface Stubs {
  directus: GatewayDirectus;
  verifier: CustomerVerifier;
  producer: SideEffectProducer & {
    conversationCreated: ReturnType<typeof vi.fn>;
    messageReceived: ReturnType<typeof vi.fn>;
  };
}

function makeStubs(over: Partial<Record<keyof GatewayDirectus, unknown>> = {}): Stubs {
  const directus = {
    resolveVendor: vi.fn(async () => ({ id: 'vendor-uuid', colors: { primary: '#abcabc' } })),
    upsertContact: vi.fn(async () => ({ id: 'contact-1', isNew: true, name: null, phone: null })),
    // Default: the customer already HAS a live thread, which most tests assume
    // (they emit into 'conv-1' straight after connecting). A test that wants the
    // brand-new-visitor path overrides this to return null.
    /* The real method returns the id AND `initiated_by`, because the widget
       must not greet a customer an agent has already written to. A stub
       returning a bare string made `existing.id` undefined and the
       handshake never completed — seven timeouts, no error naming the
       cause. */
    findLiveConversation: vi.fn(async () => ({ id: 'conv-1', initiatedBy: null })),
    findOrCreateConversation: vi.fn(async () => ({ id: 'conv-1', created: true })),
    createWalkInConversation: vi.fn(async () => ({ id: 'conv-walkin', created: true })),
    findResumableConversation: vi.fn(async () => null),
    persistMessage: vi.fn(async () => ({ id: 'msg-1', createdAt: '2026-01-01T00:00:00.000Z' })),
    deleteInternalNote: vi.fn(async () => true),
    // EMA-33 edit/delete: no row by default; tests that edit supply one.
    getMessageForEdit: vi.fn(async () => null),
    updateAgentMessage: vi.fn(async () => undefined),
    listAgentConversationIds: vi.fn(async () => ['conv-1']),
    loadConversationMessages: vi.fn(async () => []),
    getConversationStatus: vi.fn(async () => 'open'),
    // An agent replying to an UNOWNED chat claims it — see claim-on-reply.test.ts.
    claimConversationIfUnassigned: vi.fn(async () => true),
    getConversationAttachment: vi.fn(async () => null),
    ...over,
  } as unknown as GatewayDirectus;

  const verifier: CustomerVerifier = {
    verify: vi.fn(() => ({ vendor_id: 'yiji-vendor', customer_id: 'cust-1', email: 'a@b.com' })),
  };

  const producer = {
    conversationCreated: vi.fn(async () => undefined),
    messageReceived: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };

  return { directus, verifier, producer };
}

interface Harness {
  port: number;
  io: SocketServer;
  http: HttpServer;
  stubs: Stubs;
  close: () => Promise<void>;
}

async function startGateway(
  stubs: Stubs,
  extra: { presenceStore?: unknown } = {},
): Promise<Harness> {
  const http = createServer();
  const io = new SocketServer(http, { cors: { origin: '*' } });
  registerConnection({
    io,
    directus: stubs.directus,
    directusUrl: 'http://localhost:8055',
    verifier: stubs.verifier,
    producer: stubs.producer,
    logger: silentLogger,
    ...(extra as Record<string, unknown>),
  });
  await new Promise<void>((resolve) => http.listen(0, resolve));
  const port = (http.address() as AddressInfo).port;
  return {
    port,
    io,
    http,
    stubs,
    close: () =>
      new Promise<void>((resolve) => {
        io.close();
        http.close(() => resolve());
      }),
  };
}

/** Create a client socket without awaiting connection (listeners can be
 * attached synchronously before the server starts emitting). */
function openClient(port: number, auth: Record<string, unknown>): ClientSocket {
  return ioClient(`http://localhost:${port}`, {
    transports: ['websocket'],
    auth,
    forceNew: true,
    reconnection: false,
  });
}

function connect(port: number, auth: Record<string, unknown>): Promise<ClientSocket> {
  const client = openClient(port, auth);
  return new Promise((resolve, reject) => {
    client.on('connect', () => resolve(client));
    client.on('connect_error', (err) => reject(err));
  });
}

/** Open a customer client and resolve once it has received its `ready` frame.
 * Attaches the `ready` listener before connecting to avoid missing it. */
function connectCustomerReady(
  port: number,
  sockets: ClientSocket[],
  auth: Record<string, unknown> = { lazyConversation: true },
): Promise<ClientSocket> {
  const client = openClient(port, { kind: 'customer', token: 't', ...auth });
  sockets.push(client);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for ready')), 5000);
    client.once('ready', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Resolve with the first payload of `event`, or reject after `ms`. */
function waitFor<T = unknown>(client: ClientSocket, event: string, ms = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    client.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

/** Resolve iff `event` is NOT received within `ms`; reject if it arrives. Used
 * to assert an IDOR-blocked signal never reaches the foreign conversation room. */
function expectNoEvent(client: ClientSocket, event: string, ms = 150): Promise<void> {
  return new Promise((resolve, reject) => {
    const onEvent = () => reject(new Error(`unexpected ${event} received`));
    client.once(event, onEvent);
    setTimeout(() => {
      client.off(event, onEvent);
      resolve();
    }, ms);
  });
}

describe('socket-gateway connection handler (mocked Directus)', () => {
  let harness: Harness;
  const sockets: ClientSocket[] = [];

  beforeEach(() => {
    mockedValidateAgentToken.mockReset();
  });

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.disconnect();
    if (harness) await harness.close();
  });

  describe('customer auth + onboarding', () => {
    it('onboards a customer and emits ready with conversation + branding', async () => {
      harness = await startGateway(makeStubs());
      const readyPayloads: Array<{
        conversationId: string;
        branding: unknown;
        agentsOnline: number;
      }> = [];
      const client = openClient(harness.port, {
        kind: 'customer',
        token: 't',
        // This test is the NEW protocol: nothing is created at handshake.
        // The old-widget test below is the one that omits this flag.
        lazyConversation: true,
      });
      sockets.push(client);
      const readyP = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for ready')), 5000);
        client.once('ready', (p) => {
          clearTimeout(timer);
          readyPayloads.push(p);
          resolve();
        });
      });
      await readyP;
      const ready = readyPayloads[0]!;

      expect(ready.conversationId).toBe('conv-1');
      expect(ready.branding).toEqual({ primary: '#abcabc' });
      expect(typeof ready.agentsOnline).toBe('number');
      expect(harness.stubs.directus.resolveVendor).toHaveBeenCalledWith('yiji-vendor');
      expect(harness.stubs.directus.upsertContact).toHaveBeenCalledWith(
        'vendor-uuid',
        expect.objectContaining({ customer_id: 'cust-1' }),
      );
      // RESOLVED, not created. Connecting must never write a conversation —
      // that is what produced duplicate empty threads for a visitor who
      // scanned a QR code twice. See ensureConversation.
      expect(harness.stubs.directus.findLiveConversation).toHaveBeenCalledWith(
        'vendor-uuid',
        'contact-1',
      );
      expect(harness.stubs.directus.findOrCreateConversation).not.toHaveBeenCalled();
      expect(harness.stubs.directus.createWalkInConversation).not.toHaveBeenCalled();
    });

    /*
     * The duplicate-conversation regression.
     *
     * Reported from staging: ONE customer (0537301009) showed as TWO chats in
     * the agent inbox, same phone, one of them holding nothing but its own
     * system note. Both were walk-in QR sessions, created 19 minutes apart.
     *
     * The cause was that the conversation was created during the HANDSHAKE, so
     * opening the widget was enough to write a row — and a walk-in always
     * creates rather than reusing, so scanning the QR code twice (or simply
     * reloading the page) produced a second, empty thread.
     */
    it('creates NO conversation for a walk-in that connects but never speaks', async () => {
      const stubs = makeStubs({ findLiveConversation: vi.fn(async () => null) });
      stubs.verifier.verify = vi.fn(() => ({
        vendor_id: 'yiji-vendor',
        customer_id: 'cust-1',
        phone: '0537301009',
        walk_in: true,
      })) as unknown as CustomerVerifier['verify'];
      harness = await startGateway(stubs);
      await connectCustomerReady(harness.port, sockets);
      // Give any stray async creation a chance to land before asserting.
      await new Promise((r) => setTimeout(r, 150));
      expect(harness.stubs.directus.createWalkInConversation).not.toHaveBeenCalled();
      expect(harness.stubs.directus.findOrCreateConversation).not.toHaveBeenCalled();
    });

    it('creates exactly ONE conversation when a walk-in finally sends a message', async () => {
      const stubs = makeStubs({ findLiveConversation: vi.fn(async () => null) });
      stubs.verifier.verify = vi.fn(() => ({
        vendor_id: 'yiji-vendor',
        customer_id: 'cust-1',
        phone: '0537301009',
        walk_in: true,
      })) as unknown as CustomerVerifier['verify'];
      harness = await startGateway(stubs);
      const client = await connectCustomerReady(harness.port, sockets);
      // Two messages in the SAME tick: the classic way a lazy-create races
      // itself into making two rows.
      client.emit('message:send', { content: 'hello', clientMsgId: 'a' });
      client.emit('message:send', { content: 'anyone there?', clientMsgId: 'b' });
      await new Promise((r) => setTimeout(r, 400));
      expect(harness.stubs.directus.createWalkInConversation).toHaveBeenCalledTimes(1);
    });

    /*
     * The duplicate that survived the lazy path.
     *
     * Creating on first message stopped a reload from writing an EMPTY thread.
     * It did nothing for a walk-in who had already spoken: the page reloads,
     * the token is unverified, so the gateway will not resume by phone, and
     * the next message opens a second thread beside the first. Same person,
     * same number, twice in the inbox, minutes apart.
     *
     * The widget now offers back the id it was handed; the gateway honours it
     * only once the database says it is this contact's live thread.
     */
    describe('an unverified walk-in resumes the thread its OWN device opened', () => {
      const DEVICE_ID = 'c1f4e7a0-2b3d-4c5e-8f90-1a2b3c4d5e6f';
      const walkInVerify = (): CustomerVerifier['verify'] =>
        vi.fn(() => ({
          vendor_id: 'yiji-vendor',
          customer_id: 'cust-0537301009',
          phone: '0537301009',
          walk_in: true,
        })) as unknown as CustomerVerifier['verify'];

      /** Connect as a customer; collect the `ready` frame and any history seed. */
      async function openCustomer(auth: Record<string, unknown>): Promise<{
        client: ClientSocket;
        ready: { conversationId: string | null };
        history: { conversationId: string } | undefined;
      }> {
        const client = openClient(harness.port, {
          kind: 'customer',
          token: 't',
          lazyConversation: true,
          ...auth,
        });
        sockets.push(client);
        let history: { conversationId: string } | undefined;
        client.on('messages:history', (p: { conversationId: string }) => {
          history = p;
        });
        const ready = await new Promise<{ conversationId: string | null }>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timeout waiting for ready')), 5000);
          client.once('ready', (p) => {
            clearTimeout(timer);
            resolve(p);
          });
          client.on('connect_error', reject);
        });
        // The seed follows `ready`; give it a moment to land.
        await new Promise((r) => setTimeout(r, 100));
        return { client, ready, history };
      }

      it('resumes, history included, once the database confirms the id is theirs', async () => {
        const stubs = makeStubs({
          findLiveConversation: vi.fn(async () => null),
          findResumableConversation: vi.fn(async () => DEVICE_ID),
          loadConversationMessages: vi.fn(async () => [
            { id: 'm1', conversationId: DEVICE_ID, senderType: 'customer', content: 'cold' },
          ]),
        });
        stubs.verifier.verify = walkInVerify();
        harness = await startGateway(stubs);
        const { client, ready, history } = await openCustomer({
          resumeConversationId: DEVICE_ID,
        });

        expect(ready.conversationId).toBe(DEVICE_ID);
        expect(stubs.directus.findResumableConversation).toHaveBeenCalledWith(
          'vendor-uuid',
          'contact-1',
          DEVICE_ID,
        );
        // Their own messages, replayed to the device that sent them.
        expect(history?.conversationId).toBe(DEVICE_ID);

        client.emit('message:send', { content: 'still cold', clientMsgId: 'a' });
        await new Promise((r) => setTimeout(r, 300));
        expect(stubs.directus.createWalkInConversation).not.toHaveBeenCalled();
        expect(stubs.directus.findOrCreateConversation).not.toHaveBeenCalled();
      });

      it('starts fresh when the id is not this contact\u2019s live thread', async () => {
        // Solved since, or never theirs: the database says no, and the session
        // behaves exactly as one that offered nothing.
        const stubs = makeStubs({
          findLiveConversation: vi.fn(async () => null),
          findResumableConversation: vi.fn(async () => null),
          loadConversationMessages: vi.fn(async () => [{ id: 'm1', content: 'someone else' }]),
        });
        stubs.verifier.verify = walkInVerify();
        harness = await startGateway(stubs);
        const { client, ready, history } = await openCustomer({
          resumeConversationId: DEVICE_ID,
        });

        expect(ready.conversationId).toBeNull();
        expect(history).toBeUndefined();
        client.emit('message:send', { content: 'hello', clientMsgId: 'a' });
        await new Promise((r) => setTimeout(r, 300));
        expect(stubs.directus.createWalkInConversation).toHaveBeenCalledTimes(1);
      });

      it('never queries with something that is not shaped like an id', async () => {
        const stubs = makeStubs({ findLiveConversation: vi.fn(async () => null) });
        stubs.verifier.verify = walkInVerify();
        harness = await startGateway(stubs);
        await openCustomer({ resumeConversationId: { _nnull: true } });
        await openCustomer({ resumeConversationId: 'x'.repeat(200) });
        expect(stubs.directus.findResumableConversation).not.toHaveBeenCalled();
      });

      it('means nothing to an in-app customer: the contact owns the thread, not the device', async () => {
        // Default verifier, no walk_in claim: the live thread is resolved by
        // contact as before, whatever the device offers.
        const stubs = makeStubs();
        harness = await startGateway(stubs);
        const { ready } = await openCustomer({ resumeConversationId: DEVICE_ID });
        expect(ready.conversationId).toBe('conv-1');
        expect(stubs.directus.findResumableConversation).not.toHaveBeenCalled();
      });

      it('a walk-in by a number the app has since identified resumes at handshake, history included', async () => {
        // Known contact: the resume goes by CONTACT, and the history rule that
        // already allowed this case finally has an id to act on.
        const stubs = makeStubs({
          upsertContact: vi.fn(async () => ({
            id: 'contact-1',
            isNew: false,
            name: 'Sara',
            phone: '0537301009',
            externalCustomerId: 'yiji-77',
          })),
          loadConversationMessages: vi.fn(async () => [{ id: 'm1', content: 'earlier' }]),
        });
        stubs.verifier.verify = walkInVerify();
        harness = await startGateway(stubs);
        const { ready, history } = await openCustomer({});
        expect(ready.conversationId).toBe('conv-1');
        expect(history?.conversationId).toBe('conv-1');
        expect(stubs.directus.findResumableConversation).not.toHaveBeenCalled();
      });

      /*
       * REPORTED FROM PRODUCTION: an agent replied while the customer was away
       * and the customer never learned of it. Nothing pushes such a reply to a
       * handset (`customer-push` has no Yiji endpoint yet), so reopening the
       * widget is the ONLY way they can find it — and a 7-day `since` window
       * here was hiding replies to anything asked longer ago than that, while
       * the agent still saw the same thread whole.
       */
      it('replays the WHOLE live thread, with no time window', async () => {
        const stubs = makeStubs({
          upsertContact: vi.fn(async () => ({
            id: 'contact-1',
            isNew: false,
            name: 'Sara',
            phone: '0537301009',
            externalCustomerId: 'yiji-77',
          })),
          loadConversationMessages: vi.fn(async () => [
            { id: 'm1', content: 'a reply from days ago' },
          ]),
        });
        harness = await startGateway(stubs);
        const { history } = await openCustomer({});
        expect(history?.messages?.[0]?.content).toBe('a reply from days ago');
        // The decisive assertion: asked for the thread, not for a slice of it.
        const call = (stubs.directus.loadConversationMessages as ReturnType<typeof vi.fn>).mock
          .calls[0];
        expect(call?.[1]?.since).toBeUndefined();
      });
    });

    it('an OLD widget (no lazyConversation flag) still gets a conversation at handshake', async () => {
      // The widget bundle ships separately from the gateway. A stale bundle
      // refuses to send until it holds a conversation id, so the gateway must
      // keep creating one for it — otherwise deploying this fix would silently
      // break every fresh session on the old widget.
      harness = await startGateway(makeStubs({ findLiveConversation: vi.fn(async () => null) }));
      const ready = await new Promise<{ conversationId: string | null }>((resolve, reject) => {
        const client = openClient(harness.port, { kind: 'customer', token: 't' }); // no flag
        sockets.push(client);
        const timer = setTimeout(() => reject(new Error('timeout')), 5000);
        client.once('ready', (p) => {
          clearTimeout(timer);
          resolve(p);
        });
        client.on('connect_error', reject);
      });
      expect(ready.conversationId).toBe('conv-1');
      expect(harness.stubs.directus.findOrCreateConversation).toHaveBeenCalledTimes(1);
    });

    it('seeds a returning customer with messages:history', async () => {
      harness = await startGateway(
        makeStubs({
          loadConversationMessages: vi.fn(async () => [
            {
              id: 'm1',
              senderType: 'customer',
              content: 'earlier message',
              createdAt: '2026-01-01T00:00:00.000Z',
              attachments: [],
            },
          ]),
        }),
      );
      const client = openClient(harness.port, { kind: 'customer', token: 't' });
      sockets.push(client);
      const history = await waitFor<{ conversationId: string; messages: Array<{ id: string }> }>(
        client,
        'messages:history',
      );
      expect(history.conversationId).toBe('conv-1');
      expect(history.messages[0]!.id).toBe('m1');
    });

    it('rejects a customer when the vendor is unknown/inactive', async () => {
      harness = await startGateway(makeStubs({ resolveVendor: vi.fn(async () => null) }));
      await expect(connect(harness.port, { kind: 'customer', token: 't' })).rejects.toThrow(
        /unknown or inactive vendor/,
      );
    });

    it('rejects a customer with a missing token', async () => {
      harness = await startGateway(makeStubs());
      await expect(connect(harness.port, { kind: 'customer' })).rejects.toThrow(/missing token/);
    });

    it('rejects a customer when the verifier throws', async () => {
      const stubs = makeStubs();
      (stubs.verifier.verify as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new CustomerTokenError('token invalid');
      });
      harness = await startGateway(stubs);
      await expect(connect(harness.port, { kind: 'customer', token: 'bad' })).rejects.toThrow(
        /token invalid/,
      );
    });
  });

  /**
   * A presence registry with real Redis semantics: a set, and a count read from
   * it. Declared at this level because both the agent-onboarding tests (which
   * check WHO gets published) and the presence-broadcast tests (which check the
   * ORDER of publish and count) need it.
   */
  function fakePresenceStore() {
    const members = new Set<string>();
    const order: string[] = [];
    return {
      members,
      order,
      online: async (id: string) => {
        members.add(id);
      },
      offline: async (id: string) => {
        order.push('offline');
        members.delete(id);
      },
      onlineCount: async () => {
        order.push('count');
        return members.size;
      },
      touch: async () => undefined,
    };
  }

  describe('agent auth + onboarding', () => {
    it('rejects an agent with a missing token', async () => {
      harness = await startGateway(makeStubs());
      await expect(connect(harness.port, { kind: 'agent' })).rejects.toThrow(/missing token/);
    });

    it('rejects an agent when the token is invalid', async () => {
      mockedValidateAgentToken.mockResolvedValue(null);
      harness = await startGateway(makeStubs());
      await expect(connect(harness.port, { kind: 'agent', token: 'nope' })).rejects.toThrow(
        /invalid agent token/,
      );
    });

    it('onboards an agent and joins their assigned conversation rooms', async () => {
      mockedValidateAgentToken.mockResolvedValue({ id: 'agent-1', role: 'WeCare Agent' });
      harness = await startGateway(makeStubs());
      const client = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(client);
      // Give the async onAgentConnect joins a tick to settle.
      await new Promise((r) => setTimeout(r, 30));
      expect(harness.stubs.directus.listAgentConversationIds).toHaveBeenCalledWith('agent-1');
    });

    it('publishes a WeCare Supervisor to presence — they work the queue too', async () => {
      const store = fakePresenceStore();
      mockedValidateAgentToken.mockResolvedValue({ id: 'sup-1', role: 'WeCare Supervisor' });
      harness = await startGateway(makeStubs(), { presenceStore: store });
      const client = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(client);
      await new Promise((r) => setTimeout(r, 30));
      expect(store.members.has('sup-1')).toBe(true);
    });

    it('does NOT publish an admin to presence, though it still lets them in', async () => {
      /*
       * "Idle" must mean idle ON THE FLOOR (owner, 2026-09-14).
       *
       * Presence used to record anyone whose token validated, so a WeCare Admin
       * or Administrator reading the agent portal was published as an available
       * agent. Routing never picked them — the roster filters by role — but the
       * same set tells a CUSTOMER how many agents are available, so a manager
       * with the tab open made the widget promise somebody was there.
       *
       * They are still admitted: watching the queue in realtime is the whole
       * point of their being in this portal.
       */
      const store = fakePresenceStore();
      mockedValidateAgentToken.mockResolvedValue({ id: 'admin-1', role: 'WeCare Admin' });
      harness = await startGateway(makeStubs(), { presenceStore: store });
      const client = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(client);
      await new Promise((r) => setTimeout(r, 30));
      expect(client.connected).toBe(true);
      expect(harness.stubs.directus.listAgentConversationIds).toHaveBeenCalledWith('admin-1');
      expect(store.members.has('admin-1')).toBe(false);
    });

    it('keeps a non-routable role out of the LOCAL map too, not just the shared one', async () => {
      /*
       * BOTH HALVES OR NEITHER.
       *
       * Gating only the shared registry fixed routing and left the customer
       * lied to: the announced count is `max(shared, local)`, and
       * `/debug/presence` reports the local map by itself. Measured against
       * production after v1.15.7 — the Redis set correctly omitted the
       * Administrator while this map still listed them with three sockets.
       */
      const store = fakePresenceStore();
      mockedValidateAgentToken.mockResolvedValue({ id: 'admin-local-1', role: 'Administrator' });
      harness = await startGateway(makeStubs(), { presenceStore: store });
      const client = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(client);
      await new Promise((r) => setTimeout(r, 30));
      const listed = getAgentPresenceSnapshot().agents.map((a) => a.userId);
      expect(listed).not.toContain('admin-local-1');
      expect(store.members.has('admin-local-1')).toBe(false);
      // Still admitted and still joined to their rooms — they watch the queue.
      expect(client.connected).toBe(true);
    });
  });

  describe('message + note + signal handlers', () => {
    async function connectedAgent(): Promise<ClientSocket> {
      mockedValidateAgentToken.mockResolvedValue({ id: 'agent-1', role: 'agent' });
      const client = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(client);
      await new Promise((r) => setTimeout(r, 30));
      return client;
    }

    it('a WeCare Admin replying does NOT take ownership of the chat', async () => {
      /*
       * A manager may read any chat and reply to it — that is their job — but
       * the chat must never become theirs (owner, 2026-09-14).
       *
       * Claiming checked only that nobody owned it yet, so a manager answering
       * an unassigned chat took it out of the queue: it stopped being
       * unassigned, so no agent saw it in the pool, and the ladder's own
       * "already assigned" path skipped it. The chat quietly belonged to
       * somebody who is not on the floor.
       */
      mockedValidateAgentToken.mockResolvedValue({ id: 'admin-2', role: 'WeCare Admin' });
      harness = await startGateway(makeStubs());
      const admin = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(admin);
      await new Promise((r) => setTimeout(r, 30));

      const delivered = waitFor<{ id: string }>(admin, SOCKET_EVENTS.messageNew);
      admin.emit(SOCKET_EVENTS.messageSend, {
        conversationId: 'conv-1',
        content: 'let me help with that',
        clientMsgId: 'admin-msg-1',
      });
      await delivered; // the reply itself still lands

      expect(harness.stubs.directus.claimConversationIfUnassigned).not.toHaveBeenCalled();
    });

    it('a WeCare Agent replying to an unowned chat still claims it', async () => {
      // The counterpart: the credit for the work has to land on somebody, or a
      // customer's rating counts for no one.
      mockedValidateAgentToken.mockResolvedValue({ id: 'agent-claim-1', role: 'WeCare Agent' });
      harness = await startGateway(makeStubs());
      const agent = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(agent);
      await new Promise((r) => setTimeout(r, 30));

      const delivered = waitFor<{ id: string }>(agent, SOCKET_EVENTS.messageNew);
      agent.emit(SOCKET_EVENTS.messageSend, {
        conversationId: 'conv-1',
        content: 'on it',
        clientMsgId: 'agent-msg-1',
      });
      await delivered;
      await new Promise((r) => setTimeout(r, 30));

      expect(harness.stubs.directus.claimConversationIfUnassigned).toHaveBeenCalledWith(
        'conv-1',
        'agent-claim-1',
      );
    });

    it('message:send persists and broadcasts message:new + producer side-effect', async () => {
      harness = await startGateway(makeStubs());
      const agent = await connectedAgent();

      const got = waitFor<{ id: string; conversationId: string; senderType: string }>(
        agent,
        SOCKET_EVENTS.messageNew,
      );
      agent.emit(SOCKET_EVENTS.messageSend, {
        conversationId: 'conv-1',
        content: 'hello world',
        clientMsgId: 'c-1',
      });

      const msg = await got;
      expect(msg.id).toBe('msg-1');
      expect(msg.senderType).toBe('agent');
      expect(harness.stubs.directus.persistMessage).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'conv-1', content: 'hello world' }),
      );
      await new Promise((r) => setTimeout(r, 20));
      // The gateway forwards the message content too (for keyword automation).
      expect(harness.stubs.producer.messageReceived).toHaveBeenCalledWith('conv-1', 'hello world');
    });

    it('message:send with a bad payload emits a bad_payload error', async () => {
      harness = await startGateway(makeStubs());
      const agent = await connectedAgent();
      const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
      agent.emit(SOCKET_EVENTS.messageSend, { content: '' });
      expect((await err).code).toBe('bad_payload');
    });

    it('message:send emits persist_failed when Directus throws', async () => {
      harness = await startGateway(
        makeStubs({
          persistMessage: vi.fn(async () => {
            throw new Error('db down');
          }),
        }),
      );
      const agent = await connectedAgent();
      const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
      agent.emit(SOCKET_EVENTS.messageSend, {
        conversationId: 'conv-1',
        content: 'x',
        clientMsgId: 'm',
      });
      expect((await err).code).toBe('persist_failed');
    });

    it('message:send from a customer is REJECTED when targeting another conversation (IDOR)', async () => {
      // A customer socket is bound to conv-1 at handshake (stub returns conv-1).
      // Emitting with a different conversationId must be refused, not persisted —
      // otherwise it is cross-tenant message injection.
      harness = await startGateway(makeStubs());
      const customer = await connectCustomerReady(harness.port, sockets);
      const err = waitFor<{ code: string }>(customer, SOCKET_EVENTS.error);
      customer.emit(SOCKET_EVENTS.messageSend, {
        conversationId: 'conv-SOMEONE-ELSE',
        content: 'cross-tenant attempt',
        clientMsgId: 'x',
      });
      expect((await err).code).toBe('forbidden');
      await new Promise((r) => setTimeout(r, 20));
      expect(harness.stubs.directus.persistMessage).not.toHaveBeenCalled();
    });

    it('message:send from a customer into its OWN conversation still persists', async () => {
      harness = await startGateway(makeStubs());
      const customer = await connectCustomerReady(harness.port, sockets);
      const got = waitFor<{ id: string }>(customer, SOCKET_EVENTS.messageNew);
      customer.emit(SOCKET_EVENTS.messageSend, {
        conversationId: 'conv-1',
        content: 'legit message',
        clientMsgId: 'ok',
      });
      await got;
      expect(harness.stubs.directus.persistMessage).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'conv-1', senderType: 'customer' }),
      );
    });

    it('note:add (agent) broadcasts note:new', async () => {
      harness = await startGateway(makeStubs());
      const agent = await connectedAgent();
      const got = waitFor<{ id: string; isInternalNote: boolean }>(agent, SOCKET_EVENTS.noteNew);
      agent.emit(SOCKET_EVENTS.noteAdd, {
        conversationId: 'conv-1',
        content: 'internal note',
        clientMsgId: 'n-1',
      });
      const note = await got;
      expect(note.isInternalNote).toBe(true);
      expect(harness.stubs.directus.persistMessage).toHaveBeenCalledWith(
        expect.objectContaining({ isInternalNote: true }),
      );
    });

    it('note:delete (agent) broadcasts note:deleted', async () => {
      harness = await startGateway(makeStubs());
      const agent = await connectedAgent();
      const got = waitFor<{ noteId: string }>(agent, SOCKET_EVENTS.noteDeleted);
      agent.emit(SOCKET_EVENTS.noteDelete, { conversationId: 'conv-1', noteId: 'msg-1' });
      expect((await got).noteId).toBe('msg-1');
    });

    it('note:delete emits note_delete_rejected when not an internal note', async () => {
      harness = await startGateway(makeStubs({ deleteInternalNote: vi.fn(async () => false) }));
      const agent = await connectedAgent();
      const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
      agent.emit(SOCKET_EVENTS.noteDelete, { conversationId: 'conv-1', noteId: 'msg-1' });
      expect((await err).code).toBe('note_delete_rejected');
    });

    it('note:delete emits note_delete_failed when Directus throws', async () => {
      harness = await startGateway(
        makeStubs({
          deleteInternalNote: vi.fn(async () => {
            throw new Error('no permission');
          }),
        }),
      );
      const agent = await connectedAgent();
      const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
      agent.emit(SOCKET_EVENTS.noteDelete, { conversationId: 'conv-1', noteId: 'msg-1' });
      expect((await err).code).toBe('note_delete_failed');
    });

    it('conversation:updated fans out inbox:activity to agents', async () => {
      harness = await startGateway(makeStubs());
      const a1 = await connectedAgent();
      const a2 = await connectedAgent();
      const got = waitFor<{ conversationId: string }>(a2, SOCKET_EVENTS.inboxActivity);
      a1.emit(SOCKET_EVENTS.conversationUpdated, { conversationId: 'conv-99' });
      expect((await got).conversationId).toBe('conv-99');
    });

    it('a sent message tells every inbox WHO sent it, and never the content', async () => {
      /* The portal's new-chat alert (owner, 2026-10-13) fires on CUSTOMER
         messages only and clears on an agent's reply - it reads `senderType`.
         The content must not ride this broadcast: it reaches every agent. */
      harness = await startGateway(makeStubs());
      const a1 = await connectedAgent();
      const a2 = await connectedAgent();
      const got = waitFor<Record<string, unknown>>(a2, SOCKET_EVENTS.inboxActivity);
      a1.emit(SOCKET_EVENTS.messageSend, {
        conversationId: 'conv-1',
        content: 'private reply text',
        clientMsgId: 'alert-msg-1',
      });
      const e = await got;
      expect(e).toMatchObject({ conversationId: 'conv-1', senderType: 'agent' });
      expect(JSON.stringify(e)).not.toContain('private reply text');
    });

    it('conversation:updated that closes a conversation notifies the customer (CSAT)', async () => {
      harness = await startGateway(
        makeStubs({ getConversationStatus: vi.fn(async () => 'closed') }),
      );
      const customer = await connectCustomerReady(harness.port, sockets); // joins conv-1
      const agent = await connectedAgent();
      const closed = waitFor<{ conversationId: string; status: string }>(
        customer,
        'conversation:closed',
      );
      agent.emit(SOCKET_EVENTS.conversationUpdated, { conversationId: 'conv-1' });
      const evt = await closed;
      expect(evt.conversationId).toBe('conv-1');
      expect(evt.status).toBe('closed');
    });

    /*
     * EDIT / DELETE A SENT REPLY (owner, 2026-10-05 (EMA-33)). The gateway is
     * the guard: it re-reads the row and refuses anything but the sender's own
     * reply inside 15 minutes, and keeps the original wording once.
     */
    describe('message:edit / message:delete', () => {
      const ownRow = (over: Record<string, unknown> = {}) => ({
        id: 'msg-9',
        sender_type: 'agent',
        sender_user: 'agent-1',
        is_internal_note: false,
        date_created: new Date(Date.now() - 60_000).toISOString(),
        deleted_at: null,
        content: 'Your refund is 50 SAR',
        original_content: null,
        ...over,
      });

      it('message:new from an agent carries senderUserId', async () => {
        harness = await startGateway(makeStubs());
        const agent = await connectedAgent();
        const got = waitFor<{ senderUserId?: string }>(agent, SOCKET_EVENTS.messageNew);
        agent.emit(SOCKET_EVENTS.messageSend, {
          conversationId: 'conv-1',
          content: 'hi',
          clientMsgId: 'c1',
        });
        expect((await got).senderUserId).toBe('agent-1');
      });

      it('edits the own reply, keeps the original, and tells the CUSTOMER live', async () => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({ getMessageForEdit: vi.fn(async () => ownRow()), updateAgentMessage }),
        );
        const customer = await connectCustomerReady(harness.port, sockets);
        const agent = await connectedAgent();
        const got = waitFor<{ messageId: string; content: string; editedAt: string }>(
          customer,
          SOCKET_EVENTS.messageEdited,
        );
        agent.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-9',
          content: '  Your refund is 60 SAR ',
        });
        const evt = await got;
        expect(evt).toMatchObject({ messageId: 'msg-9', content: 'Your refund is 60 SAR' });
        expect(evt.editedAt).toBeTruthy();
        expect(updateAgentMessage).toHaveBeenCalledWith(
          'msg-9',
          expect.objectContaining({
            content: 'Your refund is 60 SAR',
            originalContent: 'Your refund is 50 SAR',
          }),
        );
      });

      it('refreshes every inbox SILENTLY — an edit is not a new message', async () => {
        harness = await startGateway(makeStubs({ getMessageForEdit: vi.fn(async () => ownRow()) }));
        const agent = await connectedAgent();
        const got = waitFor<{ conversationId: string; silent?: boolean }>(
          agent,
          SOCKET_EVENTS.inboxActivity,
        );
        agent.emit(SOCKET_EVENTS.messageDelete, { conversationId: 'conv-1', messageId: 'msg-9' });
        expect(await got).toEqual({ conversationId: 'conv-1', silent: true });
      });

      it('a second edit does NOT overwrite original_content', async () => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({
            getMessageForEdit: vi.fn(async () => ownRow({ content: 'v2', original_content: 'v1' })),
            updateAgentMessage,
          }),
        );
        const agent = await connectedAgent();
        const got = waitFor(agent, SOCKET_EVENTS.messageEdited);
        agent.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-9',
          content: 'v3',
        });
        await got;
        expect(updateAgentMessage).toHaveBeenCalledWith(
          'msg-9',
          expect.objectContaining({ content: 'v3', originalContent: undefined }),
        );
      });

      it('soft-deletes: content blanked, original kept, customer told with no content', async () => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({ getMessageForEdit: vi.fn(async () => ownRow()), updateAgentMessage }),
        );
        const customer = await connectCustomerReady(harness.port, sockets);
        const agent = await connectedAgent();
        const got = waitFor<Record<string, unknown>>(customer, SOCKET_EVENTS.messageDeleted);
        agent.emit(SOCKET_EVENTS.messageDelete, { conversationId: 'conv-1', messageId: 'msg-9' });
        const evt = await got;
        expect(evt.messageId).toBe('msg-9');
        expect(evt.deletedAt).toBeTruthy();
        expect(evt).not.toHaveProperty('content');
        expect(updateAgentMessage).toHaveBeenCalledWith(
          'msg-9',
          expect.objectContaining({ content: '', originalContent: 'Your refund is 50 SAR' }),
        );
      });

      it.each([
        ['not_own_message', { sender_user: 'agent-2' }],
        ['not_own_message', { sender_type: 'customer', sender_user: null }],
        ['not_own_message', { is_internal_note: true }],
        ['edit_window_closed', { date_created: new Date(Date.now() - 16 * 60_000).toISOString() }],
        ['already_deleted', { deleted_at: new Date().toISOString() }],
      ])('refuses with %s and writes nothing', async (code, over) => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({ getMessageForEdit: vi.fn(async () => ownRow(over)), updateAgentMessage }),
        );
        const agent = await connectedAgent();
        const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
        agent.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-9',
          content: 'changed',
        });
        expect((await err).code).toBe(code);
        const err2 = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
        agent.emit(SOCKET_EVENTS.messageDelete, { conversationId: 'conv-1', messageId: 'msg-9' });
        expect((await err2).code).toBe(code);
        expect(updateAgentMessage).not.toHaveBeenCalled();
      });

      /* Owner, 2026-10-22: the Administrator (admin access) may change ANY
         agent's reply - inside the 15 minutes, never a customer's words. */
      it('the Administrator may delete another agent’s reply', async () => {
        vi.mocked(tokenHasAdminAccess).mockResolvedValueOnce({ id: 'agent-1' });
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({
            getMessageForEdit: vi.fn(async () => ownRow({ sender_user: 'agent-2' })),
            updateAgentMessage,
          }),
        );
        const agent = await connectedAgent();
        const got = waitFor(agent, SOCKET_EVENTS.messageDeleted);
        agent.emit(SOCKET_EVENTS.messageDelete, { conversationId: 'conv-1', messageId: 'msg-9' });
        await got;
        expect(updateAgentMessage).toHaveBeenCalledWith(
          'msg-9',
          expect.objectContaining({ content: '' }),
        );
      });

      it.each([
        ['not_own_message', { sender_type: 'customer', sender_user: null }],
        [
          'edit_window_closed',
          {
            sender_user: 'agent-2',
            date_created: new Date(Date.now() - 16 * 60_000).toISOString(),
          },
        ],
      ])('the Administrator is still refused with %s', async (code, over) => {
        vi.mocked(tokenHasAdminAccess).mockResolvedValueOnce({ id: 'agent-1' });
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({ getMessageForEdit: vi.fn(async () => ownRow(over)), updateAgentMessage }),
        );
        const agent = await connectedAgent();
        const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
        agent.emit(SOCKET_EVENTS.messageDelete, { conversationId: 'conv-1', messageId: 'msg-9' });
        expect((await err).code).toBe(code);
        expect(updateAgentMessage).not.toHaveBeenCalled();
      });

      it('refuses a message that is not in the named conversation', async () => {
        harness = await startGateway(makeStubs({ getMessageForEdit: vi.fn(async () => null) }));
        const agent = await connectedAgent();
        const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
        agent.emit(SOCKET_EVENTS.messageDelete, { conversationId: 'conv-1', messageId: 'x' });
        expect((await err).code).toBe('not_found');
      });

      it('refuses an empty edit as bad_payload', async () => {
        harness = await startGateway(makeStubs({ getMessageForEdit: vi.fn(async () => ownRow()) }));
        const agent = await connectedAgent();
        const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
        agent.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-9',
          content: '   ',
        });
        expect((await err).code).toBe('bad_payload');
      });

      /*
       * THE CUSTOMER'S OWN MESSAGES (owner, 2026-10-07). Same window, same soft
       * delete, same broadcast — so the agent sees it live — but only a message
       * this customer sent, in the one conversation their socket is bound to.
       */
      const customerRow = (over: Record<string, unknown> = {}) => ({
        id: 'msg-c1',
        sender_type: 'customer',
        sender_user: null,
        sender_contact: 'contact-1',
        conversation: 'conv-1',
        is_internal_note: false,
        date_created: new Date(Date.now() - 60_000).toISOString(),
        deleted_at: null,
        content: 'my order is 1234',
        original_content: null,
        ...over,
      });

      it('a customer edits their OWN message and the AGENT is told live', async () => {
        const updateAgentMessage = vi.fn(async () => undefined);
        const getMessageForEdit = vi.fn(async () => customerRow());
        harness = await startGateway(makeStubs({ getMessageForEdit, updateAgentMessage }));
        const agent = await connectedAgent();
        const customer = await connectCustomerReady(harness.port, sockets);
        const got = waitFor<{ messageId: string; content: string; editedAt: string }>(
          agent,
          SOCKET_EVENTS.messageEdited,
        );
        customer.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-c1',
          content: ' my order is 1235 ',
        });
        const evt = await got;
        expect(evt).toMatchObject({ messageId: 'msg-c1', content: 'my order is 1235' });
        expect(getMessageForEdit).toHaveBeenCalledWith('conv-1', 'msg-c1');
        expect(updateAgentMessage).toHaveBeenCalledWith(
          'msg-c1',
          expect.objectContaining({
            content: 'my order is 1235',
            originalContent: 'my order is 1234',
          }),
        );
      });

      it('a customer deletes their OWN message (photo too) and the AGENT is told live', async () => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({
            getMessageForEdit: vi.fn(async () => customerRow({ content: '' })),
            updateAgentMessage,
          }),
        );
        const agent = await connectedAgent();
        const customer = await connectCustomerReady(harness.port, sockets);
        const got = waitFor<Record<string, unknown>>(agent, SOCKET_EVENTS.messageDeleted);
        customer.emit(SOCKET_EVENTS.messageDelete, {
          conversationId: 'conv-1',
          messageId: 'msg-c1',
        });
        const evt = await got;
        expect(evt).toMatchObject({ conversationId: 'conv-1', messageId: 'msg-c1' });
        expect(evt).not.toHaveProperty('content');
        expect(updateAgentMessage).toHaveBeenCalledWith(
          'msg-c1',
          expect.objectContaining({ content: '', deletedAt: expect.any(String) }),
        );
      });

      it.each([
        [
          "an agent's reply",
          { sender_type: 'agent', sender_user: 'agent-1', sender_contact: null },
        ],
        ["another customer's message", { sender_contact: 'contact-2' }],
        ['a message from another conversation', { conversation: 'conv-other' }],
      ])('a customer cannot change %s', async (_label, over) => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({
            getMessageForEdit: vi.fn(async () => customerRow(over)),
            updateAgentMessage,
          }),
        );
        const customer = await connectCustomerReady(harness.port, sockets);
        const err = waitFor<{ code: string }>(customer, SOCKET_EVENTS.error);
        customer.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-c1',
          content: 'changed',
        });
        expect((await err).code).toBe('not_own_message');
        const err2 = waitFor<{ code: string }>(customer, SOCKET_EVENTS.error);
        customer.emit(SOCKET_EVENTS.messageDelete, {
          conversationId: 'conv-1',
          messageId: 'msg-c1',
        });
        expect((await err2).code).toBe('not_own_message');
        expect(updateAgentMessage).not.toHaveBeenCalled();
      });

      it('a customer naming ANOTHER conversation is refused before any read', async () => {
        const getMessageForEdit = vi.fn(async () => customerRow({ conversation: 'conv-x' }));
        harness = await startGateway(makeStubs({ getMessageForEdit }));
        const customer = await connectCustomerReady(harness.port, sockets);
        const err = waitFor<{ code: string }>(customer, SOCKET_EVENTS.error);
        customer.emit(SOCKET_EVENTS.messageDelete, {
          conversationId: 'conv-x',
          messageId: 'msg-c1',
        });
        expect((await err).code).toBe('forbidden');
        expect(getMessageForEdit).not.toHaveBeenCalled();
      });

      it('a customer cannot change a message after 15 minutes', async () => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({
            getMessageForEdit: vi.fn(async () =>
              customerRow({ date_created: new Date(Date.now() - 16 * 60_000).toISOString() }),
            ),
            updateAgentMessage,
          }),
        );
        const customer = await connectCustomerReady(harness.port, sockets);
        const err = waitFor<{ code: string }>(customer, SOCKET_EVENTS.error);
        customer.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-c1',
          content: 'late',
        });
        expect((await err).code).toBe('edit_window_closed');
        expect(updateAgentMessage).not.toHaveBeenCalled();
      });

      it('a customer cannot EDIT a photo-only message (there is no text)', async () => {
        const updateAgentMessage = vi.fn(async () => undefined);
        harness = await startGateway(
          makeStubs({
            getMessageForEdit: vi.fn(async () => customerRow({ content: '' })),
            updateAgentMessage,
          }),
        );
        const customer = await connectCustomerReady(harness.port, sockets);
        const err = waitFor<{ code: string }>(customer, SOCKET_EVENTS.error);
        customer.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-c1',
          content: 'caption',
        });
        expect((await err).code).toBe('not_editable');
        expect(updateAgentMessage).not.toHaveBeenCalled();
      });

      it('reports edit_failed when the write throws', async () => {
        harness = await startGateway(
          makeStubs({
            getMessageForEdit: vi.fn(async () => ownRow()),
            updateAgentMessage: vi.fn(async () => {
              throw new Error('403');
            }),
          }),
        );
        const agent = await connectedAgent();
        const err = waitFor<{ code: string }>(agent, SOCKET_EVENTS.error);
        agent.emit(SOCKET_EVENTS.messageEdit, {
          conversationId: 'conv-1',
          messageId: 'msg-9',
          content: 'x',
        });
        expect((await err).code).toBe('edit_failed');
      });
    });
  });

  describe('typing + read signals between two parties', () => {
    it('typing:start from one socket reaches the other in the same conversation', async () => {
      harness = await startGateway(makeStubs());
      // two customers land in the same conversation (conv-1) per the stub
      const c1 = await connectCustomerReady(harness.port, sockets);
      const c2 = await connectCustomerReady(harness.port, sockets);

      const got = waitFor<{ isTyping: boolean }>(c2, SOCKET_EVENTS.typingUpdate);
      c1.emit(SOCKET_EVENTS.typingStart, { conversationId: 'conv-1' });
      expect((await got).isTyping).toBe(true);
    });

    it('read:ack is forwarded to the rest of the conversation room', async () => {
      harness = await startGateway(makeStubs());
      const c1 = await connectCustomerReady(harness.port, sockets);
      const c2 = await connectCustomerReady(harness.port, sockets);

      const got = waitFor<{ conversationId: string }>(c2, SOCKET_EVENTS.readAck);
      c1.emit(SOCKET_EVENTS.readAck, { conversationId: 'conv-1', lastMessageId: 'msg-1' });
      expect((await got).conversationId).toBe('conv-1');
    });

    // Plants an agent listener in a foreign conversation room (conv-OTHER) via
    // conversation:subscribe, then has a customer bound to conv-1 try to spoof a
    // signal into conv-OTHER. The IDOR guard must drop it silently.
    async function agentSubscribedTo(conversationId: string): Promise<ClientSocket> {
      mockedValidateAgentToken.mockResolvedValue({ id: 'agent-sub', role: 'agent' });
      const agent = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(agent);
      agent.emit(SOCKET_EVENTS.conversationSubscribe, { conversationId });
      await new Promise((r) => setTimeout(r, 30)); // let the room join settle
      return agent;
    }

    it('typing:start from a customer into ANOTHER conversation is dropped (IDOR)', async () => {
      harness = await startGateway(makeStubs());
      const customer = await connectCustomerReady(harness.port, sockets); // bound to conv-1
      const agent = await agentSubscribedTo('conv-OTHER');

      const noLeak = expectNoEvent(agent, SOCKET_EVENTS.typingUpdate, 150);
      customer.emit(SOCKET_EVENTS.typingStart, { conversationId: 'conv-OTHER' });
      await noLeak; // resolves only if the agent never received the spoofed typing
    });

    it('read:ack from a customer into ANOTHER conversation is dropped (IDOR)', async () => {
      harness = await startGateway(makeStubs());
      const customer = await connectCustomerReady(harness.port, sockets); // bound to conv-1
      const agent = await agentSubscribedTo('conv-OTHER');

      const noLeak = expectNoEvent(agent, SOCKET_EVENTS.readAck, 150);
      customer.emit(SOCKET_EVENTS.readAck, {
        conversationId: 'conv-OTHER',
        lastMessageId: 'msg-1',
      });
      await noLeak; // resolves only if the forged read receipt never reached conv-OTHER
    });
  });

  describe('presence broadcasts', () => {
    it('emits agents:presence with a numeric count when an agent connects', async () => {
      harness = await startGateway(makeStubs());
      // A customer is a stable observer of the global agents:presence pulse.
      const observer = await connectCustomerReady(harness.port, sockets);

      const presence = waitFor<{ count: number }>(observer, SOCKET_EVENTS.agentsPresence);
      // A ROUTABLE role, because only those produce a presence pulse now: the
      // count exists to tell a customer whether anyone can answer, so somebody
      // who can never be handed a chat must not move it.
      mockedValidateAgentToken.mockResolvedValue({
        id: 'agent-presence-1',
        role: 'WeCare Agent',
      });
      const agent = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(agent);
      expect((await presence).count).toBeGreaterThanOrEqual(1);
    });

    it('updates customer presence list on connect', async () => {
      harness = await startGateway(makeStubs());
      const c1 = await connectCustomerReady(harness.port, sockets);

      const update = waitFor<{ vendorId: string; online: string[] }>(
        c1,
        SOCKET_EVENTS.presenceUpdate,
      );
      const c2 = openClient(harness.port, { kind: 'customer', token: 't' });
      sockets.push(c2);
      const payload = await update;
      expect(payload.vendorId).toBe('vendor-uuid');
      expect(payload.online.length).toBeGreaterThanOrEqual(2);
    });

    /*
     * THE ORDER OF TWO LINES, WHICH IS THE WHOLE BUG.
     *
     * `broadcastAgentPresence` reads the SHARED Redis set and floors it at the
     * local count, so announcing before removing the agent announces them as
     * still present. The customer's header stayed "Online" after the only agent
     * signed out, and corrected itself only when the panel was closed and
     * reopened (a reconnect recomputes the count) — reported from production.
     *
     * This fake store has real Redis semantics: a set, and a count read from it.
     * With the broadcast ahead of the removal the asserted count here is 1, so
     * this test fails on the pre-fix source rather than merely describing it.
     */
    it('announces ZERO agents online the moment the last agent logs out', async () => {
      /*
       * ASSERTED AS A DROP, NOT AS AN ABSOLUTE ZERO.
       *
       * `agentPresence` is MODULE-level state with no reset, and agent sockets
       * from earlier tests in this file linger behind a 5s reconnect grace, so
       * the local floor here is whatever those left behind (it was 3). That is
       * a harness artefact; the product behaviour under test is that signing
       * out REMOVES this agent from the shared registry before the count is
       * read, so the announced figure falls. The Redis call order below is the
       * precise assertion — it is what inverted in the bug.
       */
      const store = fakePresenceStore();
      harness = await startGateway(makeStubs(), { presenceStore: store });
      const observer = await connectCustomerReady(harness.port, sockets);

      mockedValidateAgentToken.mockResolvedValue({
        id: 'agent-logout-1',
        role: 'WeCare Agent',
      });
      const agent = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(agent);
      // The connect pulse first, so the logout pulse is the one measured. Its
      // count is the baseline the logout has to fall below.
      const connectPulse = (
        await waitFor<{ count: number }>(observer, SOCKET_EVENTS.agentsPresence)
      ).count;
      await store.online('agent-logout-1');

      // What the gateway can see locally, EXCLUDING the agent about to leave:
      // the logout pulse must come back to exactly this.
      const localFloorBefore = connectPulse - 1;
      // Measure only the calls the LOGOUT makes: the connect pulse has already
      // read the count once, so an indexOf over the whole history would match
      // that earlier read and prove nothing about this ordering.
      store.order.length = 0;
      const offlinePulse = waitFor<{ count: number }>(observer, SOCKET_EVENTS.agentsPresence);
      agent.emit(SOCKET_EVENTS.agentLogout);

      // The customer is told immediately, without reconnecting — and the agent
      // who signed out is NOT counted among those online.
      const pulsed = (await offlinePulse).count;
      expect(pulsed).toBe(localFloorBefore);
      expect(pulsed).toBeLessThan(localFloorBefore + 1);
      // And the registry was cleared BEFORE the count was read: this exact
      // sequence is the fix. Reversed, the count reads 1 and the header lies.
      expect(store.order).toEqual(['offline', 'count']);
      expect(store.members.has('agent-logout-1')).toBe(false);
    });

    /*
     * REPORTED 29 Nov 2026 (Nada): replies "not getting sent", then sent twice
     * later. Signing out in ONE tab closed EVERY tab's socket from the server,
     * and Socket.IO never reconnects after a server-side disconnect - so the
     * other tabs, still signed in, silently queued every reply.
     */
    it("signing out in one tab leaves the agent's other tabs connected and online", async () => {
      const store = fakePresenceStore();
      harness = await startGateway(makeStubs(), { presenceStore: store });
      mockedValidateAgentToken.mockResolvedValue({ id: 'agent-two-tabs', role: 'WeCare Agent' });
      const tabA = await connect(harness.port, { kind: 'agent', token: 'good' });
      const tabB = await connect(harness.port, { kind: 'agent', token: 'good' });
      sockets.push(tabA, tabB);
      await store.online('agent-two-tabs');
      const aClosed = new Promise<void>((r) => tabA.once('disconnect', () => r()));
      tabA.emit(SOCKET_EVENTS.agentLogout);
      await aClosed;
      // Give the server a moment: had it closed tab B as well, it would show by now.
      await new Promise((r) => setTimeout(r, 150));
      expect(tabB.connected).toBe(true);
      // Still signed in elsewhere: not removed from the shared registry.
      expect(store.members.has('agent-two-tabs')).toBe(true);
    });
  });

  it('exposes namespaced rooms used by the handlers', () => {
    expect(rooms.conversation('conv-1')).toBe('conversation:conv-1');
    expect(rooms.agentsAll()).toBeTypeOf('string');
  });
});
