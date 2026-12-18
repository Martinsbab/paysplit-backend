# PaySplit API — curl examples

Base URL: `http://localhost:3000` (or your deployment URL). All amounts are integer kobo.

```bash
export BASE=http://localhost:3000
```

## 1. Auth

```bash
# Register (development responses include devVerificationToken)
curl -s -X POST $BASE/api/v1/auth/register -H 'Content-Type: application/json' -d '{
  "email":"ada@example.com","password":"Password123","firstName":"Ada","lastName":"Obi","phone":"+2348012345678"
}' | tee /tmp/reg.json
export TOKEN=$(jq -r .data.tokens.accessToken /tmp/reg.json)
export REFRESH=$(jq -r .data.tokens.refreshToken /tmp/reg.json)

# Verify email
curl -s -X POST $BASE/api/v1/auth/verify-email -H 'Content-Type: application/json' \
  -d "{\"token\":\"$(jq -r .data.devVerificationToken /tmp/reg.json)\"}"

# Login
curl -s -X POST $BASE/api/v1/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"ada@example.com","password":"Password123"}'

# Rotate refresh token
curl -s -X POST $BASE/api/v1/auth/refresh -H 'Content-Type: application/json' \
  -d "{\"refreshToken\":\"$REFRESH\"}"

# Logout (revoke refresh token)
curl -s -X POST $BASE/api/v1/auth/logout -H 'Content-Type: application/json' \
  -d "{\"refreshToken\":\"$REFRESH\"}"

# Forgot / reset password
curl -s -X POST $BASE/api/v1/auth/forgot-password -H 'Content-Type: application/json' \
  -d '{"email":"ada@example.com"}' | tee /tmp/forgot.json
curl -s -X POST $BASE/api/v1/auth/reset-password -H 'Content-Type: application/json' \
  -d "{\"token\":\"$(jq -r .data.devResetToken /tmp/forgot.json)\",\"newPassword\":\"NewPassword456\"}"

# Current user
curl -s $BASE/api/v1/auth/me -H "Authorization: Bearer $TOKEN"
```

## 2. KYC

```bash
# NIN lookup (Dojah)
curl -s -X POST $BASE/api/v1/kyc/nin -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"nin":"11111111111"}'

# BVN validation
curl -s -X POST $BASE/api/v1/kyc/bvn -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"bvn":"22222222222","dob":"1997-05-16"}'

# Liveness
curl -s -X POST $BASE/api/v1/kyc/liveness -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"imageBase64":"data:image/jpeg;base64,<BASE64_SELFIE>"}'

# Status, history, limits
curl -s $BASE/api/v1/kyc/status -H "Authorization: Bearer $TOKEN"
```

## 3. Collection account

```bash
curl -s -X POST $BASE/api/v1/collection-accounts -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{}' | tee /tmp/acct.json
# With identity if provider asks for it (not stored):
# -d '{"identity":{"type":"BVN","number":"22222222222"}}'

curl -s $BASE/api/v1/collection-accounts -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/collection-accounts/$(jq -r .data.id /tmp/acct.json) -H "Authorization: Bearer $TOKEN"
```

## 4. Wallets

```bash
curl -s -X POST $BASE/api/v1/wallets -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Savings","type":"SAVINGS"}' | tee /tmp/wallet.json
WALLET=$(jq -r .data.id /tmp/wallet.json)

curl -s $BASE/api/v1/wallets -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/wallets/$WALLET -H "Authorization: Bearer $TOKEN"
curl -s -X PATCH $BASE/api/v1/wallets/$WALLET -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Japa Savings"}'
curl -s $BASE/api/v1/wallets/$WALLET/balance -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/wallets/$WALLET/transactions -H "Authorization: Bearer $TOKEN"
curl -s -X DELETE $BASE/api/v1/wallets/$WALLET -H "Authorization: Bearer $TOKEN"   # deactivate when empty & unused
```

## 5. Beneficiaries

```bash
curl -s -X POST $BASE/api/v1/beneficiaries -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Mother","bankCode":"058","bankName":"GTBank","accountNumber":"0123456789"}' | tee /tmp/ben.json
BEN=$(jq -r .data.id /tmp/ben.json)

curl -s $BASE/api/v1/beneficiaries -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/beneficiaries/$BEN -H "Authorization: Bearer $TOKEN"
curl -s -X PATCH $BASE/api/v1/beneficiaries/$BEN -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Mum"}'
curl -s -X POST $BASE/api/v1/beneficiaries/$BEN/validate -H "Authorization: Bearer $TOKEN"
curl -s -X DELETE $BASE/api/v1/beneficiaries/$BEN -H "Authorization: Bearer $TOKEN"
```

## 6. Split rules

```bash
# FIXED = kobo, PERCENTAGE = basis points (1000 = 10%, 10000 = 100%)
curl -s -X POST $BASE/api/v1/split-rules -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d "{
  \"name\":\"Main split\",
  \"items\":[
    {\"type\":\"PERCENTAGE\",\"value\":1000,\"targetType\":\"WALLET\",\"walletId\":\"$WALLET\",\"priority\":1},
    {\"type\":\"FIXED\",\"value\":10000000,\"targetType\":\"BENEFICIARY\",\"beneficiaryId\":\"$BEN\",\"priority\":2}
  ]
}" | tee /tmp/rule.json
RULE=$(jq -r .data.id /tmp/rule.json)

curl -s $BASE/api/v1/split-rules -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/split-rules/$RULE -H "Authorization: Bearer $TOKEN"
curl -s -X PUT $BASE/api/v1/split-rules/$RULE -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Renamed split","isDefault":true}'
curl -s -X POST $BASE/api/v1/split-rules/$RULE/preview -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"amountKobo":60000000}'
curl -s -X DELETE $BASE/api/v1/split-rules/$RULE -H "Authorization: Bearer $TOKEN"
```

## 7. Salary events and manual execution

```bash
# Register a provider payment as a salary event (client sends only the provider reference)
curl -s -X POST $BASE/api/v1/salary-events/verify -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"providerReference":"<hepaid-payment-reference>"}' | tee /tmp/sal.json
SAL=$(jq -r .data.salaryEvent.id /tmp/sal.json)

# Execute the split (idempotent)
curl -s -X POST $BASE/api/v1/salary-events/$SAL/execute -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: exec-0001' | tee /tmp/exec.json

curl -s $BASE/api/v1/salary-events -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/salary-events/$SAL -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/split-executions -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/split-executions/$(jq -r .data.execution.id /tmp/exec.json) -H "Authorization: Bearer $TOKEN"
```

## 8. Transfers

```bash
curl -s $BASE/api/v1/transfers -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/transfers/<transferId> -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/api/v1/transfers/<transferId>/reconcile -H "Authorization: Bearer $TOKEN"
```

## 9. Transactions, balances, statements, dashboard

```bash
curl -s "$BASE/api/v1/transactions?page=1&limit=20" -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/transactions/<journalId> -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/balances -H "Authorization: Bearer $TOKEN"
curl -s "$BASE/api/v1/statements?from=2026-12-01T00:00:00.000Z&to=2026-12-31T23:59:59.000Z" -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/dashboard/summary -H "Authorization: Bearer $TOKEN"
```

## 10. Salary schedules

```bash
curl -s -X PUT $BASE/api/v1/salary-schedules -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"dayOfMonth":25,"expectedAmountKobo":60000000}'
curl -s $BASE/api/v1/salary-schedules -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/api/v1/salary-schedules/run-check -H "Authorization: Bearer $TOKEN"
curl -s $BASE/api/v1/salary-schedules/cycles -H "Authorization: Bearer $TOKEN"
```

## 11. Webhooks

HePaid (`HePaid-Signature: t=<unix>,v1=<hex>` where hex = HMAC-SHA256(secret, "{t}.{raw body}")):

```bash
export HEPAID_WEBHOOK_SECRET='whsec_...'
BODY='{"id":"evt_123","type":"ping","createdAt":"2026-12-18T12:00:00Z","mode":"Test","data":{"message":"Hello from HePaid"}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$HEPAID_WEBHOOK_SECRET" -hex | awk '{print $2}')
curl -s -X POST $BASE/api/v1/webhooks/hepaid \
  -H 'Content-Type: application/json' -H "HePaid-Signature: t=$T,v1=$SIG" -d "$BODY"
# -> {"success":true,"data":{"received":true,"duplicate":false,"status":"PROCESSED"}}

# Replay the same event id
curl -s -X POST $BASE/api/v1/webhooks/hepaid \
  -H 'Content-Type: application/json' -H "HePaid-Signature: t=$T,v1=$SIG" -d "$BODY"
# -> duplicate: true
```

Dojah callback:

```bash
curl -s -X POST $BASE/api/v1/webhooks/dojah \
  -H 'Content-Type: application/json' -H "X-Dojah-Signature: $DOJAH_WEBHOOK_SECRET" \
  -d '{"providerReference":"<dojah-reference>","status":"VERIFIED"}'
```

## 12. Receipts and notifications

```bash
# Receipt for one salary split (allocations, totals, reconciled flag)
curl -s $BASE/api/v1/split-executions/<executionId>/receipt -H "Authorization: Bearer $TOKEN"

# Receipt for one beneficiary transfer (recipient, fee, status, ledger journals)
curl -s $BASE/api/v1/transfers/<transferId>/receipt -H "Authorization: Bearer $TOKEN"

# In-app notifications (salary_received, split_completed, transfer_failed, kyc_result)
curl -s "$BASE/api/v1/notifications?unreadOnly=true" -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/api/v1/notifications/<notificationId>/read -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/api/v1/notifications/read-all -H "Authorization: Bearer $TOKEN"
```

## 13. Admin / ops

```bash
# Requires an ADMIN access token
curl -s $BASE/api/v1/admin/ledger/reconcile -H "Authorization: Bearer $ADMIN_TOKEN"
curl -s -X POST $BASE/api/v1/admin/salary-cycles/run -H "Authorization: Bearer $ADMIN_TOKEN"
curl -s -X POST $BASE/api/v1/admin/transfers/<transferId>/reconcile -H "Authorization: Bearer $ADMIN_TOKEN"

curl -s $BASE/health
curl -s $BASE/docs/json -o openapi.json
```
