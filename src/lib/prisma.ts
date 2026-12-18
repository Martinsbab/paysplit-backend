import { PrismaClient, type Prisma } from '@prisma/client';

export type PrismaTx = Prisma.TransactionClient;

let client: PrismaClient | undefined;

export function createPrismaClient(databaseUrl?: string): PrismaClient {
  return new PrismaClient({
    ...(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : {}),
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export function getPrisma(databaseUrl?: string): PrismaClient {
  if (!client) {
    client = createPrismaClient(databaseUrl);
  }
  return client;
}

export async function disconnectPrisma(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = undefined;
  }
}
