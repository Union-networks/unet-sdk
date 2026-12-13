import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { OfficialMessagingInboxRegistration } from './officialMessagingInbox.js';
import { describe, expect, it } from 'vitest';
import { createDirectLoginService, InMemoryDirectLoginAccountStore, InMemoryDirectLoginChallengeStore } from './directLogin.js';
import { createDirectLoginWebHandlers, createProviderSelfTestHandler, createUnetProtocolOptionsHandler } from './webAdapters.js';

describe('direct login web adapters', () => {
  function inboxFixture() {
    const origin = 'https://shop.example';
    const serviceId = 'shop';
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    let active = true;
    const accountStore = new InMemoryDirectLoginAccountStore();
    accountStore.getPublicKey = async () => active ? publicKey.export({ type: 'spki', format: 'pem' }).toString() : undefined;
    const challengeStore = new InMemoryDirectLoginChallengeStore(accountStore);
    const service = createDirectLoginService({ serviceId, origin, challengeStore, accountStore });
    const writes: OfficialMessagingInboxRegistration[] = [];
    const inboxStore = {
      register: async (registration: OfficialMessagingInboxRegistration) => { writes.push(registration); },
      resolve: async () => writes[0],
      retire: async () => undefined,
    };
    const handlers = createDirectLoginWebHandlers({ serviceId, origin, service, accountStore, inboxStore, exchange: async () => ({}) });
    const post = (registration: OfficialMessagingInboxRegistration, version?: string) =>
      handlers.officialInbox(new Request(origin + '/api/unet/official-inbox', {
        method: 'POST', headers: version === undefined ? {} : { 'x-unet-inbox-binding': version },
        body: JSON.stringify(registration),
      }));
    const signed = (patch: Partial<OfficialMessagingInboxRegistration> = {}) => {
      const r = { protocolVersion: 2 as const, serviceId, origin, scopedUserId: 'scoped_a',
        mailboxAddress: 'mbx_' + 'm'.repeat(32), recipientReference: 'b'.repeat(64),
        sendCapability: 'send_' + 'c'.repeat(43), recipientEncryptionPublicKey: 'A'.repeat(43),
        signedAtIso: new Date().toISOString(), ...patch };
      // Independent Android wire order; do not generate the expected digest with the helper under test.
      const payload = ['unet-official-inbox-registration-v2', r.serviceId, r.origin, r.scopedUserId,
        r.mailboxAddress, r.recipientEncryptionPublicKey, r.sendCapability, r.recipientReference, r.signedAtIso].join('\n');
      return { registration: { ...r, signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') },
        requestDigest: createHash('sha256').update(payload).digest('hex') };
    };
    return { signed, post, writes, inboxStore, retire: () => { active = false; } };
  }

  it('recovers a legacy registration with the exact current Android digest and no rewrite', async () => {
    const f = inboxFixture();
    const old = f.signed({ signedAtIso: new Date(Date.now() - 30000).toISOString() });
    expect(await (await f.post(old.registration)).json()).toEqual({ success: true });
    const retry = f.signed();
    for (let i = 0; i < 2; i++) {
      const response = await f.post(retry.registration, '1');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ success: true, recipientBinding: { version: 1, requestDigest: retry.requestDigest } });
    }
    expect(f.writes).toEqual([old.registration]);
  });

  it('rejects unknown versions, forged or stale inputs, and ambiguous signed fields before writing', async () => {
    const f = inboxFixture();
    const { registration } = f.signed();
    expect((await f.post(registration, '2')).ok).toBe(false);
    expect((await f.post(registration, '1, 1')).ok).toBe(false);
    for (const invalid of [{ ...registration, signature: randomBytes(64).toString('base64url') },
      f.signed({ signedAtIso: new Date(Date.now() - 360000).toISOString() }).registration,
      f.signed({ origin: 'https://wrong.example' }).registration,
      f.signed({ serviceId: 'other' }).registration,
      f.signed({ scopedUserId: 'scoped\nother' }).registration,
      f.signed({ recipientEncryptionPublicKey: 'a'.repeat(32) }).registration]) {
      expect((await f.post(invalid, '1')).ok).toBe(false);
    }
    expect(f.writes).toHaveLength(0);
  });

  it('does not acknowledge uncommitted, substituted or retired custom-store registrations', async () => {
    for (const change of [undefined, { mailboxAddress: 'mbx_' + 'x'.repeat(32) }, { recipientReference: 'a'.repeat(64) },
      { recipientEncryptionPublicKey: randomBytes(32).toString('base64url') }, { sendCapability: 'send_' + 'z'.repeat(43) }]) {
      const f = inboxFixture();
      f.inboxStore.register = async r => { if (change) f.writes.push({ ...r, ...change }); };
      const response = await f.post(f.signed().registration, '1');
      expect(response.ok).toBe(false);
      expect(await response.json()).toEqual({ success: false, error: 'unet_provider_request_failed' });
    }
    const f = inboxFixture();
    f.inboxStore.register = async r => { f.writes.push(r); f.retire(); };
    expect((await f.post(f.signed().registration, '1')).ok).toBe(false);
  });

  it('creates, approves, polls, and exchanges a provider-owned session', async () => {
    const accountStore = new InMemoryDirectLoginAccountStore();
    const challengeStore = new InMemoryDirectLoginChallengeStore(accountStore);
    const service = createDirectLoginService({ serviceId: 'shop', origin: 'https://shop.example', challengeStore, accountStore });
    let exchanges = 0;
    const handlers = createDirectLoginWebHandlers({ serviceId: 'shop', origin: 'https://shop.example', service, accountStore, exchange: async () => { exchanges++; return { success: true }; } });
    const headers = { origin: 'https://shop.example', 'content-type': 'application/json' };
    const created = await handlers.challenge(new Request('https://shop.example/api/unet/login/challenge', { method: 'POST', headers }));
    const setCookie = created.headers.get('set-cookie')!;
    expect(setCookie).toContain('Secure; HttpOnly; SameSite=Strict');
    const cookie = setCookie.split(';')[0]!;
    const { challenge } = await created.json() as any;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signedAtIso = new Date().toISOString();
    const message = ['unet-direct-login-v2', 'shop', 'https://shop.example', challenge.requestRef, challenge.challenge, challenge.expiresAtIso, 'scoped_a', publicKeyPem, signedAtIso].join('\n');
    const approval = { protocolVersion: 2, requestRef: challenge.requestRef, serviceId: 'shop', origin: 'https://shop.example', scopedUserId: 'scoped_a', accountPublicKeyPem: publicKeyPem, signedAtIso, signature: sign(null, Buffer.from(message), privateKey).toString('base64url') };
    expect((await handlers.approve(new Request('https://shop.example/api/unet/login/approve', { method: 'POST', body: JSON.stringify(approval) }))).status).toBe(200);
    const statusUrl = `https://shop.example/api/unet/login/status?requestRef=${challenge.requestRef}`;
    expect((await handlers.challengeStatus(new Request(statusUrl))).status).toBe(403);
    const polled = await (await handlers.challengeStatus(new Request(statusUrl, { headers: { cookie } }))).json();
    expect(polled).toEqual({ success: true, state: 'approved' });
    const exchange = (requestHeaders: Record<string, string>) => handlers.exchange(new Request('https://shop.example/api/unet/login/exchange', { method: 'POST', headers: requestHeaders, body: JSON.stringify({ requestRef: challenge.requestRef }) }));
    expect((await exchange(headers)).status).toBe(403);
    expect((await exchange({ ...headers, cookie, origin: 'https://evil.example' })).status).toBe(403);
    expect((await exchange({ ...headers, cookie })).status).toBe(200);
    expect((await exchange({ ...headers, cookie })).status).not.toBe(200);
    expect(exchanges).toBe(1);
  });

  it('advertises protocol contracts and runs only authenticated non-persisting self-tests', async () => {
    const options = await createUnetProtocolOptionsHandler({ methods: ['POST'], capabilities: ['direct_login'] })();
    expect(options.status).toBe(204);
    expect(options.headers.get('x-unet-protocol-version')).toBe('2');
    let databaseChecks = 0;
    const handler = createProviderSelfTestHandler({
      serviceId: 'shop',
      authorize: async (request) => request.headers.get('authorization') === 'signed-control-request',
      checks: { database: async () => { databaseChecks += 1; } },
    });
    const body = JSON.stringify({ version: 1, action: 'provider.self-test', serviceId: 'shop', checks: ['database'] });
    expect((await handler(new Request('https://shop.example/api/unet/self-test', { method: 'POST', body }))).status).toBe(403);
    expect((await handler(new Request('https://shop.example/api/unet/self-test', { method: 'POST', headers: { authorization: 'signed-control-request' }, body }))).status).toBe(200);
    expect(databaseChecks).toBe(1);
  });
});
