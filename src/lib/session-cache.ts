/**
 * Short-lived in-process cache for session validity.
 *
 * Access tokens carry a session id (`sid`). Every authenticated request needs
 * to know whether that session is still active. To avoid a database query on
 * every request, active results are cached for SESSION_CACHE_TTL_MS (default
 * 5 seconds). Revocations in this process clear the cache immediately; other
 * instances observe a revocation within the TTL. Revoked entries are also
 * cached so repeated use of a revoked token does not hit the database.
 */
export interface SessionLookup {
  id: string;
  userId: string;
  revokedAt: Date | null;
  expiresAt: Date;
}

interface CacheEntry {
  active: boolean;
  userId: string;
  checkedAt: number;
  expiresAt: number;
}

export class SessionCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly ttlMs: number) {}

  async isActive(
    sid: string,
    userId: string,
    loader: (sid: string) => Promise<SessionLookup | null>,
    now = Date.now(),
  ): Promise<boolean> {
    const cached = this.entries.get(sid);
    if (cached && now - cached.checkedAt < this.ttlMs) {
      return cached.active && cached.userId === userId && cached.expiresAt > now;
    }
    const session = await loader(sid);
    const active =
      !!session &&
      session.userId === userId &&
      session.revokedAt === null &&
      session.expiresAt.getTime() > now;
    const expiresAt = session ? session.expiresAt.getTime() : 0;
    this.entries.set(sid, { active, userId, checkedAt: now, expiresAt });
    return active;
  }

  invalidateSession(sid: string): void {
    this.entries.delete(sid);
  }

  invalidateUser(userId: string): void {
    for (const [sid, entry] of this.entries) {
      if (entry.userId === userId) this.entries.delete(sid);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
