# PaySplit 3–5 Minute Demonstration

There are two ways to run the demo:

1. **Offline demo (no external credentials needed):** `npm run demo` runs the complete flow against PostgreSQL using in-memory HePaid/Dojah doubles (the real HePaid signature code is used). This is what was executed during the build.
2. **Sandbox demo with real providers:** the curl walkthrough below, using a HePaid **test** key and Dojah sandbox credentials. Requires the environment variables from `.env.example`.

> Use test transactions only. Never use live keys or real customer data.

---

## Live demo on the deployed API (HePaid sandbox, no local setup)

Base URL: `https://paysplit-backend-weld.vercel.app`. Swagger UI at `/docs` can run every step; the curl version:

```bash
BASE=https://paysplit-backend-weld.vercel.app/api/v1
# 1. Register and keep the access token
TOKEN=$(curl -s -X POST $BASE/auth/register -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"DemoPass123","firstName":"Ada","lastName":"Okafor"}' | jq -r .data.tokens.accessToken)
A="Authorization: Bearer $TOKEN"
# 2. KYC (Dojah sandbox): NIN or BVN, then liveness -> VERIFIED unlocks beneficiary transfers
# 3. Dedicated collection account (HePaid wallet with Wema/Sterling account numbers)
CA=$(curl -s -X POST $BASE/collection-accounts -H "$A" -H 'content-type: application/json' \
  -d '{"identity":{"type":"BVN","number":"22222222222"}}' | jq -r .data.id)
# 4. Savings wallet backed by its own HePaid wallet
W=$(curl -s -X POST $BASE/wallets -H "$A" -H 'content-type: application/json' \
  -d '{"name":"Savings","identity":{"type":"BVN","number":"22222222222"}}' | jq -r .data.id)
# 5. Split rule (here 40% + 5,000 NGN to savings; add beneficiaries once KYC is VERIFIED)
curl -s -X POST $BASE/split-rules -H "$A" -H 'content-type: application/json' -d "{\"name\":\"Payday\",\"items\":[
  {\"type\":\"PERCENTAGE\",\"value\":4000,\"targetType\":\"WALLET\",\"walletId\":\"$W\",\"priority\":1},
  {\"type\":\"FIXED\",\"value\":500000,\"targetType\":\"WALLET\",\"walletId\":\"$W\",\"priority\":2}]}"
# 6. Salary arrives: a sandbox pay-in to the collection account triggers the split automatically
curl -s -X POST $BASE/collection-accounts/$CA/simulate-payin -H "$A" -H 'content-type: application/json' -d '{"amountKobo":3000000}'
# 7. Run it again: nothing is registered or split twice
curl -s -X POST $BASE/collection-accounts/$CA/sync -H "$A"
# 8. Results: balances, history, receipt, statement, notifications
curl -s $BASE/balances -H "$A"; curl -s $BASE/split-executions -H "$A"
curl -s $BASE/statements -H "$A"; curl -s $BASE/notifications -H "$A"
```

Verified on the live deployment on 18 Dec 2026: a ₦30,000 sandbox pay-in was split into ₦12,000 + ₦5,000 savings and ₦13,000 retained; HePaid's own statements showed the two savings credits leaving the collection wallet and arriving in the savings wallet, matching PaySplit's ledger, and a second sync registered nothing.

A real bank transfer also works: pay the collection account's **Wema** number (bank code `035`) from Monnify's [bank simulator](https://websim.sdk.monnify.com/?#/bankingapp), then call `/sync` (or wait for the scheduled tick or webhook).

---

## A. One-command offline demo

Prerequisites: local PostgreSQL running (see README quick start). Then:

```bash
DATABASE_URL='postgresql://paysplit:paysplit@localhost:5433/paysplit?schema=public' npm run demo
```

The script (`scripts/demo.ts`) prints each step and asserts the results:

1. Register user + email verification token
2. Submit KYC (NIN → PENDING, liveness → VERIFIED)
3. Create dedicated collection account
4. Create wallets "Destination A" and "Savings"
5. Create beneficiaries Mother and Brother (bank accounts validated)
6. Configure the ₦600,000 split rule (10% / ₦100,000 / ₦50,000 / ₦200,000)
7. Preview allocations (₦60,000 + ₦100,000 + ₦50,000 + ₦200,000; retained ₦190,000)
8. Simulate a ₦600,000 salary credit and send a **signed HePaid `wallet.credited` webhook**
9. Show automatic split: wallet balances, two pending transfers, retained balance
10. Replay the same webhook (duplicate ignored) and call execute again (idempotent)
11. Confirm Mother's transfer (`transfer.succeeded` webhook)
12. Fail Brother's transfer (`transfer.failed` webhook) → funds returned to retained, execution `COMPLETED_WITH_FAILURES`
13. Show final balances, ledger balance equality and notifications recorded
14. Show transaction history and statement

---

## B. Sandbox demo with real providers (curl)

Set variables first:

```bash
export BASE=http://localhost:3000
export HEPAID_WEBHOOK_SECRET='whsec_...'   # from your HePaid test webhook endpoint
```

### 1. Register and authenticate

```bash
curl -s -X POST $BASE/api/v1/auth/register -H 'Content-Type: application/json' -d '{
  "email":"demo@example.com","password":"Password123","firstName":"Ada","lastName":"Obi","phone":"+2348012345678"
}' | tee /tmp/reg.json
export TOKEN=$(jq -r .data.tokens.accessToken /tmp/reg.json)
export REFRESH=$(jq -r .data.tokens.refreshToken /tmp/reg.json)
```

In development mode the response includes `devVerificationToken`; verify it:

```bash
curl -s -X POST $BASE/api/v1/auth/verify-email -H 'Content-Type: application/json' \
  -d "{\"token\":\"$(jq -r .data.devVerificationToken /tmp/reg.json)\"}"
```

Show token rotation (optional):

```bash
curl -s -X POST $BASE/api/v1/auth/refresh -H 'Content-Type: application/json' -d "{\"refreshToken\":\"$REFRESH\"}"
```

### 2. KYC submission and status

With Dojah sandbox (`DOJAH_BASE_URL=https://sandbox.dojah.io`) use the sandbox test values from Dojah docs.

```bash
# NIN lookup
curl -s -X POST $BASE/api/v1/kyc/nin -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"nin":"<dojah-sandbox-test-nin>"}'

# BVN validation (optional)
curl -s -X POST $BASE/api/v1/kyc/bvn -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"bvn":"22222222222","dob":"1997-05-16"}'

# Liveness (Base64 selfie, strip data: prefix or keep it; both accepted)
curl -s -X POST $BASE/api/v1/kyc/liveness -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"imageBase64":"<base64-selfie>"}'

# Status and limits
curl -s $BASE/api/v1/kyc/status -H "Authorization: Bearer $TOKEN"
```

Status becomes `VERIFIED` only when Dojah confirms an ID check and liveness. Without verified KYC, beneficiary rules are rejected and salary splits are capped by `KYC_UNVERIFIED_MAX_SALARY_KOBO`.

### 3. Collection account

```bash
# If HePaid returns identity_required, add: "identity":{"type":"BVN","number":"22222222222"}
curl -s -X POST $BASE/api/v1/collection-accounts -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{}' | tee /tmp/acct.json
```

In the HePaid test console / Monnify Bank Simulator, transfer test funds to the returned account number (`accounts[0].accountNumber`). HePaid sends `wallet.credited` to your registered webhook URL. To trigger processing locally, expose the API with a public HTTPS tunnel and register `https://<tunnel>/api/v1/webhooks/hepaid` in the HePaid console.

> If you cannot receive webhooks yet, use the manual path: after the transfer succeeds at HePaid, take the HePaid transaction reference and call `POST /api/v1/salary-events/verify` followed by `POST /api/v1/salary-events/:id/execute` (see below).

### 4. Wallets and beneficiaries

```bash
curl -s -X POST $BASE/api/v1/wallets -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Destination A","type":"SAVINGS"}' | tee /tmp/walletA.json
curl -s -X POST $BASE/api/v1/wallets -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Savings","type":"SAVINGS"}' | tee /tmp/savings.json

curl -s -X POST $BASE/api/v1/beneficiaries -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Mother","bankCode":"058","bankName":"GTBank","accountNumber":"0123456789"}' | tee /tmp/mother.json
curl -s -X POST $BASE/api/v1/beneficiaries -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Brother","bankCode":"058","bankName":"GTBank","accountNumber":"0987654321"}' | tee /tmp/brother.json
```

Each beneficiary is validated with HePaid's `GET /v1/banks/resolve`; `validationStatus` must be `VALIDATED` before disbursement.

### 5. Split rule (₦600,000 example)

```bash
curl -s -X POST $BASE/api/v1/split-rules -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d "{
  \"name\":\"Main salary split\",
  \"items\":[
    {\"type\":\"PERCENTAGE\",\"value\":1000,\"targetType\":\"WALLET\",\"walletId\":\"$(jq -r .data.id /tmp/walletA.json)\",\"priority\":1},
    {\"type\":\"FIXED\",\"value\":10000000,\"targetType\":\"BENEFICIARY\",\"beneficiaryId\":\"$(jq -r .data.id /tmp/mother.json)\",\"priority\":2},
    {\"type\":\"FIXED\",\"value\":5000000,\"targetType\":\"BENEFICIARY\",\"beneficiaryId\":\"$(jq -r .data.id /tmp/brother.json)\",\"priority\":3},
    {\"type\":\"FIXED\",\"value\":20000000,\"targetType\":\"WALLET\",\"walletId\":\"$(jq -r .data.id /tmp/savings.json)\",\"priority\":4}
  ]
}" | tee /tmp/rule.json
```

Preview the ₦600,000 (60,000,000 kobo) salary:

```bash
curl -s -X POST $BASE/api/v1/split-rules/$(jq -r .data.id /tmp/rule.json)/preview \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"amountKobo":60000000}'
```

Expected: allocations `6000000, 10000000, 5000000, 20000000`; `retainedKobo: 19000000`.

### 6. Salary payment and automatic split

Once the employer/transfer simulator payment reaches the collection account and HePaid delivers `wallet.credited`:

```bash
curl -s $BASE/api/v1/salary-events -H "Authorization: Bearer $TOKEN" | jq
curl -s $BASE/api/v1/split-executions -H "Authorization: Bearer $TOKEN" | jq
```

Expected after webhook:

- `SalaryEvent.status = PROCESSING` (then `COMPLETED` / `COMPLETED_WITH_FAILURES` when transfers settle)
- Wallet "Destination A" credited 6,000,000 kobo; "Savings" credited 20,000,000 kobo
- Two transfers `PENDING` (Mother 10,000,000; Brother 5,000,000)
- `retainedAmount = 19,000,000` kobo

Manual path (without webhook delivery) — the client only sends the HePaid payment reference:

```bash
curl -s -X POST $BASE/api/v1/salary-events/verify -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"providerReference":"<hepaid-transaction-reference>"}'

curl -s -X POST $BASE/api/v1/salary-events/<salaryEventId>/execute \
  -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: demo-exec-1'
```

### 7. Confirm / fail transfers and show history

HePaid sends `transfer.succeeded` / `transfer.failed` webhooks to the same endpoint. You can also reconcile manually:

```bash
curl -s -X POST $BASE/api/v1/transfers/<transferId>/reconcile -H "Authorization: Bearer $TOKEN"
```

Inspect everything:

```bash
curl -s $BASE/api/v1/transfers -H "Authorization: Bearer $TOKEN" | jq
curl -s $BASE/api/v1/transactions -H "Authorization: Bearer $TOKEN" | jq
curl -s $BASE/api/v1/balances -H "Authorization: Bearer $TOKEN" | jq
curl -s "$BASE/api/v1/statements" -H "Authorization: Bearer $TOKEN" | jq '.data | {openingBalanceKobo,closingBalanceKobo,totalCreditsKobo,totalDebitsKobo}'
curl -s $BASE/api/v1/dashboard/summary -H "Authorization: Bearer $TOKEN" | jq
```

`GET /balances` returns `totalKobo = retainedKobo + walletTotalKobo + pendingTransfersKobo`. Failed transfers move their amount back to `retainedKobo` and show in `failedAmount`.

### 8. Duplicate execution prevention (show it)

- Re-send the same HePaid webhook event (same `id`) — it is stored once and ignored (`duplicate: true`), no double credit.
- Deliver the same provider transaction reference under a new event id — the salary event is unique per provider reference, and the existing execution is returned.
- Call execute again:

```bash
curl -s -X POST $BASE/api/v1/salary-events/<salaryEventId>/execute \
  -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: demo-exec-2' | jq '.data.alreadyProcessed'
# true — no new transfers are created
```

- Check `GET /transfers` count stays the same and balances are unchanged.

### 9. Notifications

`EmailLog` rows are created for `salary_received`, `split_completed` and `transfer_failed` (and `welcome_verify_email`, `kyc_result`, `password_reset`). With ZeptoMail SMTP configured they are delivered; otherwise they are logged (console driver) or recorded as `SKIPPED` in tests.

---

## Offline demo output (recorded)

`npm run demo` exits with code 0 and prints the key numbers:

- Allocated: 6,000,000 (10% Destination A) + 10,000,000 (Mother) + 5,000,000 (Brother) + 20,000,000 (Savings) = 41,000,000 kobo
- Retained: 19,000,000 kobo (₦190,000)
- After Mother succeeds and Brother fails: savings 26,000,000; beneficiary completed 10,000,000; reserved 0; failed 5,000,000; retained 24,000,000
- `totalAmount (60,000,000) = savings + beneficiary + reserved + retained`
- Ledger debits == credits; wallet cached balances == ledger balances
- Duplicate webhook ignored; duplicate execution `alreadyProcessed: true`; transfer count unchanged
