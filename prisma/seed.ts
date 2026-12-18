/**
 * Optional seed: creates an ADMIN account from environment variables.
 * Usage: SEED_ADMIN_EMAIL=admin@example.com SEED_ADMIN_PASSWORD=Password123 npm run prisma:seed
 */
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

async function main() {
  const email = process.env.SEED_ADMIN_EMAIL;
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (!email || !password) {
    console.log('SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set; nothing to seed.');
    return;
  }
  const prisma = new PrismaClient();
  try {
    const existing = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (existing) {
      await prisma.user.update({ where: { id: existing.id }, data: { role: 'ADMIN' } });
      console.log(`Promoted existing user ${email} to ADMIN.`);
      return;
    }
    const passwordHash = await bcrypt.hash(password, 10);
    await prisma.user.create({
      data: {
        email: email.toLowerCase(),
        passwordHash,
        firstName: 'PaySplit',
        lastName: 'Admin',
        role: 'ADMIN',
        emailVerifiedAt: new Date(),
      },
    });
    console.log(`Created ADMIN user ${email}.`);
  } finally {
    await prisma.$disconnect();
  }
}

void main();
