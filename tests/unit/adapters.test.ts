import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../../src/config/env.js';
import { HePaidAdapter } from '../../src/providers/payment/hepaid.adapter.js';
import { DojahAdapter } from '../../src/providers/kyc/dojah.adapter.js';
import { ProviderApiError } from '../../src/providers/payment/types.js';
import { KycProviderError } from '../../src/providers/kyc/types.js';

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type Handler = (req: CapturedRequest, res: http.ServerResponse) => void;

let server: http.Server;
let baseUrl = '';
let config: AppConfig;
let handler: Handler = (_req, res) => res.end('{}');
const requests: CapturedRequest[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address unavailable');
  baseUrl = `http://127.0.0.1:${address.port}`;
  config = loadConfig({
    nodeEnv: 'test',
    hepaidBaseUrl: baseUrl,
    hepaidSecretKey: 'hp_test_sk_123',
    hepaidWebhookSecret: 'whsec_test_123',
    dojahBaseUrl: baseUrl,
    dojahAppId: 'dojah-app-id',
    dojahSecretKey: 'dojah-secret-key',
    rateLimitEnabled: false,
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function reset(next: Handler) {
  requests.length = 0;
  handler = next;
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const signed = (status: number, data: unknown) => ({ success: status < 400, data: status < 400 ? data : null, error: status >= 400 ? data : null });

describe('HePaidAdapter against controlled HTTP responses', () => {
  it('sends documented authentication and creates a collection account', async () => {
    reset((_req, res) =>
      json(res, 200, signed(200, {
        id: 'wallet_1',
        reference: 'wref_1',
        status: 'Active',
        fundingAccount: {
          accountName: 'Ada Obi',
          accounts: [{ bankCode: '035', bankName: 'Wema Bank', accountNumber: '9123456789', accountName: 'Ada Obi' }],
        },
      })),
    );
    const adapter = new HePaidAdapter(config);
    const result = await adapter.createCollectionAccount({
      reference: 'wref_1',
      customer: { email: 'ada@example.com', name: 'Ada Obi', externalId: 'user_1' },
      accountName: 'Ada Obi',
      identity: { type: 'NIN', number: '11111111111' },
    });
    expect(result.status).toBe('ACTIVE');
    expect(result.providerWalletId).toBe('wallet_1');
    expect(result.accounts[0].accountNumber).toBe('9123456789');
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/v1/wallets');
    expect(requests[0].headers.authorization).toBe('Bearer hp_test_sk_123');
    expect(requests[0].headers['idempotency-key']).toBe('create-wallet-wref_1');
    const sent = JSON.parse(requests[0].body);
    expect(sent.identity).toEqual({ type: 'Nin', number: '11111111111' });
  });

  it('resolves bank accounts and lists banks with documented query parameters', async () => {
    reset((req, res) => {
      if (req.url.startsWith('/v1/banks/resolve')) {
        json(res, 200, signed(200, { accountName: 'ADA OBI', accountNumber: '0123456789', bankCode: '058' }));
      } else {
        json(res, 200, signed(200, [{ code: '058', name: 'GTBank' }]));
      }
    });
    const adapter = new HePaidAdapter(config);
    const resolved = await adapter.resolveBankAccount('058', '0123456789');
    expect(resolved.accountName).toBe('ADA OBI');
    expect(requests[0].url).toContain('currency=NGN');
    expect(requests[0].url).toContain('bankCode=058');
    expect(requests[0].url).toContain('accountNumber=0123456789');
    expect(requests[0].headers.authorization).toBe('Bearer hp_test_sk_123');
    const banks = await adapter.listBanks();
    expect(banks).toEqual([{ code: '058', name: 'GTBank' }]);
  });

  it('verifies a payment with POST /v1/transactions/{reference}/verify and parses net credited amount', async () => {
    reset((_req, res) =>
      json(res, 200, signed(200, {
        id: 'tx_1',
        reference: 'sal_1',
        status: 'Succeeded',
        amount: 100000,
        amountPaid: 100000,
        fee: 2500,
        feePaidBy: 'Recipient',
        currency: 'NGN',
        walletId: 'wallet_1',
        sender: { accountName: 'ACME', accountNumber: '0123456789', bankCode: '058' },
      })),
    );
    const adapter = new HePaidAdapter(config);
    const result = await adapter.verifyIncomingPayment('sal_1');
    expect(result.found).toBe(true);
    expect(result.amount).toBe(100000n);
    expect(result.amountPaid).toBe(100000n);
    expect(result.fee).toBe(2500n);
    expect(result.creditedAmount).toBe(97500n);
    expect(result.feePaidBy).toBe('RECIPIENT');
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/v1/transactions/sal_1/verify');
    expect(requests[0].headers.authorization).toBe('Bearer hp_test_sk_123');
    expect(requests[0].headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    // Fresh Idempotency-Key on every verify call.
    await adapter.verifyIncomingPayment('sal_1');
    expect(requests[1].headers['idempotency-key']).not.toBe(requests[0].headers['idempotency-key']);
  });

  it('applies organization-paid and default fee semantics', async () => {
    reset((_req, res) =>
      json(res, 200, signed(200, {
        id: 'tx_2',
        reference: 'sal_2',
        status: 'Succeeded',
        amount: 100000,
        amountPaid: 100000,
        fee: 2500,
        feePaidBy: 'Organization',
        currency: 'NGN',
        walletId: 'wallet_1',
      })),
    );
    const adapter = new HePaidAdapter(config);
    const org = await adapter.verifyIncomingPayment('sal_2');
    expect(org.creditedAmount).toBe(100000n);
    expect(org.feePaidBy).toBe('ORGANIZATION');

    reset((_req, res) =>
      json(res, 200, signed(200, {
        id: 'tx_3',
        reference: 'sal_3',
        status: 'Failed',
        amount: 100000,
        amountPaid: 100000,
        fee: 0,
        feePaidBy: null,
        currency: 'NGN',
        virtualAccountId: 'va_1',
      })),
    );
    const failed = await adapter.verifyIncomingPayment('sal_3');
    expect(failed.status).toBe('Failed');
    expect(failed.creditedAmount).toBe(0n);
  });

  it('returns not found for 404 verify and rejects malformed fee data permanently', async () => {
    reset((_req, res) =>
      json(res, 404, { success: false, data: null, error: { code: 'not_found', message: 'No transaction' } }),
    );
    const adapter = new HePaidAdapter(config);
    const missing = await adapter.verifyIncomingPayment('missing');
    expect(missing.found).toBe(false);
    expect(missing.status).toBe('NotFound');

    reset((_req, res) =>
      json(res, 200, signed(200, {
        id: 'tx_bad',
        reference: 'bad_fee',
        status: 'Succeeded',
        amount: 100000,
        amountPaid: 100000,
        fee: 12.5,
        feePaidBy: 'Recipient',
        currency: 'NGN',
      })),
    );
    await expect(adapter.verifyIncomingPayment('bad_fee')).rejects.toMatchObject({
      name: 'ProviderApiError',
      code: 'invalid_provider_payload',
      definitive: true,
    });

    reset((_req, res) =>
      json(res, 200, signed(200, {
        id: 'tx_bad2',
        reference: 'bad_payer',
        status: 'Succeeded',
        amount: 100000,
        amountPaid: 100000,
        fee: 500,
        feePaidBy: null,
        currency: 'NGN',
        walletId: 'wallet_1',
      })),
    );
    await expect(adapter.verifyIncomingPayment('bad_payer')).rejects.toBeInstanceOf(ProviderApiError);
  });

  it('handles HTTP errors, malformed JSON and timeouts safely', async () => {
    const adapter = new HePaidAdapter(config, 80);
    reset((_req, res) =>
      json(res, 422, { success: false, data: null, error: { code: 'insufficient_balance', message: 'No balance' } }),
    );
    await expect(adapter.createTransfer({
      reference: 'tr_1',
      idempotencyKey: 'idem_1',
      amount: 1000n,
      currency: 'NGN',
      recipient: { bankCode: '058', accountNumber: '0123456789', accountName: 'ADA' },
      narration: 'test',
    })).rejects.toMatchObject({ code: 'insufficient_balance', definitive: true, httpStatus: 422 });

    reset((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
    });
    await expect(adapter.getTransfer('tr_1')).rejects.toMatchObject({
      httpStatus: 200,
      definitive: false,
    });

    reset((_req, res) => {
      setTimeout(() => json(res, 200, signed(200, { id: 'late', reference: 'tr_1', status: 'Succeeded' })), 300);
    });
    await expect(adapter.getTransfer('tr_1')).rejects.toMatchObject({
      code: 'network_error',
      definitive: false,
    });
  });

  it('initiates transfers with Idempotency-Key and retrieves transfer status', async () => {
    reset((req, res) => {
      if (req.method === 'POST') {
        json(res, 200, signed(200, { id: 'tr_1', reference: 'pstr_1', status: 'Pending', fee: 100 }));
      } else {
        json(res, 200, signed(200, { id: 'tr_1', reference: 'pstr_1', status: 'Succeeded', fee: 100 }));
      }
    });
    const adapter = new HePaidAdapter(config);
    const created = await adapter.createTransfer({
      reference: 'pstr_1',
      idempotencyKey: 'transfer:abc',
      amount: 50000n,
      currency: 'NGN',
      recipient: { bankCode: '058', bankName: 'GTBank', accountNumber: '0123456789', accountName: 'ADA OBI' },
      narration: 'Salary split',
      sourceWalletReference: 'wref_1',
      metadata: { transferId: 'abc' },
    });
    expect(created.status).toBe('PENDING');
    expect(created.fee).toBe(100n);
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/v1/transfers');
    expect(requests[0].headers['idempotency-key']).toBe('transfer:abc');
    expect(JSON.parse(requests[0].body).amount).toBe(50000);
    expect(JSON.parse(requests[0].body).sourceWallet).toBe('wref_1');

    const fetched = await adapter.getTransfer('pstr_1');
    expect(fetched.status).toBe('SUCCEEDED');
    expect(requests[1].method).toBe('GET');
    expect(requests[1].url).toBe('/v1/transfers/pstr_1');
  });

  it('validates HePaid webhook signatures including timestamp tolerance', () => {
    const adapter = new HePaidAdapter(config);
    const raw = '{"id":"evt_1","type":"ping"}';
    const now = Math.floor(Date.now() / 1000);
    const sign = (t: number) =>
      `t=${t},v1=${crypto.createHmac('sha256', 'whsec_test_123').update(`${t}.${raw}`).digest('hex')}`;
    expect(adapter.verifyWebhookSignature(raw, sign(now))).toBe(true);
    expect(adapter.verifyWebhookSignature(raw, sign(now - 299))).toBe(true);
    expect(adapter.verifyWebhookSignature(raw, sign(now - 301))).toBe(false);
    expect(adapter.verifyWebhookSignature(raw + ' ', sign(now))).toBe(false);
    expect(adapter.verifyWebhookSignature(raw, 't=abc,v1=zzz')).toBe(false);
    expect(adapter.verifyWebhookSignature(raw, '')).toBe(false);
  });
});

describe('DojahAdapter against controlled HTTP responses', () => {
  it('sends documented authentication headers and verifies NIN', async () => {
    reset((_req, res) =>
      json(res, 200, {
        entity: { first_name: 'Ada', last_name: 'Obi', reference: 'nin_ref_1', gender: 'F' },
        reference_id: 'ref_1',
      }),
    );
    const adapter = new DojahAdapter(config);
    const result = await adapter.verifyNin({ nin: '11111111111', firstName: 'Ada', lastName: 'Obi' });
    expect(result.status).toBe('VERIFIED');
    expect(result.verified).toBe(true);
    expect(requests[0].method).toBe('GET');
    expect(requests[0].url).toContain('/api/v1/kyc/nin');
    expect(requests[0].url).toContain('nin=11111111111');
    expect(requests[0].headers.authorization).toBe('dojah-secret-key');
    expect(requests[0].headers.appid).toBe('dojah-app-id');
  });

  it('verifies BVN and interprets mismatches and rejected records', async () => {
    reset((_req, res) =>
      json(res, 200, {
        entity: {
          bvn: { value: 'xxx', status: true },
          first_name: { status: true },
          last_name: { status: false },
        },
        reference_id: 'bvn_ref_1',
      }),
    );
    const adapter = new DojahAdapter(config);
    const mismatch = await adapter.verifyBvn({ bvn: '22222222222', firstName: 'Ada', lastName: 'Obi' });
    expect(mismatch.status).toBe('REQUIRES_REVIEW');
    expect(mismatch.verified).toBe(false);
    expect(requests[0].url).toContain('first_name=Ada');
    expect(requests[0].url).toContain('last_name=Obi');

    reset((_req, res) => json(res, 200, { entity: null, reference_id: 'r_none' }));
    const ninRejected = await adapter.verifyNin({ nin: '99999999999', firstName: 'Ada', lastName: 'Obi' });
    expect(ninRejected.status).toBe('REJECTED');
    expect(ninRejected.verified).toBe(false);
  });

  it('parses liveness verification results', async () => {
    reset((_req, res) =>
      json(res, 200, { entity: { liveness: { liveness_check: true, liveness_probability: 0.98 }, reference: 'live_1' } }),
    );
    const adapter = new DojahAdapter(config);
    const ok = await adapter.liveness({ imageBase64: 'base64image' });
    expect(ok.status).toBe('VERIFIED');
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/api/v1/ml/liveness');
    expect(JSON.parse(requests[0].body).image).toBe('base64image');

    reset((_req, res) =>
      json(res, 200, { entity: { liveness: { liveness_check: false, liveness_probability: 0.1 } } }),
    );
    const bad = await adapter.liveness({ imageBase64: 'base64image' });
    expect(bad.status).toBe('REJECTED');
  });

  it('handles provider outage, invalid credentials, timeouts and malformed responses', async () => {
    const adapter = new DojahAdapter(config, 80);

    reset((_req, res) => json(res, 503, { error: 'service_unavailable', message: 'Dojah is down' }));
    await expect(adapter.verifyNin({ nin: '11111111111' })).rejects.toMatchObject({
      name: 'KycProviderError',
      code: 'service_unavailable',
      httpStatus: 503,
    });

    reset((_req, res) => json(res, 401, { error: 'unauthorized', message: 'Invalid credentials' }));
    await expect(adapter.verifyNin({ nin: '11111111111' })).rejects.toMatchObject({
      name: 'KycProviderError',
      httpStatus: 401,
    });

    reset((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{broken');
    });
    const malformed = await adapter.verifyNin({ nin: '11111111111' });
    expect(malformed.status).toBe('REJECTED');
    expect(malformed.verified).toBe(false);

    reset((_req, res) => {
      setTimeout(() => json(res, 200, { entity: {} }), 300);
    });
    await expect(adapter.liveness({ imageBase64: 'x' })).rejects.toMatchObject({
      name: 'KycProviderError',
      code: 'network_error',
    });

    const unconfigured = new DojahAdapter(loadConfig({ nodeEnv: 'test', dojahAppId: '', dojahSecretKey: '' }));
    await expect(unconfigured.verifyNin({ nin: '11111111111' })).rejects.toBeInstanceOf(KycProviderError);
  });
});
