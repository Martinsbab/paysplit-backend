import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, registerUser, truncateAll, auth, type TestContext } from '../helpers/test-app.js';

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

describe('authentication', () => {
  it('registers a user, hashes the password and logs a verification email', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'Ada@Example.com',
        password: 'Password123',
        firstName: 'Ada',
        lastName: 'Obi',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.user.email).toBe('ada@example.com');
    expect(body.data.user.kycStatus).toBe('UNVERIFIED');
    expect(body.data.user.emailVerified).toBe(false);
    expect(body.data.tokens.accessToken).toBeTruthy();
    expect(body.data.tokens.refreshToken).toBeTruthy();
    expect(body.data.devVerificationToken).toBeTruthy();
    expect(JSON.stringify(body)).not.toContain('Password123');

    const dbUser = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'ada@example.com' } });
    expect(dbUser.passwordHash).not.toBe('Password123');
    expect(dbUser.passwordHash.startsWith('$2')).toBe(true);

    const email = await ctx.prisma.emailLog.findFirst({ where: { userId: dbUser.id, template: 'welcome_verify_email' } });
    expect(email).not.toBeNull();
    expect(email?.status).toBe('SKIPPED'); // email driver = none in tests
    expect(email?.to).toBe('ada@example.com');
  });

  it('rejects duplicate email and invalid input', async () => {
    const user = await registerUser(ctx);
    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: user.email, password: 'Password123', firstName: 'A', lastName: 'B' },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('email_taken');

    const weak = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'weak@example.com', password: 'short', firstName: 'A', lastName: 'B' },
    });
    expect(weak.statusCode).toBe(400);
    expect(weak.json().error.code).toBe('validation_failed');
  });

  it('logs in with correct credentials and rejects wrong ones', async () => {
    const user = await registerUser(ctx, { password: 'Password123' });
    const wrong = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: 'WrongPassword1' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('invalid_credentials');

    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: 'Password123' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.tokens.accessToken).toBeTruthy();

    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'nobody@example.com', password: 'Password123' },
    });
    expect(unknown.statusCode).toBe(401);
  });

  it('protects endpoints and verifies bearer tokens', async () => {
    const user = await registerUser(ctx);
    const none = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(none.statusCode).toBe(401);
    expect(none.json().error.code).toBe('unauthorized');

    const bad = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: auth('not-a-token') });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('invalid_token');

    const ok = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: auth(user.accessToken) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.email).toBe(user.email);
  });

  it('verifies email with the emailed token', async () => {
    const reg = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'verify@example.com', password: 'Password123', firstName: 'Ada', lastName: 'Obi' },
    });
    const token = reg.json().data.devVerificationToken as string;
    const access = reg.json().data.tokens.accessToken as string;
    const verify = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token },
    });
    expect(verify.statusCode).toBe(200);
    const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: auth(access) });
    expect(me.json().data.emailVerified).toBe(true);
    const again = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/verify-email', payload: { token } });
    expect(again.statusCode).toBe(400);
    const resend = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/resend-verification', headers: auth(access) });
    expect(resend.statusCode).toBe(400);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const user = await registerUser(ctx);
    const first = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(first.statusCode).toBe(200);
    const rotated = first.json().data;
    expect(rotated.refreshToken).not.toBe(user.refreshToken);

    // Reuse of the old token must fail and revoke the whole family.
    const reuse = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json().error.code).toBe('invalid_refresh_token');

    const afterReuse = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: rotated.refreshToken },
    });
    expect(afterReuse.statusCode).toBe(401);
  });

  it('logs out by revoking the refresh token', async () => {
    const user = await registerUser(ctx);
    const out = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      payload: { refreshToken: user.refreshToken },
    });
    expect(out.statusCode).toBe(200);
    const refresh = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
  });

  it('resets a password and revokes existing sessions', async () => {
    const user = await registerUser(ctx, { password: 'Password123' });
    const forgot = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: user.email },
    });
    expect(forgot.statusCode).toBe(200);
    const resetToken = forgot.json().data.devResetToken as string;
    expect(resetToken).toBeTruthy();

    // Unknown email returns the same generic shape without a token.
    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: 'unknown@example.com' },
    });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json().data.devResetToken).toBeUndefined();

    const reset = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { token: resetToken, newPassword: 'NewPassword456' },
    });
    expect(reset.statusCode).toBe(200);

    const oldLogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: 'Password123' },
    });
    expect(oldLogin.statusCode).toBe(401);

    const newLogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: 'NewPassword456' },
    });
    expect(newLogin.statusCode).toBe(200);

    const staleRefresh = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(staleRefresh.statusCode).toBe(401);

    const reuseReset = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { token: resetToken, newPassword: 'AnotherPass789' },
    });
    expect(reuseReset.statusCode).toBe(400);
  });

  it('requires ADMIN role for admin endpoints', async () => {
    const user = await registerUser(ctx);
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/ledger/reconcile',
      headers: auth(user.accessToken),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('admin_required');
  });
});
