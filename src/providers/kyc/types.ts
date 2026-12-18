export type KycCheckStatus = 'VERIFIED' | 'REJECTED' | 'REQUIRES_REVIEW' | 'PENDING';

export interface KycCheckResult {
  status: KycCheckStatus;
  verified: boolean;
  providerReference?: string;
  message?: string;
  /** Non-sensitive summary of the provider response, safe to store. */
  metadata?: Record<string, unknown>;
}

export interface VerifyBvnInput {
  bvn: string;
  firstName: string;
  lastName: string;
  dob?: string;
}

export interface VerifyNinInput {
  nin: string;
  firstName?: string;
  lastName?: string;
}

export interface LivenessInput {
  imageBase64: string;
}

export class KycProviderError extends Error {
  readonly provider: string;
  readonly code: string;
  readonly httpStatus?: number;

  constructor(provider: string, code: string, message: string, httpStatus?: number) {
    super(message);
    this.name = 'KycProviderError';
    this.provider = provider;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface KycProvider {
  readonly name: string;
  readonly configured: boolean;
  verifyBvn(input: VerifyBvnInput): Promise<KycCheckResult>;
  verifyNin(input: VerifyNinInput): Promise<KycCheckResult>;
  liveness(input: LivenessInput): Promise<KycCheckResult>;
}
