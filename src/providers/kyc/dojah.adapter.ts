import type { AppConfig } from '../../config/env.js';
import {
  KycProviderError,
  type KycCheckResult,
  type KycProvider,
  type LivenessInput,
  type VerifyBvnInput,
  type VerifyNinInput,
} from './types.js';

/** Dojah response envelope. Successful responses carry an `entity` object. */
interface DojahResponse {
  entity?: Record<string, unknown> | null;
  reference_id?: string;
  error?: string;
  message?: string;
}

function normalizeName(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
}

/**
 * Dojah KYC adapter.
 * Auth: Authorization: <secret key> (raw, no Bearer) + AppId header.
 * Docs: https://docs.dojah.io/api-reference/get-started/authentication
 */
export class DojahAdapter implements KycProvider {
  readonly name = 'dojah';
  private readonly config: AppConfig;
  private readonly timeoutMs: number;

  constructor(config: AppConfig, timeoutMs = 20_000) {
    this.config = config;
    this.timeoutMs = timeoutMs;
  }

  get configured(): boolean {
    return this.config.dojahSecretKey.length > 0 && this.config.dojahAppId.length > 0;
  }

  private async request(
    method: string,
    path: string,
    options: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<DojahResponse> {
    if (!this.configured) {
      throw new KycProviderError('dojah', 'not_configured', 'Dojah credentials are not configured.', 503);
    }
    const url = new URL(`${this.config.dojahBaseUrl}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = {
      Authorization: this.config.dojahSecretKey,
      AppId: this.config.dojahAppId,
      Accept: 'application/json',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new KycProviderError('dojah', 'network_error', `Dojah request failed: ${(err as Error).message}`);
    }
    let payload: DojahResponse = {};
    try {
      payload = (await res.json()) as DojahResponse;
    } catch {
      // ignore non-JSON body
    }
    if (!res.ok) {
      throw new KycProviderError(
        'dojah',
        String(payload.error ?? `http_${res.status}`),
        String(payload.message ?? payload.error ?? `Dojah returned HTTP ${res.status}.`),
        res.status,
      );
    }
    return payload;
  }

  async verifyBvn(input: VerifyBvnInput): Promise<KycCheckResult> {
    // Validate BVN: GET /api/v1/kyc/bvn?bvn=&first_name=&last_name=&dob=
    const query: Record<string, string> = {
      bvn: input.bvn,
      first_name: input.firstName,
      last_name: input.lastName,
    };
    if (input.dob) query.dob = input.dob;
    const payload = await this.request('GET', '/api/v1/kyc/bvn', { query });
    const entity = payload.entity ?? null;
    if (!entity) {
      return { status: 'REJECTED', verified: false, message: 'Provider returned no BVN record.' };
    }
    // Validate BVN returns per-field match status:
    // { bvn: {value,status}, first_name: {status,confidence_value}, last_name: {...} }
    const fieldStatus = (key: string): boolean | undefined => {
      const f = entity[key] as { status?: boolean } | undefined;
      return typeof f?.status === 'boolean' ? f.status : undefined;
    };
    const statuses = ['bvn', 'first_name', 'last_name']
      .map(fieldStatus)
      .filter((s): s is boolean => s !== undefined);
    const providerReference =
      typeof payload.reference_id === 'string' ? payload.reference_id : undefined;
    if (statuses.length > 0 && statuses.every((s) => s)) {
      return {
        status: 'VERIFIED',
        verified: true,
        providerReference,
        message: 'BVN validated by Dojah.',
        metadata: { fields: { bvn: fieldStatus('bvn') ?? null, firstName: fieldStatus('first_name') ?? null, lastName: fieldStatus('last_name') ?? null } },
      };
    }
    if (statuses.length > 0) {
      return {
        status: 'REQUIRES_REVIEW',
        verified: false,
        providerReference,
        message: 'BVN found but one or more supplied details did not match.',
        metadata: { fields: { bvn: fieldStatus('bvn') ?? null, firstName: fieldStatus('first_name') ?? null, lastName: fieldStatus('last_name') ?? null } },
      };
    }
    return this.interpretIdentity(payload, input.firstName, input.lastName);
  }

  async verifyNin(input: VerifyNinInput): Promise<KycCheckResult> {
    // Lookup NIN: GET /api/v1/kyc/nin?nin=
    const payload = await this.request('GET', '/api/v1/kyc/nin', { query: { nin: input.nin } });
    return this.interpretIdentity(payload, input.firstName, input.lastName);
  }

  private interpretIdentity(
    payload: DojahResponse,
    firstName?: string,
    lastName?: string,
  ): KycCheckResult {
    const entity = payload.entity ?? null;
    const providerReference =
      typeof entity?.reference === 'string'
        ? entity.reference
        : typeof payload.reference_id === 'string'
          ? payload.reference_id
          : undefined;
    if (!entity || Object.keys(entity).length === 0) {
      return {
        status: 'REJECTED',
        verified: false,
        providerReference,
        message: 'Provider returned no identity record for this identifier.',
      };
    }
    const returnedFirst = normalizeName(
      entity.first_name ?? entity.firstname ?? entity.firstName ?? '',
    );
    const returnedLast = normalizeName(
      entity.last_name ?? entity.lastname ?? entity.lastName ?? entity.surname ?? '',
    );
    const matchesFirst = firstName ? returnedFirst.includes(normalizeName(firstName)) || normalizeName(firstName).includes(returnedFirst) && returnedFirst.length > 0 : true;
    const matchesLast = lastName ? returnedLast.includes(normalizeName(lastName)) || normalizeName(lastName).includes(returnedLast) && returnedLast.length > 0 : true;
    const safeEntity = {
      hasRecord: true,
      nameMatch: matchesFirst && matchesLast,
      gender: entity.gender ?? null,
    };
    if (!matchesFirst || !matchesLast) {
      return {
        status: 'REQUIRES_REVIEW',
        verified: false,
        providerReference,
        message: 'Identity record found but the name does not match the account holder.',
        metadata: safeEntity,
      };
    }
    return {
      status: 'VERIFIED',
      verified: true,
      providerReference,
      message: 'Identity verified by Dojah.',
      metadata: safeEntity,
    };
  }

  async liveness(input: LivenessInput): Promise<KycCheckResult> {
    // Liveness check: POST /api/v1/ml/liveness { image }
    const payload = await this.request('POST', '/api/v1/ml/liveness', {
      body: { image: input.imageBase64 },
    });
    const entity = payload.entity ?? null;
    if (!entity) {
      return { status: 'REJECTED', verified: false, message: 'Provider returned no liveness result.' };
    }
    // Dojah returns entity.liveness = { liveness_check: boolean, liveness_probability: number }
    const livenessObj = entity.liveness as
      | { liveness_check?: boolean; liveness_probability?: number }
      | boolean
      | undefined;
    let live: boolean | undefined;
    let probability: number | null = null;
    if (typeof livenessObj === 'boolean') {
      live = livenessObj;
    } else if (livenessObj && typeof livenessObj === 'object') {
      if (typeof livenessObj.liveness_check === 'boolean') live = livenessObj.liveness_check;
      if (typeof livenessObj.liveness_probability === 'number') probability = livenessObj.liveness_probability;
    }
    if (live === undefined && typeof entity.confidence === 'number') {
      live = (entity.confidence as number) >= 80;
    }
    if (live === undefined && typeof entity.score === 'number') {
      live = (entity.score as number) >= 80;
    }
    const providerReference =
      typeof entity.reference === 'string' ? entity.reference : payload.reference_id;
    const safe = {
      liveness: live ?? null,
      probability,
    };
    if (live === true) {
      return {
        status: 'VERIFIED',
        verified: true,
        providerReference,
        message: 'Liveness verified by Dojah.',
        metadata: safe,
      };
    }
    if (live === false) {
      return {
        status: 'REJECTED',
        verified: false,
        providerReference,
        message: 'Liveness check failed.',
        metadata: safe,
      };
    }
    return {
      status: 'REQUIRES_REVIEW',
      verified: false,
      providerReference,
      message: 'Liveness result needs manual review.',
      metadata: safe,
    };
  }
}
