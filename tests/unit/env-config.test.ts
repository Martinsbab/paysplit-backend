import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';

const validProduction = {
  nodeEnv: 'production' as const,
  jwtSecret: 'J8f2kQ9zLm4Xp7Rv1Ty6Wn3Bc5Dg0Hs8Ua2Ee4Kj6Mo9Pa1Q',
  hashPepper: 'P7v3Nz9Kd2Lf8Qx4Wm6Rt1Yb5Hc0Sj3Ga',
  corsOrigins: ['https://app.example.com'],
  trustProxy: 1 as const,
  publicApiUrl: 'https://api.example.com',
};

describe('production environment validation', () => {
  it('accepts strong explicit production configuration', () => {
    const config = loadConfig(validProduction);
    expect(config.jwtSecret).toBe(validProduction.jwtSecret);
    expect(config.corsOrigins).toEqual(['https://app.example.com']);
    expect(config.trustProxy).toBe(1);
  });

  it('fails fast when production secrets are missing or use development defaults', () => {
    expect(() => loadConfig({ nodeEnv: 'production' })).toThrow(/JWT_SECRET|HASH_PEPPER/);
    expect(() =>
      loadConfig({ ...validProduction, jwtSecret: 'dev-only-jwt-secret-change-me-please' }),
    ).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...validProduction, jwtSecret: 'short' })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...validProduction, hashPepper: 'dev-only-hash-pepper-change-me' })).toThrow(
      /HASH_PEPPER/,
    );
    expect(() => loadConfig({ ...validProduction, hashPepper: 'short' })).toThrow(/HASH_PEPPER/);
    expect(() =>
      loadConfig({ ...validProduction, jwtSecret: 'change-me-change-me-change-me-change-me' }),
    ).toThrow(/JWT_SECRET/);
  });

  it('rejects wildcard, empty or invalid CORS origins in production', () => {
    expect(() => loadConfig({ ...validProduction, corsOrigins: ['*'] })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ ...validProduction, corsOrigins: [] })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ ...validProduction, corsOrigins: ['not a url'] })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ ...validProduction, corsOrigins: ['https://app.example.com/path'] })).toThrow(
      /CORS_ORIGINS/,
    );
  });

  it('rejects wildcard trustProxy in production but allows explicit proxies and hops', () => {
    expect(() => loadConfig({ ...validProduction, trustProxy: true })).toThrow(/TRUST_PROXY/);
    expect(loadConfig({ ...validProduction, trustProxy: 1 }).trustProxy).toBe(1);
    expect(loadConfig({ ...validProduction, trustProxy: ['10.0.0.0/8'] }).trustProxy).toEqual(['10.0.0.0/8']);
  });

  it('keeps convenient local development defaults', () => {
    const config = loadConfig({ nodeEnv: 'development' });
    expect(config.jwtSecret.length).toBeGreaterThan(16);
    expect(config.corsOrigins.length).toBeGreaterThan(0);
    expect(config.trustProxy).toBe(false);
  });

  it('parses TRUST_PROXY from the environment and refuses wildcard in production env', () => {
    const previous = { ...process.env };
    try {
      process.env.NODE_ENV = 'development';
      process.env.TRUST_PROXY = '1';
      expect(loadConfig({ nodeEnv: 'development' }).trustProxy).toBe(1);
      process.env.TRUST_PROXY = '10.0.0.1, 10.0.0.0/8';
      expect(loadConfig({ nodeEnv: 'development' }).trustProxy).toEqual(['10.0.0.1', '10.0.0.0/8']);
      process.env.TRUST_PROXY = 'true';
      process.env.NODE_ENV = 'production';
      expect(() => loadConfig(validProduction)).toThrow(/TRUST_PROXY/);
      process.env.TRUST_PROXY = 'not-an-ip';
      expect(() => loadConfig(validProduction)).toThrow(/TRUST_PROXY/);
    } finally {
      process.env = previous;
    }
  });
});
