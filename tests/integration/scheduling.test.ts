import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  auth,
  createCollectionAccount,
  createTestApp,
  registerUser,
  truncateAll,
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
  ctx.pay.incoming.clear();
});

describe('salary schedules and cycles', () => {
  it('marks a due cycle DUE without inventing salary funds, then completes it when a verified payment arrives', async () => {
    const user = await registerUser(ctx);
    const account = await createCollectionAccount(ctx, user);

    const put = await ctx.app.inject({
      method: 'PUT',
      url: '/api/v1/salary-schedules',
      headers: auth(user.accessToken),
      payload: { dayOfMonth: 1, expectedAmountKobo: 60_000_000 },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().data.dayOfMonth).toBe(1);

    const run1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-schedules/run-check',
      headers: auth(user.accessToken),
    });
    expect(run1.statusCode).toBe(200);
    expect(run1.json().data.checked).toBe(1);
    const cycle1 = run1.json().data.cycles[0];
    expect(cycle1.status).toBe('DUE');
    expect(cycle1.salaryEventId).toBeNull();
    expect(cycle1.note).toContain('not proof of funds');
    // Scheduled dates must never create salary events or move money.
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
    expect(await ctx.prisma.splitExecution.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);

    // Verified incoming payment arrives.
    ctx.pay.addIncomingPayment({ reference: 'sal_cycle_1', walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const verify = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(user.accessToken),
      payload: { providerReference: 'sal_cycle_1' },
    });
    expect(verify.statusCode).toBe(200);

    const run2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-schedules/run-check',
      headers: auth(user.accessToken),
    });
    expect(run2.statusCode).toBe(200);
    const cycle2 = run2.json().data.cycles[0];
    expect(cycle2.status).toBe('COMPLETED');
    expect(cycle2.salaryEventId).toBe(verify.json().data.salaryEvent.id);

    // Running again keeps the same cycle (no duplicates).
    const run3 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-schedules/run-check',
      headers: auth(user.accessToken),
    });
    expect(run3.json().data.cycles[0].note).toBe('Already completed.');
    expect(await ctx.prisma.salaryCycle.count()).toBe(1);

    const cycles = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/salary-schedules/cycles',
      headers: auth(user.accessToken),
    });
    expect(cycles.json().data).toHaveLength(1);
    expect(cycles.json().data[0].status).toBe('COMPLETED');

    const schedule = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/salary-schedules',
      headers: auth(user.accessToken),
    });
    expect(schedule.json().data.schedule.dayOfMonth).toBe(1);
    expect(schedule.json().data.cycles).toHaveLength(1);
  });

  it('keeps future expected dates SCHEDULED and validates input', async () => {
    const user = await registerUser(ctx);
    const today = new Date().getUTCDate();
    const invalid = await ctx.app.inject({
      method: 'PUT',
      url: '/api/v1/salary-schedules',
      headers: auth(user.accessToken),
      payload: { dayOfMonth: 32 },
    });
    expect(invalid.statusCode).toBe(400);

    if (today < 31) {
      await ctx.app.inject({
        method: 'PUT',
        url: '/api/v1/salary-schedules',
        headers: auth(user.accessToken),
        payload: { dayOfMonth: today + 1 },
      });
      const run = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/salary-schedules/run-check',
        headers: auth(user.accessToken),
      });
      expect(run.json().data.cycles[0].status).toBe('SCHEDULED');
      expect(run.json().data.cycles[0].salaryEventId).toBeNull();
    }
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
  });
});
