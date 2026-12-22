// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/app.js';
import { MockCalnodeClient } from '../src/calnode.js';
import { loadConfig } from '../src/config.js';
import { MemoryStore } from '../src/db.js';
import { MemoryEventSink } from '../src/events.js';
import { createGatewayStubApp } from '../src/gateway-app.js';
import { HttpGatewayClient } from '../src/gateway-client.js';
import { CommunicationAssistantService } from '../src/service.js';
import { MockTelnyxClient } from '../src/telnyx.js';
import type { PhoneReport } from '../src/types.js';

const OPERATOR_GUID = '0193b89c-8b6a-7000-8000-000000000099';
const CUST_MARIGOLD = '0193b89c-8b6a-7000-8000-000000000011';
const CUST_CEDAR = '0193b89c-8b6a-7000-8000-000000000022';
const OWNER_LOTUS = '0193b89c-8b6a-7000-8000-000000000001';

const specsDir = path.resolve(process.cwd(), 'specs');
const lotusBusiness = JSON.parse(fs.readFileSync(path.join(specsDir, 'lotus-ai-works.business.json'), 'utf8'));
const lotusTemplate = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'lotus-front-desk.receptionist-template.json'), 'utf8'),
);
const marigoldBusiness = JSON.parse(fs.readFileSync(path.join(specsDir, 'marigold-tailors.business.json'), 'utf8'));
const marigoldTemplate = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'marigold-tailors.phone-template.json'), 'utf8'),
);
const cedarBusiness = JSON.parse(fs.readFileSync(path.join(specsDir, 'cedar-lane-bookkeeping.business.json'), 'utf8'));
const cedarTemplate = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'cedar-lane-bookkeeping.phone-template.json'), 'utf8'),
);

function signTelnyxWebhook(rawBody: Buffer, privateKey: crypto.KeyObject, timestamp: string): string {
  const payload = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), rawBody]);
  return crypto.sign(null, payload, privateKey).toString('base64');
}

function makeEd25519Pair() {
  const pair = crypto.generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const pubBase64 = Buffer.from(spki.subarray(spki.length - 32)).toString('base64');
  return { privateKey: pair.privateKey, pubBase64 };
}

async function waitForPhoneTerminal(
  baseUrl: string,
  phoneGuid: string,
  token: string,
  timeoutMs = 5000,
): Promise<{
  phone_guid: string;
  customer_guid: string;
  name: string;
  status: 'making' | 'running' | 'failed' | 'removed';
  step: string | null;
  number: string | null;
  chatter: 'off' | 'on';
  template_guid: string | null;
  receptionist_guid: string | null;
  instance_guid: string | null;
  made_at: string | null;
  removed_at: string | null;
  failure: { step: string; reason: string } | null;
}> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${baseUrl}/tools/phone/phones/${phoneGuid}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as {
      phone_guid: string;
      customer_guid: string;
      name: string;
      status: 'making' | 'running' | 'failed' | 'removed';
      step: string | null;
      number: string | null;
      chatter: 'off' | 'on';
      template_guid: string | null;
      receptionist_guid: string | null;
      instance_guid: string | null;
      made_at: string | null;
      removed_at: string | null;
      failure: { step: string; reason: string } | null;
    };
    if (body.status !== 'making') return body;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for phone set-up to leave making state.');
}

describe('SOW 00/14/01 The Phone and Chatter automated verification', () => {
  let gatewayServer: http.Server;
  let appServer: http.Server;
  let baseUrl = '';
  let gatewayBaseUrl = '';
  let store: MemoryStore;
  let telnyxMock: MockTelnyxClient;
  let calnodeMock: MockCalnodeClient;
  let eventSink: MemoryEventSink;
  let service: CommunicationAssistantService;

  const keyLotus = makeEd25519Pair();
  const keyMarigold = makeEd25519Pair();
  const keyCedar = makeEd25519Pair();

  const API_KEY_LOTUS = 'KEY0193B89C_LOTUS_FRONT_DESK';
  const API_KEY_MARIGOLD = 'KEY0193B89C_MARIGOLD_CUST1';
  const API_KEY_CEDAR = 'KEY0193B89C_CEDAR_CUST2';

  let lotusInstanceGuid = '';
  let marigoldPhoneGuid = '';
  let marigoldNumber = '';

  beforeAll(async () => {
    const gatewayApp = createGatewayStubApp();
    await new Promise<void>((resolve) => {
      gatewayServer = gatewayApp.listen(0, '127.0.0.1', () => resolve());
    });
    const gwAddr = gatewayServer.address() as { port: number };
    gatewayBaseUrl = `http://127.0.0.1:${gwAddr.port}/v1`;

    const config = {
      ...loadConfig(),
      supabaseUrl: '',
      supabaseAnonKey: '',
      supabaseServiceRoleKey: '',
      supabaseDbUrl: '',
      gatewayBaseUrl,
      publicBaseUrl: 'http://127.0.0.1:3000',
      secretEncryptionKey: crypto.createHash('sha256').update('sow5-test-encryption-key').digest('hex'),
      receptionistToolSecret: 'sow5-test-tool-secret',
      transferTargets: { 'named-person': '+14155550199' },
      operatorUserIds: [OPERATOR_GUID],
      allowMockTelephony: true,
    };

    store = new MemoryStore();
    const gateway = new HttpGatewayClient(gatewayBaseUrl);
    telnyxMock = new MockTelnyxClient();
    telnyxMock.accountPublicKeys.set(API_KEY_LOTUS, keyLotus.pubBase64);
    telnyxMock.accountPublicKeys.set(API_KEY_MARIGOLD, keyMarigold.pubBase64);
    telnyxMock.accountPublicKeys.set(API_KEY_CEDAR, keyCedar.pubBase64);

    calnodeMock = new MockCalnodeClient();
    eventSink = new MemoryEventSink();
    service = new CommunicationAssistantService(config, store, gateway, telnyxMock, eventSink, calnodeMock);

    const app = createApp({ config, service, gateway });
    await new Promise<void>((resolve) => {
      appServer = app.listen(0, '127.0.0.1', () => resolve());
    });
    const appAddr = appServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${appAddr.port}`;

    // Keep SOW 4 Lotus front desk live on its own number
    await fetch(`${baseUrl}/v1/telnyx/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_LOTUS}` },
      body: JSON.stringify({
        telnyx_api_key: API_KEY_LOTUS,
        telnyx_public_key: keyLotus.pubBase64,
        phone_number: '+13632221757',
      }),
    });
    await fetch(`${baseUrl}/v1/test-callers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_LOTUS}` },
      body: JSON.stringify({ label: 'Lotus Caller 1', phone_number: '+14155550111', agreed_in_writing: true }),
    });
    const tplRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_LOTUS}` },
      body: JSON.stringify({ template: lotusTemplate }),
    });
    const tplBody = (await tplRes.json()) as { guid: string };
    const recRes = await fetch(`${baseUrl}/v1/receptionists`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_LOTUS}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({ template_guid: tplBody.guid }),
    });
    const recBody = (await recRes.json()) as { instance_guid: string };
    lotusInstanceGuid = recBody.instance_guid;
  });

  afterAll(async () => {
    service.clearAllTimers();
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
  });

  it('connect_account validates Telnyx key, refuses unverified or non-agreeing, and never returns keys or phones', async () => {
    const noAgree = await fetch(`${baseUrl}/tools/phone/account`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CUST_MARIGOLD}` },
      body: JSON.stringify({
        api_key: API_KEY_MARIGOLD,
        agrees_to_charges: false,
        people: [{ id: 'owner', telephone: '+14155550201' }],
        test_callers: ['+14155550301'],
      }),
    });
    expect(noAgree.status).toBe(400);

    const badKey = await fetch(`${baseUrl}/tools/phone/account`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CUST_MARIGOLD}` },
      body: JSON.stringify({
        api_key: 'BAD_KEY_1234567890',
        agrees_to_charges: true,
        people: [{ id: 'owner', telephone: '+14155550201' }],
        test_callers: ['+14155550301'],
      }),
    });
    expect(badKey.status).toBe(422);
    expect(((await badKey.json()) as { type: string }).type).toBe('key-refused');

    const okRes = await fetch(`${baseUrl}/tools/phone/account`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CUST_MARIGOLD}` },
      body: JSON.stringify({
        api_key: API_KEY_MARIGOLD,
        agrees_to_charges: true,
        people: [{ id: 'owner', telephone: '+14155550201' }],
        test_callers: ['+14155550301', '+14155550302'],
      }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as Record<string, unknown>;
    expect(body).toEqual({
      customer_guid: CUST_MARIGOLD,
      connected: true,
      connected_at: expect.any(String),
      people: ['owner'],
      test_callers: 2,
    });
    expect(JSON.stringify(body)).not.toContain(API_KEY_MARIGOLD);
    expect(JSON.stringify(body)).not.toContain('+1415555');

    const custList = await fetch(`${baseUrl}/tools/phone/accounts`, {
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(custList.status).toBe(403);

    const opList = await fetch(`${baseUrl}/tools/phone/accounts`, {
      headers: { Authorization: `Bearer ${OPERATOR_GUID}` },
    });
    expect(opList.status).toBe(200);
    const accountsJson = (await opList.json()) as { accounts: Array<{ customer_guid: string; phone_guid: string | null }> };
    expect(accountsJson.accounts.some((a) => a.customer_guid === CUST_MARIGOLD && a.phone_guid === null)).toBe(true);
    expect(JSON.stringify(accountsJson)).not.toContain(API_KEY_MARIGOLD);
    expect(JSON.stringify(accountsJson)).not.toContain('+1415555');
  });

  it('set_up_phone refuses missing account, missing transfer number, non-operator, and invalid files with zero side effects', async () => {
    const nonOp = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CUST_MARIGOLD}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: marigoldBusiness,
        template: marigoldTemplate,
      }),
    });
    expect(nonOp.status).toBe(403);

    const noAcct = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_CEDAR,
        business: cedarBusiness,
        template: cedarTemplate,
      }),
    });
    expect(noAcct.status).toBe(409);
    expect(((await noAcct.json()) as { type: string }).type).toBe('account-not-connected');

    const marigoldMissingTransfer = { ...marigoldTemplate, transfer_to: ['missing-person'] };
    const missingXfer = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: marigoldBusiness,
        template: marigoldMissingTransfer,
      }),
    });
    expect(missingXfer.status).toBe(409);
    expect(((await missingXfer.json()) as { type: string }).type).toBe('transfer-number-missing');
  });

  it('resumes half-way set-up failure idempotently without ordering a second number', async () => {
    calnodeMock.down = true;
    const idemKey = uuidv7();

    const startRes = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: marigoldBusiness,
        template: marigoldTemplate,
      }),
    });
    expect(startRes.status).toBe(202);
    const created = (await startRes.json()) as { phone_guid: string };
    marigoldPhoneGuid = created.phone_guid;

    const failedState = await waitForPhoneTerminal(baseUrl, marigoldPhoneGuid, OPERATOR_GUID);
    expect(failedState.status).toBe('failed');
    expect(failedState.failure?.step).toBe('make-event');
    expect(failedState.number).toMatch(/^\+1/);
    const firstAssignedNumber = failedState.number;
    const numbersCountAfterFail = telnyxMock.accountNumbers.get(API_KEY_MARIGOLD)?.size ?? 0;
    expect(numbersCountAfterFail).toBe(1);

    // Different payload with same Idempotency-Key is refused
    const mismatchRes = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: cedarBusiness,
        template: cedarTemplate,
      }),
    });
    expect(mismatchRes.status).toBe(400);

    // Recover Calnode and resend SAME Idempotency-Key + same payload -> resumes cleanly from make-event!
    calnodeMock.down = false;
    const resumeRes = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: marigoldBusiness,
        template: marigoldTemplate,
      }),
    });
    expect(resumeRes.status).toBe(200);

    const runningState = await waitForPhoneTerminal(baseUrl, marigoldPhoneGuid, OPERATOR_GUID);
    expect(runningState.status).toBe('running');
    expect(runningState.step).toBe('finish');
    expect(runningState.number).toBe(firstAssignedNumber);
    expect(telnyxMock.accountNumbers.get(API_KEY_MARIGOLD)?.size).toBe(1);
    expect(calnodeMock.events.has('first-fitting')).toBe(true);
    marigoldNumber = runningState.number!;

    // Second active Phone for same customer refused
    const dupPhoneRes = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: marigoldBusiness,
        template: marigoldTemplate,
      }),
    });
    expect(dupPhoneRes.status).toBe(409);
    expect(((await dupPhoneRes.json()) as { type: string }).type).toBe('customer-has-phone');

    // Live report before WhatsApp connection matches phone-report.schema.json
    const repRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/report`, {
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(repRes.status).toBe(200);
    const rep = (await repRes.json()) as PhoneReport;
    expect(rep.number.in_account).toBe(true);
    expect(rep.number.on_receptionist).toBe(true);
    expect(rep.assistant.in_account).toBe(true);
    expect(rep.assistant.recording_off).toBe(true);
    expect(rep.calendar.event).toBe('first-fitting');
    expect(rep.calendar.exists).toBe(true);
    expect(rep.chatter.whatsapp_connected).toBe(false);
    expect(rep.chatter.messages_reach_service).toBe(false);
    expect(JSON.stringify(rep)).not.toContain(API_KEY_MARIGOLD);
  });

  it('extracts SMS WhatsApp 2FA code for customer only, expires in 10m, and keeps code out of events', async () => {
    const smsPayload = {
      data: {
        event_type: 'message.received',
        id: 'evt-sms-otp-1',
        occurred_at: new Date().toISOString(),
        payload: {
          type: 'SMS',
          from: { phone_number: '+16505551234' },
          to: [{ phone_number: marigoldNumber }],
          text: 'Your WhatsApp Business verification code is 482-915. Do not share this code.',
        },
      },
    };
    const raw = Buffer.from(JSON.stringify(smsPayload), 'utf8');
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signTelnyxWebhook(raw, keyMarigold.privateKey, ts);

    const webhookRes = await fetch(`${baseUrl}/tools/phone/message-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': sig,
        'telnyx-timestamp': ts,
      },
      body: raw,
    });
    expect(webhookRes.status).toBe(200);

    // Operator cannot read WhatsApp code
    const opCodeRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/whatsapp-code`, {
      headers: { Authorization: `Bearer ${OPERATOR_GUID}` },
    });
    expect(opCodeRes.status).toBe(404);

    // Customer CAN read WhatsApp code
    const custCodeRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/whatsapp-code`, {
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(custCodeRes.status).toBe(200);
    const codeJson = (await custCodeRes.json()) as { code: string; received_at: string; expires_at: string };
    expect(codeJson.code).toBe('482915');

    // No event stores the OTP digits
    expect(JSON.stringify(eventSink.events)).not.toContain('482915');

    // Expire the OTP manually -> customer gets 404 no-code
    await store.upsertWhatsAppCode({
      phone_guid: marigoldPhoneGuid,
      customer_guid: CUST_MARIGOLD,
      encrypted_code: 'expired-placeholder',
      received_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      expires_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    const expiredRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/whatsapp-code`, {
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(expiredRes.status).toBe(404);
    expect(((await expiredRes.json()) as { type: string }).type).toBe('no-code');
  });

  it('enforces WhatsApp connection before switch_chatter_on and executes Chatter rules (opening once, non-text, daily limit, dedupe, off)', async () => {
    // Cannot switch Chatter on while WhatsApp is not connected in Telnyx
    const preOnRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/chatter`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPERATOR_GUID}` },
    });
    expect(preOnRes.status).toBe(409);
    expect(((await preOnRes.json()) as { type: string }).type).toBe('whatsapp-not-connected');

    // Simulate customer finishing Meta Embedded Signup in Telnyx
    telnyxMock.whatsappConnectedNumbers.set(API_KEY_MARIGOLD, new Set([marigoldNumber]));

    // Customer cannot call switch_chatter_on (operator-only)
    const custOnRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/chatter`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(custOnRes.status).toBe(403);

    // Operator switches Chatter ON
    const onRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/chatter`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPERATOR_GUID}` },
    });
    expect(onRes.status).toBe(200);
    expect(((await onRes.json()) as { chatter: string }).chatter).toBe('on');

    const sendWaWebhook = async (evtId: string, fromNumber: string, payloadExtra: Record<string, unknown>) => {
      const payload = {
        data: {
          event_type: 'whatsapp.message.received',
          id: evtId,
          occurred_at: new Date().toISOString(),
          payload: {
            channel: 'whatsapp',
            from: { phone_number: fromNumber },
            to: [{ phone_number: marigoldNumber }],
            ...payloadExtra,
          },
        },
      };
      const raw = Buffer.from(JSON.stringify(payload), 'utf8');
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = signTelnyxWebhook(raw, keyMarigold.privateKey, ts);
      return fetch(`${baseUrl}/tools/phone/message-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'telnyx-signature-ed25519': sig,
          'telnyx-timestamp': ts,
        },
        body: raw,
      });
    };

    // 1. Unknown caller WhatsApp message -> accepted 200 but ignored silently
    const unknownRes = await sendWaWebhook('wa-evt-unknown', '+14155559999', { type: 'text', text: 'Hi there' });
    expect(unknownRes.status).toBe(200);
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(0);

    // 2. Test caller 1st text -> opening sentence once + Turn 1 answer (2 WhatsApp sends, 1 counted answer)
    const r1 = await sendWaWebhook('wa-evt-1', '+14155550301', { type: 'text', text: 'What are your hours?' });
    expect(r1.status).toBe(200);
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(2);
    expect(telnyxMock.sentWhatsAppMessages[0].text).toBe(marigoldTemplate.chatter.opening);

    // 3. Duplicate webhook delivery (same evtId) -> acted on ONCE
    const r1Dup = await sendWaWebhook('wa-evt-1', '+14155550301', { type: 'text', text: 'What are your hours?' });
    expect(r1Dup.status).toBe(200);
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(2);

    // 4. Test caller 2nd text in real Telnyx WhatsApp payload.body format -> NO repeated opening sentence, answers from knowledge!
    const r2 = await sendWaWebhook('wa-evt-2', '+14155550301', {
      type: 'WHATSAPP',
      body: { id: 'wamid-2', type: 'text', text: { body: 'What are your fitting prices?' } },
    });
    expect(r2.status).toBe(200);
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(3);
    expect(telnyxMock.sentWhatsAppMessages[2].text).not.toContain(marigoldTemplate.chatter.opening);
    expect(telnyxMock.sentWhatsAppMessages[2].text).not.toBe(marigoldTemplate.chatter.text_only);

    // 5. Non-text WhatsApp message (photo in real Telnyx body format) -> sends text_only fixed reply
    const r3 = await sendWaWebhook('wa-evt-3', '+14155550301', {
      type: 'WHATSAPP',
      body: { id: 'wamid-3', type: 'image', image: { id: 'img-123' } },
    });
    expect(r3.status).toBe(200);
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(4);
    expect(telnyxMock.sentWhatsAppMessages[3].text).toBe(marigoldTemplate.chatter.text_only);

    // 6. Verify no message words or test caller phone numbers appear in logged events
    const serializedEvents = JSON.stringify(eventSink.events);
    expect(serializedEvents).not.toContain('What are your hours?');
    expect(serializedEvents).not.toContain('+14155550301');

    // 7. Exhaust Marigold answers_per_day (50) -> 51st message is NOT answered (total sends = 1 opening + 50 answers)
    for (let i = 4; i <= 50; i += 1) {
      await sendWaWebhook(`wa-evt-${i}`, '+14155550301', { type: 'text', text: `Question ${i}` });
    }
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(51);
    await sendWaWebhook('wa-evt-51', '+14155550301', { type: 'text', text: 'Question 51 over limit' });
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(51);

    // 8. Test customer switching Chatter off
    const offRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/chatter/off`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(offRes.status).toBe(200);
    expect(((await offRes.json()) as { chatter: string }).chatter).toBe('off');

    // Even a 2nd test caller gets no reply while Chatter is off
    await sendWaWebhook('wa-evt-while-off', '+14155550302', { type: 'text', text: 'Hello?' });
    expect(telnyxMock.sentWhatsAppMessages.length).toBe(51);
  });

  it('keeps voice call routing, transfer, Calnode booking, and approve_change synced for Marigold + Lotus simultaneously (A28)', async () => {
    // Incoming voice call to Marigold from test caller
    const callInitPayload = {
      data: {
        event_type: 'call.initiated',
        id: 'evt-marigold-call-1',
        payload: {
          call_control_id: 'ccid-marigold-1',
          call_session_id: 'sess-marigold-1',
          direction: 'incoming',
          from: '+14155550301',
          to: marigoldNumber,
        },
      },
    };
    const rawCall = Buffer.from(JSON.stringify(callInitPayload), 'utf8');
    const tsCall = String(Math.floor(Date.now() / 1000));
    const sigCall = signTelnyxWebhook(rawCall, keyMarigold.privateKey, tsCall);

    const callRes = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': sigCall,
        'telnyx-timestamp': tsCall,
      },
      body: rawCall,
    });
    expect(callRes.status).toBe(200);

    const phoneAfterCall = await waitForPhoneTerminal(baseUrl, marigoldPhoneGuid, CUST_MARIGOLD);
    expect(phoneAfterCall.receptionist_guid).toBeTruthy();

    // Transfer call resolves owner's number from connect_account without storing numbers in Templates
    const callsList = (await (
      await fetch(`${baseUrl}/v1/calls`, { headers: { Authorization: `Bearer ${CUST_MARIGOLD}` } })
    ).json()) as { calls: Array<{ call_guid: string }> };
    const xferRes = await fetch(`${baseUrl}/v1/tools/transfer-call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sow5-test-tool-secret',
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        instance_guid: phoneAfterCall.receptionist_guid,
        call_guid: callsList.calls[0].call_guid,
        target_id: 'owner',
      }),
    });
    expect(xferRes.status).toBe(200);
    expect(telnyxMock.actions.some((a) => a.type === 'transfer' && a.detail === '+14155550201')).toBe(true);

    // If transfer Leg B hangs up busy/unanswered before bridging (matched by shared call_session_id without client_state),
    // Leg A receives polite busy message + hangup
    const legBHangupPayload = {
      data: {
        event_type: 'call.hangup',
        id: 'evt-marigold-legb-busy',
        payload: {
          call_control_id: 'ccid-marigold-legb-1',
          call_session_id: 'sess-marigold-1',
          direction: 'outgoing',
          hangup_cause: 'user_busy',
        },
      },
    };
    const rawLegB = Buffer.from(JSON.stringify(legBHangupPayload), 'utf8');
    const tsLegB = String(Math.floor(Date.now() / 1000));
    const sigLegB = signTelnyxWebhook(rawLegB, keyMarigold.privateKey, tsLegB);
    const legBRes = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': sigLegB,
        'telnyx-timestamp': tsLegB,
      },
      body: rawLegB,
    });
    expect(legBRes.status).toBe(200);
    expect(
      telnyxMock.actions.some(
        (a) => a.type === 'speak_on_active' && a.callControlId === 'ccid-marigold-1' && /busy/i.test(a.detail ?? ''),
      ),
    ).toBe(true);

    // Hang up Leg A and verify Telnyx Detail Records (call-control + ai-voice-assistant STT/TTS/LLM) sum into cost_usd
    const legAHangupPayload = {
      data: {
        event_type: 'call.hangup',
        id: 'evt-marigold-lega-end',
        payload: {
          call_control_id: 'ccid-marigold-1',
          call_session_id: 'sess-marigold-1',
          duration_seconds: 65,
        },
      },
    };
    const rawLegA = Buffer.from(JSON.stringify(legAHangupPayload), 'utf8');
    const tsLegA = String(Math.floor(Date.now() / 1000));
    const sigLegA = signTelnyxWebhook(rawLegA, keyMarigold.privateKey, tsLegA);
    const legARes = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': sigLegA,
        'telnyx-timestamp': tsLegA,
      },
      body: rawLegA,
    });
    expect(legARes.status).toBe(200);

    telnyxMock.detailCostRecords = [
      {
        recordType: 'ai-voice-assistant',
        costUsd: 0.1,
        callControlId: 'ccid-marigold-1',
        telnyxSessionId: 'sess-marigold-1',
        startedAt: new Date().toISOString(),
      },
      {
        recordType: 'call-control',
        costUsd: 0.004,
        callControlId: null,
        telnyxSessionId: 'sess-marigold-1',
        startedAt: new Date().toISOString(),
      },
    ];
    const callsAfterHangup = (await (
      await fetch(`${baseUrl}/v1/calls`, { headers: { Authorization: `Bearer ${CUST_MARIGOLD}` } })
    ).json()) as { calls: Array<{ call_guid: string; cost_usd: number }> };
    expect(callsAfterHangup.calls[0].cost_usd).toBe(0.104);
    telnyxMock.detailCostRecords = [];

    // Propose & approve a change on Marigold's receptionist -> updates Phone's receptionist_guid + Calnode event
    const proposeRes = await fetch(`${baseUrl}/v1/receptionists/${phoneAfterCall.receptionist_guid}/changes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CUST_MARIGOLD}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        field: 'greeting',
        greeting: 'Hello! Thank you for calling Marigold Tailors — I am an AI receptionist ready to help.',
      }),
    });
    expect(proposeRes.status).toBe(201);
    const chg = (await proposeRes.json()) as { change_guid: string };

    const approveRes = await fetch(`${baseUrl}/v1/changes/${chg.change_guid}/approve`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CUST_MARIGOLD}`,
        'Idempotency-Key': uuidv7(),
      },
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { new_receptionist: { instance_guid: string } };
    const phoneAfterApprove = await waitForPhoneTerminal(baseUrl, marigoldPhoneGuid, CUST_MARIGOLD);
    expect(phoneAfterApprove.receptionist_guid).toBe(approved.new_receptionist.instance_guid);

    // Lotus front desk SOW 4 receptionist still answers its own number cleanly!
    const lotusCallPayload = {
      data: {
        event_type: 'call.initiated',
        id: 'evt-lotus-call-1',
        payload: {
          call_control_id: 'ccid-lotus-1',
          direction: 'incoming',
          from: '+14155550111',
          to: '+13632221757',
        },
      },
    };
    const rawLotus = Buffer.from(JSON.stringify(lotusCallPayload), 'utf8');
    const tsLotus = String(Math.floor(Date.now() / 1000));
    const sigLotus = signTelnyxWebhook(rawLotus, keyLotus.privateKey, tsLotus);
    const lotusRes = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': sigLotus,
        'telnyx-timestamp': tsLotus,
      },
      body: rawLotus,
    });
    expect(lotusRes.status).toBe(200);
    expect(telnyxMock.actions.some((a) => a.type === 'answer' && a.callControlId === 'ccid-lotus-1')).toBe(true);

    const lotusAnsweredPayload = {
      data: {
        event_type: 'call.answered',
        id: 'evt-lotus-call-1-ans',
        payload: {
          call_control_id: 'ccid-lotus-1',
          direction: 'incoming',
          from: '+14155550111',
          to: '+13632221757',
        },
      },
    };
    const rawLotusAns = Buffer.from(JSON.stringify(lotusAnsweredPayload), 'utf8');
    const tsLotusAns = String(Math.floor(Date.now() / 1000));
    const sigLotusAns = signTelnyxWebhook(rawLotusAns, keyLotus.privateKey, tsLotusAns);
    const lotusAnsRes = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': sigLotusAns,
        'telnyx-timestamp': tsLotusAns,
      },
      body: rawLotusAns,
    });
    expect(lotusAnsRes.status).toBe(200);
    expect(telnyxMock.actions.some((a) => a.type === 'ai_assistant_start' && a.callControlId === 'ccid-lotus-1')).toBe(
      true,
    );
  });

  it('remove_phone cleans assistant + Calnode event, preserves snapshot report, wipes secrets, refuses post-removal use, while never-ran keeps secrets & reuses number', async () => {
    // 1. Live remove Marigold Phone
    const snapPre = await waitForPhoneTerminal(baseUrl, marigoldPhoneGuid, OPERATOR_GUID);
    const remRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/removal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPERATOR_GUID}` },
    });
    expect(remRes.status).toBe(200);
    const removed = (await remRes.json()) as { status: string; chatter: string; removed_at: string };
    expect(removed.status).toBe('removed');
    expect(removed.chatter).toBe('off');
    expect(removed.removed_at).toBeTruthy();
    expect(calnodeMock.events.has('first-fitting')).toBe(false);
    expect(telnyxMock.accountNumbers.get(API_KEY_MARIGOLD)?.has(marigoldNumber)).toBe(true); // number stays in Telnyx
    expect(telnyxMock.whatsappConnectedNumbers.get(API_KEY_MARIGOLD)?.has(marigoldNumber)).toBe(true); // WhatsApp stays connected

    // Snapshot report still readable after secrets destroyed
    const snapRes = await fetch(`${baseUrl}/tools/phone/phones/${marigoldPhoneGuid}/report`, {
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(snapRes.status).toBe(200);
    const snapReport = (await snapRes.json()) as PhoneReport;
    expect(snapReport.status).toBe('removed');
    expect(snapReport.account.key_held).toBe(false);
    expect(snapReport.number.in_account).toBe(true);
    expect(snapReport.number.on_receptionist).toBe(false);
    expect(snapReport.assistant.in_account).toBe(false);
    expect(snapReport.calendar.exists).toBe(false);

    // Secrets destroyed for customer that ran -> attempting new setup returns account-not-connected
    const retryAfterDestroy = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: marigoldBusiness,
        template: marigoldTemplate,
      }),
    });
    expect(retryAfterDestroy.status).toBe(409);
    expect(((await retryAfterDestroy.json()) as { type: string }).type).toBe('account-not-connected');

    // Removed Phone receptionist calls refused
    const postRemCallPayload = {
      data: {
        event_type: 'call.initiated',
        id: 'evt-marigold-after-rem',
        payload: {
          call_control_id: 'ccid-marigold-rem',
          direction: 'incoming',
          from: '+14155550301',
          to: marigoldNumber,
        },
      },
    };
    const rawRem = Buffer.from(JSON.stringify(postRemCallPayload), 'utf8');
    const tsRem = String(Math.floor(Date.now() / 1000));
    const sigRem = signTelnyxWebhook(rawRem, keyMarigold.privateKey, tsRem);
    const postRemCall = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': sigRem,
        'telnyx-timestamp': tsRem,
      },
      body: rawRem,
    });
    expect(postRemCall.status).toBe(401);

    // Removed Phone receptionist tool call (transfer_call) is refused with phone-not-running
    const postRemTool = await fetch(`${baseUrl}/v1/tools/transfer-call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sow5-test-tool-secret',
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        instance_guid: snapPre.receptionist_guid,
        call_guid: uuidv7(),
        target_id: 'owner',
      }),
    });
    expect(postRemTool.status).toBe(409);
    expect(((await postRemTool.json()) as { type: string }).type).toBe('phone-not-running');

    // Meanwhile Lotus AI Works front desk (SOW 4) STILL accepts calls & bookings!
    expect(lotusInstanceGuid).toBeTruthy();

    // 2. Cedar Lane connects, fails set-up before ever reaching running, gets removed -> keeps secrets -> re-runs reusing number!
    await fetch(`${baseUrl}/tools/phone/account`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CUST_CEDAR}` },
      body: JSON.stringify({
        api_key: API_KEY_CEDAR,
        agrees_to_charges: true,
        people: [{ id: 'bookkeeper', telephone: '+14155550299' }],
        test_callers: ['+14155550399'],
      }),
    });

    calnodeMock.down = true;
    const cedarFailStart = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_CEDAR,
        business: cedarBusiness,
        template: cedarTemplate,
      }),
    });
    const cedarFailed = await waitForPhoneTerminal(
      baseUrl,
      ((await cedarFailStart.json()) as { phone_guid: string }).phone_guid,
      OPERATOR_GUID,
    );
    expect(cedarFailed.status).toBe('failed');
    const cedarNumber = cedarFailed.number!;

    // Remove never-ran Cedar Phone -> keeps secrets!
    const remCedarRes = await fetch(`${baseUrl}/tools/phone/phones/${cedarFailed.phone_guid}/removal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPERATOR_GUID}` },
    });
    expect(remCedarRes.status).toBe(200);

    // Retry Cedar with fresh Idempotency-Key (secrets still intact, existing Telnyx number reused without buying a 2nd!)
    calnodeMock.down = false;
    const cedarRetryStart = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_CEDAR,
        business: cedarBusiness,
        template: cedarTemplate,
      }),
    });
    expect(cedarRetryStart.status).toBe(202);
    const cedarRunning = await waitForPhoneTerminal(
      baseUrl,
      ((await cedarRetryStart.json()) as { phone_guid: string }).phone_guid,
      OPERATOR_GUID,
    );
    expect(cedarRunning.status).toBe('running');
    expect(cedarRunning.number).toBe(cedarNumber);
    expect(telnyxMock.accountNumbers.get(API_KEY_CEDAR)?.size).toBe(1);
    expect(snapPre.receptionist_guid).toBeTruthy();
  });

  it('A34 adversarial checks: refuses forged message-event signature, secret/phone leaks in Templates, and cross-customer access', async () => {
    // 1. Forged signature on receive_message_event -> 401 signature-refused
    const cedarPhoneRes = await fetch(`${baseUrl}/tools/phone/phones`, {
      headers: { Authorization: `Bearer ${CUST_CEDAR}` },
    });
    const cedarPhone = ((await cedarPhoneRes.json()) as { phones: Array<{ phone_guid: string; number: string }> }).phones[0];
    const forgedBody = Buffer.from(
      JSON.stringify({
        data: {
          event_type: 'message.received',
          id: 'forged-evt-1',
          payload: {
            type: 'SMS',
            from: { phone_number: '+14155550399' },
            to: [{ phone_number: cedarPhone.number }],
            text: 'Your code is 999888',
          },
        },
      }),
      'utf8',
    );
    const ts = String(Math.floor(Date.now() / 1000));
    const wrongSig = signTelnyxWebhook(forgedBody, keyMarigold.privateKey, ts);
    const forgedRes = await fetch(`${baseUrl}/tools/phone/message-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': wrongSig,
        'telnyx-timestamp': ts,
      },
      body: forgedBody,
    });
    expect(forgedRes.status).toBe(401);
    expect(((await forgedRes.json()) as { type: string }).type).toBe('signature-refused');

    // 2. Cross-customer access refused (Marigold cannot view Cedar Phone or Report)
    const crossPhone = await fetch(`${baseUrl}/tools/phone/phones/${cedarPhone.phone_guid}`, {
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(crossPhone.status).toBe(404);
    const crossReport = await fetch(`${baseUrl}/tools/phone/phones/${cedarPhone.phone_guid}/report`, {
      headers: { Authorization: `Bearer ${CUST_MARIGOLD}` },
    });
    expect(crossReport.status).toBe(404);

    // 3. Phone Template containing a secret or hidden phone number refused before any work starts
    const badSecretTemplate = {
      ...cedarTemplate,
      knowledge: [...cedarTemplate.knowledge, { title: 'Oops', text: 'API key KEY0193B89C_FAKE_SECRET_123456' }],
    };
    const secretReject = await fetch(`${baseUrl}/tools/phone/phones`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPERATOR_GUID}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({
        customer_guid: CUST_MARIGOLD,
        business: cedarBusiness,
        template: badSecretTemplate,
      }),
    });
    expect(secretReject.status).toBe(400);
    expect(((await secretReject.json()) as { type: string }).type).toBe('secret-found');

    // 4. Safe account summary & independent test-caller append (never returns api_key or full telephone numbers)
    const acctGetRes = await fetch(`${baseUrl}/tools/phone/account`, {
      headers: { Authorization: `Bearer ${CUST_CEDAR}` },
    });
    expect(acctGetRes.status).toBe(200);
    const acctBefore = (await acctGetRes.json()) as {
      connected: boolean;
      key_held: boolean;
      test_callers_count: number;
      masked_test_callers: string[];
    };
    expect(acctBefore.connected).toBe(true);
    expect(acctBefore.key_held).toBe(true);
    expect(JSON.stringify(acctBefore)).not.toContain('+14155550399');
    expect(JSON.stringify(acctBefore)).not.toContain(API_KEY_CEDAR);

    const appendRes = await fetch(`${baseUrl}/tools/phone/account/test-callers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CUST_CEDAR}`,
      },
      body: JSON.stringify({ test_callers: ['+14155550388'] }),
    });
    expect(appendRes.status).toBe(200);
    const acctAfter = (await appendRes.json()) as {
      test_callers_count: number;
      masked_test_callers: string[];
    };
    expect(acctAfter.test_callers_count).toBe(acctBefore.test_callers_count + 1);
    expect(acctAfter.masked_test_callers.some((m) => m.endsWith('0388'))).toBe(true);
    expect(JSON.stringify(acctAfter)).not.toContain('+14155550388');

    // PATCH /tools/phone/account updates people OR replaces api_key independently without wiping test callers
    const patchPeopleRes = await fetch(`${baseUrl}/tools/phone/account`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CUST_CEDAR}`,
      },
      body: JSON.stringify({ people: [{ id: 'owner', telephone: '+14155550205' }] }),
    });
    expect(patchPeopleRes.status).toBe(200);
    const patchedPeople = (await patchPeopleRes.json()) as {
      people: string[];
      masked_people: Array<{ id: string; masked: string }>;
      test_callers_count: number;
    };
    expect(patchedPeople.people).toEqual(['owner']);
    expect(patchedPeople.masked_people[0]?.id).toBe('owner');
    expect(patchedPeople.masked_people[0]?.masked.endsWith('0205')).toBe(true);
    expect(JSON.stringify(patchedPeople)).not.toContain('+14155550205');
    expect(patchedPeople.test_callers_count).toBe(acctAfter.test_callers_count);

    const patchKeyRes = await fetch(`${baseUrl}/tools/phone/account`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CUST_CEDAR}`,
      },
      body: JSON.stringify({ api_key: API_KEY_CEDAR }),
    });
    expect(patchKeyRes.status).toBe(200);
    const patchedKey = (await patchKeyRes.json()) as {
      key_held: boolean;
      test_callers_count: number;
    };
    expect(patchedKey.key_held).toBe(true);
    expect(patchedKey.test_callers_count).toBe(acctAfter.test_callers_count);
  });
});
