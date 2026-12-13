import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDirectLoginService, type DirectLoginChallenge } from './directLogin.js';
import { ensureDirectLoginSchema, PostgresDirectLoginAccountStore, PostgresDirectLoginChallengeStore, type DirectLoginSqlPool } from './directLoginPostgres.js';
import { createDirectLoginWebHandlers } from './webAdapters.js';
import { ensureOfficialMessagingInboxSchema, PostgresOfficialMessagingInboxStore } from './officialMessagingInbox.js';

const url = process.env.UNET_SECURITY_TEST_POSTGRES_URL;
describe.skipIf(!url)('web adapter boundaries with real PostgreSQL', { timeout: 30_000 }, () => {
  const origin = 'https://shop.test';
  const schema = `unet_security_test_${randomBytes(8).toString('hex')}`;
  let db: DirectLoginSqlPool & { end(): Promise<void> };
  let admin: DirectLoginSqlPool & { end(): Promise<void> };
  beforeAll(async () => {
    if (new URL(url!).pathname !== '/unet_security_test') throw new Error('dedicated_test_database_required');
    const pg = await import('pg');
    admin = new pg.Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 12 });
    await ensureDirectLoginSchema(db);
    await ensureOfficialMessagingInboxSchema(db);
  });
  afterAll(async () => {
    await db?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });

  function fixture() {
    const accountStore = new PostgresDirectLoginAccountStore(db);
    const challengeStore = new PostgresDirectLoginChallengeStore(db);
    const service = createDirectLoginService({ serviceId: 'shop', origin, accountStore, challengeStore });
    let exchanges = 0;
    const inboxStore = new PostgresOfficialMessagingInboxStore(db);
    const handlers = createDirectLoginWebHandlers({ serviceId: 'shop', origin, service, accountStore, inboxStore,
      exchange: async () => { exchanges++; return { success: true }; } });
    const post = (path: string, body: unknown, cookie?: string, suppliedOrigin = origin) => new Request(`${origin}/api/unet/login/${path}`, {
      method: 'POST', headers: { origin: suppliedOrigin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
    });
    async function challenge() {
      const response = await handlers.challenge(post('challenge', {}));
      expect(response.status).toBe(200);
      const body = await response.json() as { challenge: DirectLoginChallenge };
      const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
      const secret = cookie.slice(cookie.indexOf('=') + 1);
      expect(JSON.stringify(body)).not.toContain(secret);
      expect(JSON.stringify(await challengeStore.get(body.challenge.requestRef))).not.toContain(secret);
      return { challenge: body.challenge, cookie };
    }
    async function approve(challenge: DirectLoginChallenge) {
      const keys = generateKeyPairSync('ed25519');
      const scopedUserId = `synthetic_${randomBytes(8).toString('hex')}`;
      const accountPublicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const signedAtIso = new Date().toISOString();
      const message = ['unet-direct-login-v2', 'shop', origin, challenge.requestRef, challenge.challenge, challenge.expiresAtIso, scopedUserId, accountPublicKeyPem, signedAtIso].join('\n');
      const response = await handlers.approve(post('approval', { protocolVersion: 2, serviceId: 'shop', origin, requestRef: challenge.requestRef,
        scopedUserId, accountPublicKeyPem, signedAtIso, signature: sign(null, Buffer.from(message), keys.privateKey).toString('base64url') }));
      expect(response.status).toBe(200);
      return { keys, scopedUserId };
    }
    return { accountStore, inboxStore, service, handlers, post, challenge, approve, exchanges: () => exchanges };
  }

  it('does not persist a request that expires while waiting for the account lock', async () => {
    const f = fixture();
    const { scopedUserId } = await f.approve((await f.challenge()).challenge);
    const blocker = await db.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM unet_service_accounts_v2 WHERE scoped_user_id=$1 FOR UPDATE', [scopedUserId]);
      const signedAtIso = new Date(Date.now() - 300000 + 250).toISOString();
      const pending = f.inboxStore.register({ protocolVersion: 2, serviceId: 'shop', origin, scopedUserId,
        mailboxAddress: 'mbx_' + randomBytes(32).toString('base64url'), recipientEncryptionPublicKey: 'A'.repeat(43),
        sendCapability: 'send_' + 's'.repeat(43), recipientReference: 'd'.repeat(64), signedAtIso, signature: 'already_verified' });
      const rejected = expect(pending).rejects.toThrow();
      await blocker.query('SELECT pg_sleep(0.4)');
      await blocker.query('COMMIT');
      await rejected;
      expect(await f.inboxStore.resolve(scopedUserId)).toBeUndefined();
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
  });

  it('does not insert or acknowledge if retirement wins after signature verification', async () => {
    const f = fixture();
    const { keys, scopedUserId } = await f.approve((await f.challenge()).challenge);
    const signedAtIso = new Date().toISOString();
    const registration = { protocolVersion: 2, serviceId: 'shop', origin, scopedUserId,
      mailboxAddress: 'mbx_' + randomBytes(32).toString('base64url'), recipientEncryptionPublicKey: 'A'.repeat(43),
      sendCapability: 'send_' + 's'.repeat(43), recipientReference: 'e'.repeat(64), signedAtIso };
    const message = ['unet-official-inbox-registration-v2', 'shop', origin, scopedUserId, registration.mailboxAddress,
      registration.recipientEncryptionPublicKey, registration.sendCapability, registration.recipientReference, signedAtIso].join('\n');
    const insert = f.inboxStore.register.bind(f.inboxStore);
    f.inboxStore.register = async r => {
      await f.accountStore.retire(scopedUserId);
      return insert(r);
    };
    const response = await f.handlers.officialInbox(new Request(origin + '/api/unet/official-inbox', {
      method: 'POST', headers: { 'x-unet-inbox-binding': '1' },
      body: JSON.stringify({ ...registration, signature: sign(null, Buffer.from(message), keys.privateKey).toString('base64url') }),
    }));
    expect(response.ok).toBe(false);
    expect(await f.accountStore.getPublicKey(scopedUserId)).toBeUndefined();
    expect((await db.query('SELECT 1 FROM unet_official_inboxes_v2 WHERE scoped_user_id=$1', [scopedUserId])).rows).toHaveLength(0);
  });

  it('pins exactly one recipient under contention and rejects retired inboxes', async () => {
    const f = fixture();
    const { keys, scopedUserId } = await f.approve((await f.challenge()).challenge);
    const token = () => randomBytes(32).toString('base64url');
    const fields = { mailboxAddress: 'mbx_' + token(), recipientEncryptionPublicKey: token(),
      sendCapability: 'send_' + token(), recipientReference: randomBytes(32).toString('hex') };
    const send = async (recipient: typeof fields) => {
      const signedAtIso = new Date().toISOString();
      const message = ['unet-official-inbox-registration-v2', 'shop', origin, scopedUserId, recipient.mailboxAddress,
        recipient.recipientEncryptionPublicKey, recipient.sendCapability, recipient.recipientReference, signedAtIso].join('\n');
      const response = await f.handlers.officialInbox(new Request(origin + '/api/unet/official-inbox', {
        method: 'POST', headers: { 'x-unet-inbox-binding': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ protocolVersion: 2, serviceId: 'shop', origin, scopedUserId, ...recipient, signedAtIso,
          signature: sign(null, Buffer.from(message), keys.privateKey).toString('base64url') }),
      }));
      if (response.ok) {
        expect(await response.json()).toEqual({ success: true, recipientBinding: {
          version: 1, requestDigest: createHash('sha256').update(message).digest('hex'),
        } });
      } else {
        expect(await response.json()).toEqual({ success: false, error: 'unet_provider_request_failed' });
      }
      return response.ok;
    };
    const other = { ...fields, recipientEncryptionPublicKey: token() };
    const results = await Promise.all([send(fields), send(other)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results[0] ? fields : other;
    expect(await Promise.all([send(winner), send(winner)])).toEqual([true, true]);
    expect(await send({ ...winner, sendCapability: 'send_' + token() })).toBe(false);
    expect(await send({ ...winner, recipientReference: randomBytes(32).toString('hex') })).toBe(false);
    expect(await send({ ...winner, mailboxAddress: 'mbx_' + token() })).toBe(false);
    expect(await f.inboxStore.resolve(scopedUserId)).toEqual(winner);
    await f.inboxStore.retire(scopedUserId);
    expect(await send(winner)).toBe(false);
    expect(await f.inboxStore.resolve(scopedUserId)).toBeUndefined();
  });

  it('isolates browser cookies and permits simultaneous tabs without exposing approval results', async () => {
    const f = fixture();
    const a = await f.challenge();
    const b = await f.challenge();
    await f.approve(a.challenge);
    await f.approve(b.challenge);
    const status = (requestRef: string, cookie?: string) => f.handlers.challengeStatus(new Request(`${origin}/api/unet/login/status?requestRef=${requestRef}`, { headers: cookie ? { cookie } : {} }));
    expect((await status(a.challenge.requestRef)).status).toBe(403);
    expect((await status(a.challenge.requestRef, b.cookie)).status).toBe(403);
    expect((await f.handlers.exchange(f.post('exchange', { requestRef: a.challenge.requestRef }, b.cookie))).status).toBe(403);
    expect((await f.handlers.exchange(f.post('exchange', { requestRef: a.challenge.requestRef }, a.cookie, 'https://observer.test'))).status).toBe(403);
    const sharedBrowserCookies = `${a.cookie}; ${b.cookie}`;
    expect(await (await status(a.challenge.requestRef, sharedBrowserCookies)).json()).toEqual({ success: true, state: 'approved' });
    expect(await (await status(b.challenge.requestRef, sharedBrowserCookies)).json()).toEqual({ success: true, state: 'approved' });
    const results = await Promise.all(Array.from({ length: 8 }, () => f.handlers.exchange(f.post('exchange', { requestRef: a.challenge.requestRef }, sharedBrowserCookies))));
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
    expect((await f.handlers.exchange(f.post('exchange', { requestRef: b.challenge.requestRef }, sharedBrowserCookies))).status).toBe(200);
    expect(f.exchanges()).toBe(2);
  });

  it.each([6 * 60_000, 3 * 24 * 60 * 60_000])('accepts signed retirement delayed %i ms and durably queues cleanup once', async (delay) => {
    const f = fixture();
    const browser = await f.challenge();
    const account = await f.approve(browser.challenge);
    const operationId = `retirement_${randomBytes(12).toString('hex')}`;
    const signedAtIso = new Date(Date.now() - delay).toISOString();
    const message = ['unet-service-account-retirement-v2', 'shop', origin, account.scopedUserId, operationId, signedAtIso].join('\n');
    const retirement = { protocolVersion: 2 as const, serviceId: 'shop', origin, scopedUserId: account.scopedUserId,
      operationId, signedAtIso, signature: sign(null, Buffer.from(message), account.keys.privateKey).toString('base64url') };
    await Promise.all(Array.from({ length: 8 }, () => f.service.retire(retirement)));
    expect(await f.accountStore.getPublicKey(account.scopedUserId)).toBeUndefined();
    expect((await f.handlers.exchange(f.post('exchange', { requestRef: browser.challenge.requestRef }, browser.cookie))).status).not.toBe(200);
    const jobs = await db.query('SELECT count(*)::int AS count FROM unet_account_retirement_jobs_v2 WHERE operation_id=$1', [operationId]);
    expect(jobs.rows[0]?.count).toBe(1);
    const job = (await f.accountStore.claimRetirements(100)).find(j => j.operationId === operationId)!;
    expect(job).toBeDefined();
    await f.accountStore.completeRetirementCleanup(job.operationId, job.leaseToken);
    await f.service.retire(retirement);
    const recorded = await db.query('SELECT status FROM unet_account_retirement_jobs_v2 WHERE operation_id=$1', [operationId]);
    expect(recorded.rows[0]?.status).toBe('complete');
    await expect(f.service.retire({ ...retirement, operationId: `${operationId}_tampered` })).rejects.toThrow('bad_signature');
  });
});
