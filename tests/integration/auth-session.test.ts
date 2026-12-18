import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, registerUser, truncateAll, type TestContext } from '../helpers/test-app.js';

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

async function me(token: string) {
  return ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: auth(token) });
}

describe('access-token invalidation through sessions', () => {
  it('invalidates the current access token and refresh token on logout', async () => {
    const user = await registerUser(ctx);
    expect((await me(user.accessToken)).statusCode).toBe(200);

    const out = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      payload: { refreshToken: user.refreshToken },
    });
    expect(out.statusCode).toBe(200);

    const afterLogout = await me(user.accessToken);
    expect(afterLogout.statusCode).toBe(401);
    expect(afterLogout.json().error.code).toBe('invalid_token');

    const refresh = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
    expect(refresh.json().error.code).toBe('invalid_refresh_token');
  });

  it('invalidates every session on logout-all, including all access tokens', async () => {
    const user = await registerUser(ctx);
    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: user.password },
    });
    expect(login.statusCode).toBe(200);
    const second = login.json().data.tokens as { accessToken: string; refreshToken: string };
    expect((await me(second.accessToken)).statusCode).toBe(200);

    const all = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout-all',
      headers: auth(user.accessToken),
    });
    expect(all.statusCode).toBe(200);

    expect((await me(user.accessToken)).statusCode).toBe(401);
    expect((await me(second.accessToken)).statusCode).toBe(401);

    for (const refreshToken of [user.refreshToken, second.refreshToken]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken },
      });
      expect(res.statusCode).toBe(401);
    }

    // A fresh login still works after logout-all.
    const again = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: user.password },
    });
    expect(again.statusCode).toBe(200);
    expect((await me(again.json().data.tokens.accessToken)).statusCode).toBe(200);
  });

  it('invalidates access and refresh tokens after password reset', async () => {
    const user = await registerUser(ctx);
    expect((await me(user.accessToken)).statusCode).toBe(200);
    const forgot = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: user.email },
    });
    const resetToken = forgot.json().data.devResetToken as string;
    const reset = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { token: resetToken, newPassword: 'NewPassword456' },
    });
    expect(reset.statusCode).toBe(200);

    expect((await me(user.accessToken)).statusCode).toBe(401);
    const refresh = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(refresh.statusCode).toBe(401);

    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: user.email, password: 'NewPassword456' },
    });
    expect(login.statusCode).toBe(200);
    expect((await me(login.json().data.tokens.accessToken)).statusCode).toBe(200);
  });

  it('rotates access tokens with the same session and invalidates the old access token only on reuse detection', async () => {
    const user = await registerUser(ctx);
    const rotated = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(rotated.statusCode).toBe(200);
    const next = rotated.json().data as { accessToken: string; refreshToken: string };
    expect((await me(user.accessToken)).statusCode).toBe(200);
    expect((await me(next.accessToken)).statusCode).toBe(200);

    // Replaying the old refresh token revokes the whole session, including
    // both access tokens and the newly rotated refresh token.
    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe('invalid_refresh_token');
    expect((await me(next.accessToken)).statusCode).toBe(401);
    const afterReplay = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: next.refreshToken },
    });
    expect(afterReplay.statusCode).toBe(401);
  });

  it('allows only one winner for concurrent refresh requests and revokes the family on reuse', async () => {
    const user = await registerUser(ctx);
    const [a, b] = await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: user.refreshToken },
      }),
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: user.refreshToken },
      }),
    ]);
    const statuses = [a.statusCode, b.statusCode].sort();
    expect(statuses).toEqual([200, 401]);
    const winner = a.statusCode === 200 ? a.json().data : b.json().data;
    const loser = a.statusCode === 200 ? b : a;
    expect(loser.json().error.code).toBe('invalid_refresh_token');

    // Because reuse was detected, the session family is revoked: neither the
    // winner's new refresh token nor the access token can be used.
    const reuse = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: winner.refreshToken },
    });
    expect(reuse.statusCode).toBe(401);
    expect((await me(winner.accessToken)).statusCode).toBe(401);
  });

  it('rejects access tokens that have no active session or were tampered with', async () => {
    const user = await registerUser(ctx);
    const bad = await me(`${user.accessToken.slice(0, -2)}xx`);
    expect(bad.statusCode).toBe(401);
    await ctx.prisma.session.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } });
    const revoked = await me(user.accessToken);
    expect(revoked.statusCode).toBe(401);
  });
});
