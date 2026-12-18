import type { PrismaClient, User } from '@prisma/client';
import type { AppConfig } from '../../config/env.js';
import { EmailService } from '../../services/email.service.js';
import {
  hashPassword,
  randomToken,
  sha256,
  signAccessToken,
  verifyPassword,
} from '../../lib/crypto.js';
import { conflict, unauthorized, badRequest, notFound } from '../../lib/errors.js';
import { SessionCache } from '../../lib/session-cache.js';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshExpiresAt: string;
}

export interface PublicUser {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  role: string;
  kycStatus: string;
  emailVerified: boolean;
  createdAt: Date;
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    phone: user.phone,
    role: user.role,
    kycStatus: user.kycStatus,
    emailVerified: Boolean(user.emailVerifiedAt),
    createdAt: user.createdAt,
  };
}

export class AuthService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AppConfig,
    private readonly email: EmailService,
    private readonly sessionCache: SessionCache = new SessionCache(config.sessionCacheTtlMs),
  ) {}

  private async issueTokens(
    user: Pick<User, 'id' | 'role'>,
    meta: { userAgent?: string; ip?: string; sessionId?: string; expiresAt?: Date } = {},
  ): Promise<AuthTokens> {
    const expiresAt =
      meta.expiresAt ?? new Date(Date.now() + this.config.refreshTokenTtlDays * 24 * 60 * 60 * 1000);
    let sessionId = meta.sessionId;
    if (!sessionId) {
      const session = await this.prisma.session.create({
        data: { userId: user.id, expiresAt },
      });
      sessionId = session.id;
    }
    const accessToken = signAccessToken(
      { sub: user.id, role: user.role, sid: sessionId },
      this.config.jwtSecret,
      this.config.jwtAccessTtlSeconds,
    );
    const refreshToken = randomToken(48);
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256(refreshToken),
        familyId: sessionId,
        expiresAt,
        userAgent: meta.userAgent?.slice(0, 255) ?? null,
        ip: meta.ip ?? null,
      },
    });
    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.config.jwtAccessTtlSeconds,
      refreshExpiresAt: expiresAt.toISOString(),
    };
  }

  async register(input: {
    email: string;
    password: string;
    firstName: string;
    lastName: string;
    phone?: string;
  }): Promise<{ user: PublicUser; tokens: AuthTokens; devVerificationToken?: string }> {
    const email = input.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw conflict('email_taken', 'An account with this email already exists.');

    const passwordHash = await hashPassword(input.password);
    let user: User;
    try {
      user = await this.prisma.user.create({
        data: {
          email,
          passwordHash,
          firstName: input.firstName.trim(),
          lastName: input.lastName.trim(),
          phone: input.phone?.trim() || null,
        },
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        throw conflict('email_taken', 'An account with this email already exists.');
      }
      throw err;
    }

    const tokens = await this.issueTokens(user);
    const verification = await this.createEmailVerification(user.id);
    await this.email.send({
      to: user.email,
      userId: user.id,
      template: 'welcome_verify_email',
      subject: 'Verify your PaySplit email address',
      text: `Welcome to PaySplit, ${user.firstName}.\n\nVerify your email address with this token:\n${verification.token}\n\nOr open: ${this.config.publicApiUrl}/api/v1/auth/verify-email?token=${verification.token}\n\nThis token expires in 24 hours.`,
    });
    await this.prisma.auditLog.create({
      data: { userId: user.id, action: 'auth.register', resourceType: 'User', resourceId: user.id },
    });

    return {
      user: toPublicUser(user),
      tokens,
      ...(this.config.nodeEnv !== 'production' ? { devVerificationToken: verification.token } : {}),
    };
  }

  async login(
    emailRaw: string,
    password: string,
    meta: { userAgent?: string; ip?: string } = {},
  ): Promise<{ user: PublicUser; tokens: AuthTokens }> {
    const email = emailRaw.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      throw unauthorized('Invalid email or password.', 'invalid_credentials');
    }
    if (!user.isActive) throw unauthorized('This account is disabled.', 'account_disabled');
    const tokens = await this.issueTokens(user, meta);
    await this.prisma.auditLog.create({
      data: { userId: user.id, action: 'auth.login', ip: meta.ip ?? null },
    });
    return { user: toPublicUser(user), tokens };
  }

  private async revokeSession(sessionId: string): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.prisma.refreshToken.updateMany({
        where: { familyId: sessionId, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    this.sessionCache.invalidateSession(sessionId);
  }

  async refresh(refreshToken: string, meta: { userAgent?: string; ip?: string } = {}): Promise<AuthTokens> {
    const tokenHash = sha256(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash } });
    if (!stored) throw unauthorized('Invalid refresh token.', 'invalid_refresh_token');

    if (stored.revokedAt) {
      // Reuse of a rotated token: revoke the whole session (possible theft).
      await this.revokeSession(stored.familyId);
      throw unauthorized('Refresh token has been revoked.', 'invalid_refresh_token');
    }
    if (stored.expiresAt.getTime() <= Date.now()) {
      throw unauthorized('Refresh token has expired.', 'invalid_refresh_token');
    }
    const user = await this.prisma.user.findUnique({ where: { id: stored.userId } });
    if (!user || !user.isActive) throw unauthorized('Account is not active.', 'invalid_refresh_token');
    const session = await this.prisma.session.findUnique({ where: { id: stored.familyId } });
    if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
      throw unauthorized('Session has been revoked.', 'invalid_refresh_token');
    }

    const newRefresh = randomToken(48);
    const newExpiry = new Date(Date.now() + this.config.refreshTokenTtlDays * 24 * 60 * 60 * 1000);
    const newHash = sha256(newRefresh);

    // Atomic rotation: only one concurrent request can move this token from
    // active to revoked. The loser is treated as reuse and revokes the session.
    let won = false;
    try {
      won = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.refreshToken.updateMany({
          where: { id: stored.id, revokedAt: null, expiresAt: { gt: new Date() } },
          data: { revokedAt: new Date(), replacedByHash: newHash },
        });
        if (updated.count === 0) return false;
        await tx.refreshToken.create({
          data: {
            userId: user.id,
            tokenHash: newHash,
            familyId: stored.familyId,
            expiresAt: newExpiry,
            userAgent: meta.userAgent?.slice(0, 255) ?? null,
            ip: meta.ip ?? null,
          },
        });
        return true;
      });
    } catch {
      won = false;
    }
    if (!won) {
      await this.revokeSession(stored.familyId);
      throw unauthorized('Refresh token has been revoked.', 'invalid_refresh_token');
    }

    // Update the session expiry alongside the refresh token lifetime.
    await this.prisma.session.updateMany({
      where: { id: stored.familyId, revokedAt: null },
      data: { expiresAt: newExpiry },
    });
    const accessToken = signAccessToken(
      { sub: user.id, role: user.role, sid: stored.familyId },
      this.config.jwtSecret,
      this.config.jwtAccessTtlSeconds,
    );
    return {
      accessToken,
      refreshToken: newRefresh,
      tokenType: 'Bearer',
      expiresIn: this.config.jwtAccessTtlSeconds,
      refreshExpiresAt: newExpiry.toISOString(),
    };
  }

  async logout(refreshToken: string): Promise<void> {
    const tokenHash = sha256(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash } });
    if (stored) {
      // Logout ends the whole session (access token and all rotated refresh tokens).
      await this.revokeSession(stored.familyId);
    }
  }

  async logoutAll(userId: string): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    this.sessionCache.invalidateUser(userId);
  }

  private async createEmailVerification(userId: string): Promise<{ token: string }> {
    const token = randomToken(32);
    await this.prisma.emailVerificationToken.create({
      data: {
        userId,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    return { token };
  }

  async verifyEmail(token: string): Promise<void> {
    const tokenHash = sha256(token);
    const record = await this.prisma.emailVerificationToken.findUnique({ where: { tokenHash } });
    if (!record || record.usedAt || record.expiresAt.getTime() <= Date.now()) {
      throw badRequest('invalid_token', 'Email verification token is invalid or expired.');
    }
    await this.prisma.$transaction([
      this.prisma.emailVerificationToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      this.prisma.user.update({
        where: { id: record.userId },
        data: { emailVerifiedAt: new Date() },
      }),
    ]);
  }

  async resendVerification(userId: string): Promise<{ devVerificationToken?: string }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw notFound();
    if (user.emailVerifiedAt) throw badRequest('already_verified', 'Email is already verified.');
    const { token } = await this.createEmailVerification(user.id);
    await this.email.send({
      to: user.email,
      userId: user.id,
      template: 'welcome_verify_email',
      subject: 'Verify your PaySplit email address',
      text: `Verify your email address with this token:\n${token}\n\nOr open: ${this.config.publicApiUrl}/api/v1/auth/verify-email?token=${token}\n\nThis token expires in 24 hours.`,
    });
    return this.config.nodeEnv !== 'production' ? { devVerificationToken: token } : {};
  }

  async forgotPassword(emailRaw: string): Promise<{ devResetToken?: string }> {
    const email = emailRaw.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Always return the same shape to avoid account enumeration.
    if (!user) return {};
    const token = randomToken(32);
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    await this.email.send({
      to: user.email,
      userId: user.id,
      template: 'password_reset',
      subject: 'Reset your PaySplit password',
      text: `Use this token to reset your password:\n${token}\n\nThis token expires in 1 hour. If you did not request this, ignore this email.`,
    });
    return this.config.nodeEnv !== 'production' ? { devResetToken: token } : {};
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    const tokenHash = sha256(token);
    const record = await this.prisma.passwordResetToken.findUnique({ where: { tokenHash } });
    if (!record || record.usedAt || record.expiresAt.getTime() <= Date.now()) {
      throw badRequest('invalid_token', 'Password reset token is invalid or expired.');
    }
    const passwordHash = await hashPassword(newPassword);
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: now },
      }),
      this.prisma.user.update({
        where: { id: record.userId },
        data: { passwordHash },
      }),
      this.prisma.session.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    this.sessionCache.invalidateUser(record.userId);
    await this.email.send({
      to: (await this.prisma.user.findUniqueOrThrow({ where: { id: record.userId } })).email,
      userId: record.userId,
      template: 'password_reset',
      subject: 'Your PaySplit password was changed',
      text: 'Your PaySplit password was reset. All active sessions have been signed out.',
    });
  }
}
