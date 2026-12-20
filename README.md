# Communication Assistant, The Phone & Chatter (SOW 00-04 + SOW 00/14/01)

Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

## Open Source Components Preamble
Used exactly as published and never modified:
- `node` (v22.x) — MIT License
- `typescript` (^5.7.2) — Apache-2.0 License
- `express` (^4.21.2) — MIT License
- `ajv` (^8.17.1) & `ajv-formats` (^3.0.1) — MIT License
- `canonicalize` (^2.0.0) — Apache-2.0 License
- `pg` (^8.13.3) — MIT License
- `@supabase/supabase-js` (^2.49.1) — MIT License
- `uuid` (^11.1.0) — MIT License
- `js-yaml` (^4.1.0) — MIT License
- `dotenv` (^16.4.7) — BSD-2-Clause License
- `react` & `react-dom` (^18.3.1) — MIT License
- `@assistant-ui/react` (^0.7.90) — MIT License
- `lucide-react` (^0.469.0) — ISC License
- `vite` (^6.0.6) & `@vitejs/plugin-react` (^4.3.4) — MIT License
- `vitest` (^2.1.8) & `tsx` (^4.19.2) — MIT License

---

## Guide & Operations

See [GUIDE.md](GUIDE.md) for the complete 1-page Operator Guide and 1-page Simulated Customer Tester Guide.

### Quick Summary
1. **Customer Connects Own Account** (`PUT /tools/phone/account`): Customer signs into the Workshop UI (**Phone & Chatter** tab), submits their Telnyx API key, agreed test callers, transfer target phone numbers, and charge consent (`agrees_to_charges: true`).
2. **Operator Sets Up Customer Phone** (`POST /tools/phone/phones` or `npm run phone -- set-up --customer <customer_guid> --business <business.json> --template <phone-template.json> [--key <idempotency_key>]`): Runs 9 idempotent, resumable steps — validates schemas & rules, stores business facts, registers Phone Template & Instance on the Gateway, orders a Telnyx number (`best_effort=true` fallback supported when exact area code inventory is empty), creates a dedicated Telnyx voice assistant, assigns voice + messaging webhooks, creates the Calnode booking event, and marks `running`.
3. **WhatsApp Connection & 2FA OTP** (`GET /tools/phone/phones/{phone_guid}/whatsapp-code`): Customer completes Telnyx/Meta Embedded Signup using a 10-minute SMS OTP readable strictly by that customer (never by operators, AI tools, logs, or events).
4. **Chatter On/Off & Message Handling** (`POST /tools/phone/phones/{phone_guid}/chatter`, `/chatter/off`, `/tools/phone/message-events`): Ed25519-verified Telnyx message webhooks handle SMS OTP capture and WhatsApp replies to test callers (opening message once per 24h session, fixed reply for non-text messages, no bookings/transfers in chat, timezone-aware `answers_per_day` cap, deduplicated webhooks, zero stored/logged message words).
5. **Removal** (`POST /tools/phone/phones/{phone_guid}/removal`): Cleans up Telnyx assistant & Calnode event, leaves the Telnyx number and WhatsApp connection in the customer's account, snapshots the final Report, and destroys customer secrets (preserving secrets if set-up never reached `running`). Lotus AI Works's SOW 00-04 front desk remains untouched.

---

## EC2 Run & CLI Commands

```bash
npm install
npm --prefix web install
npm run validate:specs
npm run build
npm test
```

Operator CLI (`src/cli/phone.ts`):

```bash
npm run phone -- customers
npm run phone -- set-up --customer <customer_guid> --business <business.json> --template <phone-template.json> [--key <key>]
npm run phone -- report <phone_guid>
npm run phone -- chatter-on <phone_guid>
npm run phone -- chatter-off <phone_guid>
npm run phone -- remove <phone_guid>
```

Start/reload services in PM2:

```bash
pm2 start dist/gateway-stub.js --name sow5-gateway-stub
pm2 start dist/server.js --name sow5-service
pm2 save
```
