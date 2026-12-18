import type { PrismaClient, SalarySchedule } from '@prisma/client';
import { badRequest, notFound } from '../../lib/errors.js';

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function expectedDateFor(year: number, monthIndex: number, dayOfMonth: number): Date {
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, monthIndex, Math.min(dayOfMonth, lastDay)));
}

export class SchedulingService {
  constructor(private readonly prisma: PrismaClient) {}

  async upsertSchedule(
    userId: string,
    input: { dayOfMonth: number; expectedAmountKobo?: number; active?: boolean },
  ) {
    if (!Number.isInteger(input.dayOfMonth) || input.dayOfMonth < 1 || input.dayOfMonth > 31) {
      throw badRequest('invalid_day', 'dayOfMonth must be an integer between 1 and 31.');
    }
    return this.prisma.salarySchedule.upsert({
      where: { userId },
      create: {
        userId,
        dayOfMonth: input.dayOfMonth,
        expectedAmountKobo:
          input.expectedAmountKobo !== undefined ? BigInt(input.expectedAmountKobo) : null,
        active: input.active ?? true,
      },
      update: {
        dayOfMonth: input.dayOfMonth,
        ...(input.expectedAmountKobo !== undefined
          ? { expectedAmountKobo: BigInt(input.expectedAmountKobo) }
          : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
      },
    });
  }

  async getSchedule(userId: string) {
    const schedule = await this.prisma.salarySchedule.findUnique({ where: { userId } });
    const cycles = await this.prisma.salaryCycle.findMany({
      where: { userId },
      orderBy: { expectedDate: 'desc' },
      take: 24,
    });
    return { schedule, cycles };
  }

  async listCycles(userId: string) {
    return this.prisma.salaryCycle.findMany({
      where: { userId },
      orderBy: { expectedDate: 'desc' },
      take: 36,
    });
  }

  /**
   * Check schedules and create/update salary-cycle records.
   * A scheduled date is NEVER proof that salary funds arrived: cycles are only
   * marked COMPLETED when a verified incoming payment already exists.
   */
  async checkDueCycles(now: Date = new Date(), userId?: string) {
    const schedules = await this.prisma.salarySchedule.findMany({
      where: { active: true, ...(userId ? { userId } : {}) },
    });
    const results: {
      scheduleId: string;
      userId: string;
      cycleMonth: string;
      expectedDate: Date;
      status: string;
      salaryEventId: string | null;
      note: string;
    }[] = [];

    const year = now.getUTCFullYear();
    const monthIndex = now.getUTCMonth();
    const monthStart = new Date(Date.UTC(year, monthIndex, 1));
    const monthEnd = new Date(Date.UTC(year, monthIndex + 1, 1));

    for (const schedule of schedules) {
      const cycleMonth = monthKey(now);
      const expectedDate = expectedDateFor(year, monthIndex, schedule.dayOfMonth);
      let cycle = await this.prisma.salaryCycle.findUnique({
        where: { scheduleId_cycleMonth: { scheduleId: schedule.id, cycleMonth } },
      });

      // Only verified incoming payments count as funding.
      const salaryEvent = await this.prisma.salaryEvent.findFirst({
        where: {
          userId: schedule.userId,
          status: { not: 'FAILED' },
          verifiedAt: { not: null },
          receivedAt: { gte: monthStart, lt: monthEnd },
        },
        orderBy: { receivedAt: 'desc' },
      });

      if (cycle?.status === 'COMPLETED' && cycle.salaryEventId) {
        results.push({
          scheduleId: schedule.id,
          userId: schedule.userId,
          cycleMonth,
          expectedDate: cycle.expectedDate,
          status: cycle.status,
          salaryEventId: cycle.salaryEventId,
          note: 'Already completed.',
        });
        continue;
      }

      if (expectedDate > now && !salaryEvent) {
        const status = 'SCHEDULED';
        const note = 'Expected salary date has not been reached yet.';
        cycle = cycle
          ? await this.prisma.salaryCycle.update({ where: { id: cycle.id }, data: { status, note, checkedAt: now } })
          : await this.prisma.salaryCycle.create({
              data: { scheduleId: schedule.id, userId: schedule.userId, cycleMonth, expectedDate, status, note, checkedAt: now },
            });
        results.push({ scheduleId: schedule.id, userId: schedule.userId, cycleMonth, expectedDate, status, salaryEventId: null, note });
        continue;
      }

      if (salaryEvent) {
        // Avoid stealing an event already linked to another cycle.
        const linked = await this.prisma.salaryCycle.findUnique({ where: { salaryEventId: salaryEvent.id } });
        const linkable = !linked || linked.id === cycle?.id;
        const data = {
          status: 'COMPLETED' as const,
          checkedAt: now,
          note: linkable ? 'Verified incoming salary received.' : 'Verified salary exists for this month.',
          ...(linkable ? { salaryEventId: salaryEvent.id } : {}),
        };
        cycle = cycle
          ? await this.prisma.salaryCycle.update({ where: { id: cycle.id }, data })
          : await this.prisma.salaryCycle.create({
              data: { scheduleId: schedule.id, userId: schedule.userId, cycleMonth, expectedDate, ...data },
            });
        results.push({ scheduleId: schedule.id, userId: schedule.userId, cycleMonth, expectedDate, status: cycle.status, salaryEventId: cycle.salaryEventId, note: data.note });
      } else {
        const status = 'DUE';
        const note = 'Expected salary date has passed but no verified incoming payment was found. Scheduled dates are not proof of funds; no distribution is made.';
        cycle = cycle
          ? await this.prisma.salaryCycle.update({ where: { id: cycle.id }, data: { status, note, checkedAt: now } })
          : await this.prisma.salaryCycle.create({
              data: { scheduleId: schedule.id, userId: schedule.userId, cycleMonth, expectedDate, status, note, checkedAt: now },
            });
        results.push({ scheduleId: schedule.id, userId: schedule.userId, cycleMonth, expectedDate, status, salaryEventId: null, note });
      }
      await this.prisma.salarySchedule.update({
        where: { id: schedule.id },
        data: { lastCheckedAt: now },
      });
    }
    return { checked: results.length, checkedAt: now, cycles: results };
  }

  async getCycle(userId: string, id: string) {
    const cycle = await this.prisma.salaryCycle.findFirst({ where: { id, userId } });
    if (!cycle) throw notFound('Salary cycle not found.');
    return cycle;
  }
}

export function scheduleSummary(s: SalarySchedule) {
  return {
    id: s.id,
    userId: s.userId,
    dayOfMonth: s.dayOfMonth,
    expectedAmountKobo: s.expectedAmountKobo,
    active: s.active,
    lastCheckedAt: s.lastCheckedAt,
  };
}
