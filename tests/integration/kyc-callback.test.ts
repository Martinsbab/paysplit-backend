import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestApp,
  registerUser,
  truncateAll,
  TEST_DOJAH_SECRET,
  type TestContext,
} from '../helpers/test-app.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await truncateAll(ctx.prisma);
});

function dojahSignature(raw: string, secret = TEST_DOJAH_SECRET): string {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

function postCallback(body: unknown, signature?: string) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/dojah',
    headers: {
      'content-type': 'application/json',
      ...(signature !== undefined ? { 'x-dojah-signature': signature } : {}),
    },
    payload: raw,
  });
}

async function createPendingVerification(userId: string, providerReference: string) {
  return ctx.prisma.kycVerification.create({
    data: {
      userId,
      type: 'NIN',
      status: 'PENDING',
      provider: 'dojah',
      providerReference,
    },
  });
}

describe('Dojah callback authentication and safety', () => {
  it('authenticates the documented HMAC signature and never promotes VERIFIED from the payload alone', async () => {
    const user = await registerUser(ctx);
    const verification = await createPendingVerification(user.id, 'dojah_ref_ok');
    const body = { providerReference: 'dojah_ref_ok', status: 'VERIFIED', verified: true };
    const raw = JSON.stringify(body);
    const res = await postCallback(raw, dojahSignature(raw));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.processed).toBe(true);

    const updated = await ctx.prisma.kycVerification.findUniqueOrThrow({ where: { id: verification.id } });
    expect(updated.status).toBe('REQUIRES_REVIEW');
    const dbUser = await ctx.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(dbUser.kycStatus).not.toBe('VERIFIED');
    expect(dbUser.kycStatus).toBe('REQUIRES_REVIEW');
  });

  it('preserves pending state and accepts documented rejection callbacks', async () => {
    const user = await registerUser(ctx);
    const pending = await createPendingVerification(user.id, 'dojah_ref_pending');
    const pendingRaw = JSON.stringify({ providerReference: 'dojah_ref_pending', status: 'PENDING' });
    const pendingRes = await postCallback(pendingRaw, dojahSignature(pendingRaw));
    expect(pendingRes.statusCode).toBe(200);
    expect((await ctx.prisma.kycVerification.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe(
      'PENDING',
    );

    const rejected = await createPendingVerification(user.id, 'dojah_ref_rejected');
    const rejectedRaw = JSON.stringify({ providerReference: 'dojah_ref_rejected', status: 'FAILED' });
    const rejectedRes = await postCallback(rejectedRaw, dojahSignature(rejectedRaw));
    expect(rejectedRes.statusCode).toBe(200);
    expect(
      (await ctx.prisma.kycVerification.findUniqueOrThrow({ where: { id: rejected.id } })).status,
    ).toBe('REJECTED');
    const dbUser = await ctx.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(dbUser.kycStatus).not.toBe('VERIFIED');
  });

  it('rejects missing, invalid and tampered signatures without changing KYC status', async () => {
    const user = await registerUser(ctx);
    const verification = await createPendingVerification(user.id, 'dojah_ref_bad');
    const body = { providerReference: 'dojah_ref_bad', status: 'VERIFIED' };
    const raw = JSON.stringify(body);

    const missing = await postCallback(raw);
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe('invalid_signature');

    const wrongSecret = await postCallback(raw, dojahSignature(raw, 'wrong-secret'));
    expect(wrongSecret.statusCode).toBe(401);

    const wrongFormat = await postCallback(raw, 'not-a-hex-signature');
    expect(wrongFormat.statusCode).toBe(401);

    // Signature for a different payload cannot authenticate this body.
    const tampered = await postCallback(
      raw.replace('VERIFIED', 'FAILED'),
      dojahSignature(raw),
    );
    expect(tampered.statusCode).toBe(401);

    const unchanged = await ctx.prisma.kycVerification.findUniqueOrThrow({ where: { id: verification.id } });
    expect(unchanged.status).toBe('PENDING');
    expect(await ctx.prisma.webhookEvent.count({ where: { provider: 'dojah' } })).toBe(0);
  });

  it('validates callback payloads and prevents duplicate replay processing', async () => {
    const user = await registerUser(ctx);
    const verification = await createPendingVerification(user.id, 'dojah_ref_replay');
    const body = { providerReference: 'dojah_ref_replay', status: 'REJECTED' };
    const raw = JSON.stringify(body);
    const sig = dojahSignature(raw);

    const first = await postCallback(raw, sig);
    expect(first.statusCode).toBe(200);
    expect(first.json().data.processed).toBe(true);
    const auditsAfterFirst = await ctx.prisma.auditLog.count({ where: { action: 'kyc.callback' } });

    const replay = await postCallback(raw, sig);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.processed).toBe(false);
    expect(replay.json().data.duplicate).toBe(true);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'kyc.callback' } })).toBe(auditsAfterFirst);
    expect((await ctx.prisma.kycVerification.findUniqueOrThrow({ where: { id: verification.id } })).status).toBe(
      'REJECTED',
    );

    const invalidRaw = JSON.stringify({ status: 'VERIFIED' });
    const invalid = await postCallback(invalidRaw, dojahSignature(invalidRaw));
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('invalid_payload');

    const badStatusRaw = JSON.stringify({ providerReference: 'dojah_ref_replay', status: 'MAYBE' });
    const badStatus = await postCallback(badStatusRaw, dojahSignature(badStatusRaw));
    expect(badStatus.statusCode).toBe(400);

    const notJson = 'not-json';
    const malformed = await postCallback(notJson, dojahSignature(notJson));
    expect(malformed.statusCode).toBe(400);

    const unknownRefRaw = JSON.stringify({ providerReference: 'missing_ref', status: 'REJECTED' });
    const unknownRef = await postCallback(unknownRefRaw, dojahSignature(unknownRefRaw));
    expect(unknownRef.statusCode).toBe(404);
  });

  it('never logs or stores raw NIN/BVN values from callbacks', async () => {
    const user = await registerUser(ctx);
    await createPendingVerification(user.id, 'dojah_ref_pii');
    const body = {
      providerReference: 'dojah_ref_pii',
      status: 'REJECTED',
      nin: '12345678901',
      bvn: '10987654321',
    };
    const raw = JSON.stringify(body);
    const res = await postCallback(raw, dojahSignature(raw));
    expect(res.statusCode).toBe(200);
    const events = await ctx.prisma.webhookEvent.findMany({ where: { provider: 'dojah' } });
    const audits = await ctx.prisma.auditLog.findMany({ where: { action: { startsWith: 'kyc.' } } });
    const serialized = JSON.stringify({ events, audits });
    expect(serialized).not.toContain('12345678901');
    expect(serialized).not.toContain('10987654321');
  });
});
