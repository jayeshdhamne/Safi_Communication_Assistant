// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import { v7 as uuidv7 } from 'uuid';
import { HttpCalnodeClient, type CalnodeClient } from './calnode.js';
import type { AppConfig } from './config.js';
import type { Store } from './db.js';
import { buildEvent, type EventSink } from './events.js';
import type { GatewayClient } from './gateway-client.js';
import {
  deriveReceptionistTemplate,
  greetingDisclosesAi,
  phoneTemplateSchema,
  receptionistTemplateSchema,
  validateBusinessDescriptionFile,
  validateConnectAccountBody,
  validatePhoneReportSchema,
  validatePhoneTemplateFile,
  validateReceptionistTemplate,
} from './schemas.js';
import {
  AppProblemError,
  assertNoPhoneNumbers,
  assertNoSecrets,
  decryptSecret,
  encryptSecret,
  extractWhatsAppVerificationCode,
  hashCanonicalJson,
  hashSenderPhone,
  normalizePhoneNumber,
  verifyTelnyxSignature,
} from './security.js';
import type { TelnyxClient, TelnyxDetailCostRecord } from './telnyx.js';
import type {
  AccountRecord,
  AccountSummary,
  BusinessDescription,
  CallRecord,
  ChangeRecord,
  KnowledgeItem,
  OutboundCallRequestRecord,
  PhoneRecord,
  PhoneReport,
  PhoneReportStep,
  PhoneSetupStep,
  PhoneTemplate,
  ReceptionistRecord,
  ReceptionistTemplate,
  StoredCallRecord,
  StoredPhoneAccount,
  StoredPhoneRecord,
  StoredReceptionist,
  TestCallerRecord,
  WhatsAppCode,
} from './types.js';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNLISTED_OR_LIMIT_SENTENCE = 'This line is currently being tested and cannot take your call right now. Goodbye.';

const SETUP_STEPS: PhoneSetupStep[] = [
  'check',
  'store-business',
  'register-template',
  'order-number',
  'create-receptionist',
  'assign-number',
  'make-event',
  'register-phone',
  'finish',
];

export interface CallerContext {
  userGuid: string;
  bearerToken: string;
  isOperator: boolean;
}

export function toPublicReceptionist(rec: StoredReceptionist): ReceptionistRecord {
  return {
    instance_guid: rec.instance_guid,
    template_guid: rec.template_guid,
    parent_template_guid: rec.parent_template_guid,
    owner_guid: rec.owner_guid,
    name: rec.name,
    telnyx_assistant_id: rec.telnyx_assistant_id,
    status: rec.status,
    active: rec.active,
    recording: 'off',
    created_at: rec.created_at,
  };
}

export function toPublicPhoneRecord(rec: StoredPhoneRecord, showNumber = true): PhoneRecord {
  return {
    phone_guid: rec.phone_guid,
    customer_guid: rec.customer_guid,
    name: rec.name,
    status: rec.status,
    step: rec.step,
    number: showNumber ? rec.number : null,
    chatter: rec.chatter,
    template_guid: rec.template_guid,
    receptionist_guid: rec.receptionist_guid,
    instance_guid: rec.instance_guid,
    made_at: rec.made_at,
    removed_at: rec.removed_at,
    failure: rec.failure,
  };
}

export class CommunicationAssistantService {
  private readonly activeMinuteTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeCostTimers = new Set<NodeJS.Timeout>();
  private readonly callGuidToSessionId = new Map<string, string>();
  private readonly bridgedTransferParents = new Set<string>();
  private readonly transferredParents = new Set<string>();
  private readonly sessionToParentCall = new Map<
    string,
    { parentCcid: string; callGuid: string; instanceGuid: string }
  >();
  private readonly inFlightApprovals = new Set<string>();
  private readonly activeSetupTasks = new Map<string, Promise<void>>();
  private readonly calnode: CalnodeClient;

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly gateway: GatewayClient,
    private readonly telnyx: TelnyxClient,
    private readonly events: EventSink,
    calnode?: CalnodeClient,
  ) {
    this.calnode =
      calnode ??
      new HttpCalnodeClient(
        config.calnodeUrl,
        config.calnodeApiKey,
        config.n8nCalendarWebhookUrl,
        config.n8nWebhookSecret,
      );
  }

  clearAllTimers(): void {
    for (const timer of this.activeMinuteTimers.values()) {
      clearTimeout(timer);
    }
    this.activeMinuteTimers.clear();
    for (const timer of this.activeCostTimers) {
      clearTimeout(timer);
    }
    this.activeCostTimers.clear();
  }

  async waitForPhoneSetup(phoneGuid: string): Promise<void> {
    const task = this.activeSetupTasks.get(phoneGuid);
    if (task) {
      await task;
    }
  }

  private assertGuid(value: string, fieldName: string): void {
    if (!GUID_RE.test(value)) {
      throw new AppProblemError('invalid-request', `${fieldName} must be a valid UUID.`, 400, [
        { path: `/${fieldName}`, message: 'Invalid UUID.' },
      ]);
    }
  }

  private async runIdempotent<T>(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
    fn: () => Promise<{ status: number; body: T }>,
  ): Promise<{ status: number; body: T; replayed: boolean }> {
    this.assertGuid(idempotencyKey, 'Idempotency-Key');
    const cached = await this.store.getIdempotent(ownerGuid, operation, idempotencyKey);
    if (cached) {
      return { status: 200, body: cached.body as T, replayed: true };
    }
    const result = await fn();
    await this.store.saveIdempotent(ownerGuid, operation, idempotencyKey, result.status, result.body);
    return { status: result.status, body: result.body, replayed: false };
  }

  // ===========================================================================
  // SOW 00/14/01: The Phone and Chatter Operations
  // ===========================================================================

  private maskPhoneNumber(e164: string): string {
    const clean = e164.trim();
    if (clean.length <= 6) return '••••';
    const prefix = clean.startsWith('+1') ? '+1' : clean.slice(0, 3);
    return `${prefix} ••••${clean.slice(-4)}`;
  }

  async getCustomerAccountSummary(customerGuid: string): Promise<{
    customer_guid: string;
    connected: boolean;
    key_held: boolean;
    connected_at: string | null;
    people: string[];
    masked_people: Array<{ id: string; masked: string }>;
    test_callers_count: number;
    masked_test_callers: string[];
  }> {
    const acct = await this.store.getPhoneAccount(customerGuid);
    if (!acct || !acct.key_held) {
      return {
        customer_guid: customerGuid,
        connected: false,
        key_held: false,
        connected_at: null,
        people: [],
        masked_people: [],
        test_callers_count: 0,
        masked_test_callers: [],
      };
    }

    let callers: string[] = [];
    if (acct.encrypted_test_callers_json) {
      try {
        callers = JSON.parse(decryptSecret(acct.encrypted_test_callers_json, this.config.secretEncryptionKey)) as string[];
      } catch {
        callers = [];
      }
    }

    let maskedPeople: Array<{ id: string; masked: string }> = [];
    if (acct.encrypted_people_json) {
      try {
        const peopleObj = JSON.parse(
          decryptSecret(acct.encrypted_people_json, this.config.secretEncryptionKey),
        ) as Record<string, string>;
        maskedPeople = Object.entries(peopleObj).map(([id, tel]) => ({
          id,
          masked: this.maskPhoneNumber(tel),
        }));
      } catch {
        maskedPeople = [];
      }
    }

    return {
      customer_guid: customerGuid,
      connected: true,
      key_held: true,
      connected_at: acct.connected_at,
      people: acct.people_ids,
      masked_people: maskedPeople,
      test_callers_count: callers.length || acct.test_callers_count,
      masked_test_callers: callers.map((c) => this.maskPhoneNumber(c)),
    };
  }

  async addAccountTestCallers(
    customerGuid: string,
    rawBody: unknown,
  ): Promise<ReturnType<CommunicationAssistantService['getCustomerAccountSummary']>> {
    const bodyObj = rawBody && typeof rawBody === 'object' ? (rawBody as { test_callers?: unknown }) : {};
    if (!Array.isArray(bodyObj.test_callers) || bodyObj.test_callers.length === 0) {
      throw new AppProblemError('invalid-request', 'Provide at least 1 test caller number in +E.164 format.', 400);
    }

    const incoming: string[] = [];
    for (const item of bodyObj.test_callers) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new AppProblemError('invalid-request', 'Each test caller must be a non-empty +E.164 phone number.', 400);
      }
      try {
        incoming.push(normalizePhoneNumber(item.trim()));
      } catch {
        throw new AppProblemError('invalid-request', `Invalid +E.164 phone number: ${item.trim()}`, 400);
      }
    }

    const acct = await this.store.getPhoneAccount(customerGuid);
    if (!acct || !acct.key_held || !acct.encrypted_api_key) {
      throw new AppProblemError(
        'account-not-connected',
        'Connect your Telnyx account before adding test callers.',
        409,
      );
    }

    let existing: string[] = [];
    if (acct.encrypted_test_callers_json) {
      try {
        existing = JSON.parse(decryptSecret(acct.encrypted_test_callers_json, this.config.secretEncryptionKey)) as string[];
      } catch {
        existing = [];
      }
    }

    const merged = Array.from(new Set([...existing, ...incoming]));
    if (merged.length > 20) {
      throw new AppProblemError('invalid-request', 'Maximum of 20 agreed test callers allowed.', 400);
    }

    await this.store.upsertPhoneAccount({
      ...acct,
      encrypted_test_callers_json: encryptSecret(JSON.stringify(merged), this.config.secretEncryptionKey),
      test_callers_count: merged.length,
      updated_at: new Date().toISOString(),
    });

    return this.getCustomerAccountSummary(customerGuid);
  }

  private parsePeopleList(
    rawPeople: unknown,
  ): { peopleMap: Record<string, string>; peopleIds: string[] } {
    if (!Array.isArray(rawPeople) || rawPeople.length > 5) {
      throw new AppProblemError('invalid-request', 'people must be an array of at most 5 entries.', 400);
    }
    const peopleMap: Record<string, string> = {};
    const peopleIds: string[] = [];
    const seen = new Set<string>();
    for (const item of rawPeople) {
      if (!item || typeof item !== 'object') {
        throw new AppProblemError('invalid-request', 'Each transfer person must have id and telephone.', 400);
      }
      const id = typeof (item as { id?: unknown }).id === 'string' ? (item as { id: string }).id.trim() : '';
      const rawTel =
        typeof (item as { telephone?: unknown }).telephone === 'string'
          ? (item as { telephone: string }).telephone.trim()
          : '';
      if (!id || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
        throw new AppProblemError(
          'invalid-request',
          'Transfer person id must be 1-32 lowercase letters, digits, _ or -.',
          400,
        );
      }
      if (seen.has(id)) {
        throw new AppProblemError('invalid-request', `Duplicate person id "${id}" in people.`, 400);
      }
      seen.add(id);
      try {
        peopleMap[id] = normalizePhoneNumber(rawTel);
      } catch {
        throw new AppProblemError('invalid-request', `Invalid +E.164 phone number for "${id}".`, 400);
      }
      peopleIds.push(id);
    }
    return { peopleMap, peopleIds };
  }

  async updateConnectedAccountSettings(
    customerGuid: string,
    rawBody: unknown,
  ): Promise<ReturnType<CommunicationAssistantService['getCustomerAccountSummary']>> {
    const acct = await this.store.getPhoneAccount(customerGuid);
    if (!acct || (!acct.key_held && !acct.connected_at)) {
      throw new AppProblemError('account-not-connected', 'Connect your Telnyx account first.', 409);
    }

    const body = rawBody && typeof rawBody === 'object' ? (rawBody as { api_key?: unknown; people?: unknown }) : {};
    const hasKey = typeof body.api_key === 'string' && body.api_key.trim().length > 0;
    const hasPeople = body.people !== undefined;
    if (!hasKey && !hasPeople) {
      throw new AppProblemError('invalid-request', 'Provide api_key or people to update.', 400);
    }

    let nextEncryptedApiKey = acct.encrypted_api_key;
    let nextEncryptedPublicKey = acct.encrypted_public_key;
    let nextKeyHeld = acct.key_held;

    if (hasKey) {
      const apiKey = (body.api_key as string).trim();
      let keyCheck: { valid: boolean; publicKey: string | null };
      try {
        keyCheck = await this.telnyx.verifyAccountKey(apiKey);
      } catch {
        keyCheck = { valid: false, publicKey: null };
      }
      if (!keyCheck.valid) {
        throw new AppProblemError('key-refused', 'Telnyx did not accept the API key. Nothing was stored.', 422);
      }
      nextEncryptedApiKey = encryptSecret(apiKey, this.config.secretEncryptionKey);
      nextEncryptedPublicKey = keyCheck.publicKey
        ? encryptSecret(keyCheck.publicKey, this.config.secretEncryptionKey)
        : null;
      nextKeyHeld = true;
    }

    let nextEncryptedPeopleJson = acct.encrypted_people_json;
    let nextPeopleIds = acct.people_ids;
    if (hasPeople) {
      if (!nextKeyHeld || !nextEncryptedApiKey) {
        throw new AppProblemError('account-not-connected', 'Telnyx API key must be connected first.', 409);
      }
      const parsedPeople = this.parsePeopleList(body.people);
      nextEncryptedPeopleJson = encryptSecret(
        JSON.stringify(parsedPeople.peopleMap),
        this.config.secretEncryptionKey,
      );
      nextPeopleIds = parsedPeople.peopleIds;
    }

    await this.store.upsertPhoneAccount({
      ...acct,
      encrypted_api_key: nextEncryptedApiKey,
      encrypted_public_key: nextEncryptedPublicKey,
      encrypted_people_json: nextEncryptedPeopleJson,
      people_ids: nextPeopleIds,
      key_held: nextKeyHeld,
      updated_at: new Date().toISOString(),
    });

    return this.getCustomerAccountSummary(customerGuid);
  }

  async connectAccount(customerGuid: string, rawBody: unknown): Promise<AccountRecord> {
    const parsed = validateConnectAccountBody(rawBody);
    const apiKey = parsed.api_key.trim();

    let keyCheck: { valid: boolean; publicKey: string | null };
    try {
      keyCheck = await this.telnyx.verifyAccountKey(apiKey);
    } catch {
      keyCheck = { valid: false, publicKey: null };
    }

    if (!keyCheck.valid) {
      await this.events.emit(
        buildEvent({
          name: 'account.connected',
          outcome: 'refused',
          actor_guid: customerGuid,
          data: {},
        }),
      );
      throw new AppProblemError('key-refused', 'Telnyx did not accept the API key. Nothing was stored.', 422);
    }

    const peopleMap: Record<string, string> = {};
    const peopleIds: string[] = [];
    for (const person of parsed.people) {
      peopleMap[person.id] = normalizePhoneNumber(person.telephone);
      peopleIds.push(person.id);
    }
    const testCallers = parsed.test_callers.map((t) => normalizePhoneNumber(t));
    const now = new Date().toISOString();

    await this.store.upsertPhoneAccount({
      customer_guid: customerGuid,
      encrypted_api_key: encryptSecret(apiKey, this.config.secretEncryptionKey),
      encrypted_public_key: keyCheck.publicKey
        ? encryptSecret(keyCheck.publicKey, this.config.secretEncryptionKey)
        : null,
      encrypted_people_json: encryptSecret(JSON.stringify(peopleMap), this.config.secretEncryptionKey),
      encrypted_test_callers_json: encryptSecret(JSON.stringify(testCallers), this.config.secretEncryptionKey),
      people_ids: peopleIds,
      test_callers_count: testCallers.length,
      key_held: true,
      connected_at: now,
      updated_at: now,
    });

    await this.events.emit(
      buildEvent({
        name: 'account.connected',
        outcome: 'ok',
        actor_guid: customerGuid,
        data: {},
      }),
    );

    return {
      customer_guid: customerGuid,
      connected: true,
      connected_at: now,
      people: peopleIds,
      test_callers: testCallers.length,
    };
  }

  async listAccounts(caller: CallerContext): Promise<{ accounts: AccountSummary[] }> {
    if (!caller.isOperator) {
      throw new AppProblemError('not-allowed', 'Only an operator may list connected accounts.', 403);
    }
    const connected = await this.store.listConnectedPhoneAccounts();
    const summaries: AccountSummary[] = [];
    for (const acct of connected) {
      const activePhone = await this.store.findActivePhoneByCustomer(acct.customer_guid);
      summaries.push({
        customer_guid: acct.customer_guid,
        connected_at: acct.connected_at,
        phone_guid: activePhone?.phone_guid ?? null,
      });
    }
    return { accounts: summaries };
  }

  async setUpPhone(params: {
    caller: CallerContext;
    idempotencyKey: string | undefined;
    body: unknown;
  }): Promise<{ status: number; body: PhoneRecord }> {
    if (!params.caller.isOperator) {
      throw new AppProblemError('not-allowed', 'Only an operator may set up a Phone.', 403);
    }
    if (!params.idempotencyKey || !GUID_RE.test(params.idempotencyKey)) {
      throw new AppProblemError('invalid-request', 'Idempotency-Key header must be a valid UUID.', 400, [
        { path: '/Idempotency-Key', message: 'Valid UUID header is required.' },
      ]);
    }
    const body = params.body as Record<string, unknown> | undefined;
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof body.customer_guid !== 'string' ||
      !GUID_RE.test(body.customer_guid) ||
      !body.business ||
      !body.template
    ) {
      throw new AppProblemError(
        'invalid-request',
        'customer_guid, business, and template are required.',
        400,
      );
    }

    const allowedKeys = new Set(['customer_guid', 'business', 'template']);
    for (const k of Object.keys(body)) {
      if (!allowedKeys.has(k)) {
        throw new AppProblemError('invalid-request', `Unknown field "${k}" in request body.`, 400);
      }
    }

    const customerGuid = body.customer_guid.toLowerCase();
    const requestSha256 = hashCanonicalJson({
      customer_guid: customerGuid,
      business: body.business,
      template: body.template,
    });

    const existingByIdem = await this.store.getPhoneByIdempotencyKey(params.idempotencyKey);
    if (existingByIdem) {
      if (existingByIdem.request_sha256 !== requestSha256) {
        throw new AppProblemError(
          'invalid-request',
          'This Idempotency-Key was already used with different files.',
          400,
        );
      }
      if (existingByIdem.status === 'failed') {
        existingByIdem.status = 'making';
        existingByIdem.failure = null;
        await this.store.updatePhone(existingByIdem);
        this.launchSetupTask(existingByIdem, params.caller.bearerToken);
      }
      return { status: 200, body: toPublicPhoneRecord(existingByIdem, true) };
    }

    // Step 1 (check): Validate secrets, schemas, connection, single-phone rule, and transfer numbers.
    assertNoSecrets({ business: body.business, template: body.template }, '');
    const validBusiness = validateBusinessDescriptionFile(body.business);
    const validTemplate = validatePhoneTemplateFile(body.template, validBusiness);

    const account = await this.store.getPhoneAccount(customerGuid);
    if (!account || !account.key_held || !account.encrypted_api_key) {
      throw new AppProblemError(
        'account-not-connected',
        'The customer has not connected an account. Nothing is made or ordered.',
        409,
      );
    }

    const activePhone = await this.store.findActivePhoneByCustomer(customerGuid);
    if (activePhone) {
      throw new AppProblemError(
        'customer-has-phone',
        'The customer already has a Phone that has not been removed.',
        409,
      );
    }

    for (const personId of validTemplate.transfer_to) {
      if (!account.people_ids.includes(personId)) {
        throw new AppProblemError(
          'transfer-number-missing',
          `The Template names "${personId}", which the customer gave no number for.`,
          409,
        );
      }
    }

    const now = new Date().toISOString();
    const steps: PhoneReportStep[] = SETUP_STEPS.map((s) => ({
      step: s,
      outcome: s === 'check' ? 'done' : 'not-reached',
      at: s === 'check' ? now : null,
    }));

    const phone: StoredPhoneRecord = {
      phone_guid: uuidv7(),
      customer_guid: customerGuid,
      operator_guid: params.caller.userGuid,
      name: validTemplate.name,
      business_id: validBusiness.id,
      business_json: validBusiness,
      template_json: validTemplate,
      receptionist_template_json: null,
      status: 'making',
      step: 'check',
      steps_json: steps,
      failure: null,
      number: null,
      telnyx_number_id: null,
      telnyx_messaging_profile_id: null,
      telnyx_assistant_id: null,
      chatter: 'off',
      chatter_switched_at: null,
      template_guid: null,
      receptionist_template_guid: null,
      receptionist_guid: null,
      instance_guid: null,
      idempotency_key: params.idempotencyKey,
      request_sha256: requestSha256,
      last_report_json: null,
      made_at: null,
      removed_at: null,
      created_at: now,
      updated_at: now,
    };

    const created = await this.store.createPhone(phone);
    this.launchSetupTask(created, params.caller.bearerToken);

    return { status: 202, body: toPublicPhoneRecord(created, true) };
  }

  private launchSetupTask(phone: StoredPhoneRecord, operatorBearerToken: string): void {
    if (this.activeSetupTasks.has(phone.phone_guid)) return;
    const task = this.executeSetupSteps(phone, operatorBearerToken).finally(() => {
      this.activeSetupTasks.delete(phone.phone_guid);
    });
    this.activeSetupTasks.set(phone.phone_guid, task);
  }

  private isStepDone(phone: StoredPhoneRecord, step: PhoneSetupStep): boolean {
    return phone.steps_json.some((s) => s.step === step && s.outcome === 'done');
  }

  private markStepDone(phone: StoredPhoneRecord, step: PhoneSetupStep): void {
    const now = new Date().toISOString();
    phone.step = step;
    phone.steps_json = phone.steps_json.map((s) => (s.step === step ? { step, outcome: 'done', at: now } : s));
  }

  private markStepFailed(phone: StoredPhoneRecord, step: PhoneSetupStep, reason: string): void {
    const now = new Date().toISOString();
    phone.status = 'failed';
    phone.failure = { step, reason: reason.slice(0, 300) || 'Step failed.' };
    phone.steps_json = phone.steps_json.map((s) => (s.step === step ? { step, outcome: 'failed', at: now } : s));
  }

  private async executeSetupSteps(initialPhone: StoredPhoneRecord, operatorBearerToken: string): Promise<void> {
    let phone = (await this.store.getPhone(initialPhone.phone_guid)) ?? initialPhone;
    const account = await this.store.getPhoneAccount(phone.customer_guid);
    if (!account || !account.encrypted_api_key) {
      this.markStepFailed(phone, 'store-business', 'Customer Telnyx account is no longer connected.');
      await this.store.updatePhone(phone);
      return;
    }

    const apiKey = decryptSecret(account.encrypted_api_key, this.config.secretEncryptionKey);
    let currentStep: PhoneSetupStep = 'store-business';

    try {
      // Step 2: store-business
      if (!this.isStepDone(phone, 'store-business')) {
        currentStep = 'store-business';
        this.markStepDone(phone, 'store-business');
        phone = await this.store.updatePhone(phone);
      }

      // Step 3: register-template (Phone Template)
      if (!this.isStepDone(phone, 'register-template')) {
        currentStep = 'register-template';
        const reg = await this.gateway.registerTemplate({
          bearerToken: operatorBearerToken,
          idempotencyKey: uuidv7(),
          name: phone.template_json.name,
          parentTemplateGuid: null,
          schema: phoneTemplateSchema,
          template: phone.template_json,
          sourceUri: null,
        });
        phone.template_guid = reg.guid;
        this.markStepDone(phone, 'register-template');
        phone = await this.store.updatePhone(phone);
      }

      // Step 4: order-number
      if (!this.isStepDone(phone, 'order-number')) {
        currentStep = 'order-number';
        try {
          if (!phone.number) {
            let reused: { id: string; phoneNumber: string } | null = null;
            const priorNumbers = await this.store.findRemovedPhoneNumbersByCustomer(phone.customer_guid);
            for (const candidate of priorNumbers) {
              const activeOwner = await this.store.findActivePhoneByNumber(candidate);
              if (activeOwner) continue;
              const info = await this.telnyx.findNumberInAccount(apiKey, candidate);
              if (info && info.status === 'active') {
                reused = { id: info.id, phoneNumber: info.phoneNumber };
                break;
              }
            }

            if (reused) {
              phone.number = reused.phoneNumber;
              phone.telnyx_number_id = reused.id;
            } else {
              const ordered = await this.telnyx.orderLocalNumber(apiKey, {
                country: phone.template_json.number.country,
                areaCode: phone.template_json.number.area_code,
              });
              const clash = await this.store.findActivePhoneByNumber(ordered.phoneNumber);
              if (clash) {
                throw new Error('Ordered telephone number is already assigned to another Phone.');
              }
              phone.number = ordered.phoneNumber;
              phone.telnyx_number_id = ordered.id;
            }
          }
          this.markStepDone(phone, 'order-number');
          phone = await this.store.updatePhone(phone);
          await this.events.emit(
            buildEvent({
              name: 'number.ordered',
              outcome: 'ok',
              template_guid: phone.template_guid,
              actor_guid: phone.operator_guid,
              data: { phone_guid: phone.phone_guid },
            }),
          );
        } catch (err) {
          await this.events.emit(
            buildEvent({
              name: 'number.ordered',
              outcome: 'failed',
              template_guid: phone.template_guid,
              actor_guid: phone.operator_guid,
              data: { phone_guid: phone.phone_guid },
            }),
          );
          throw err;
        }
      }

      // Step 5: create-receptionist
      if (!this.isStepDone(phone, 'create-receptionist')) {
        currentStep = 'create-receptionist';
        const receptionistTemplate = deriveReceptionistTemplate(phone.template_json);
        phone.receptionist_template_json = receptionistTemplate;

        if (!phone.receptionist_template_guid) {
          const recTpl = await this.gateway.registerTemplate({
            bearerToken: operatorBearerToken,
            idempotencyKey: uuidv7(),
            name: receptionistTemplate.name,
            parentTemplateGuid: null,
            schema: receptionistTemplateSchema,
            template: receptionistTemplate,
            sourceUri: null,
          });
          phone.receptionist_template_guid = recTpl.guid;
        }

        if (!phone.telnyx_assistant_id) {
          const { assistantId, recordingOff } = await this.telnyx.createAssistant({
            apiKey,
            template: receptionistTemplate,
            name: receptionistTemplate.name,
            publicBaseUrl: this.config.publicBaseUrl,
            toolSecret: this.config.receptionistToolSecret,
          });
          if (!recordingOff) {
            throw new Error('Telnyx assistant recording was not turned off.');
          }
          phone.telnyx_assistant_id = assistantId;
        }

        if (!phone.receptionist_guid) {
          const gatewayConfig = {
            customer_guid: phone.customer_guid,
            phone_guid: phone.phone_guid,
            business: receptionistTemplate.business,
            voice: receptionistTemplate.voice,
            language: receptionistTemplate.language,
            calendar: receptionistTemplate.calendar,
            recording: receptionistTemplate.recording,
            telnyx_assistant_id: phone.telnyx_assistant_id,
          };
          const recInstance = await this.gateway.registerInstance({
            bearerToken: operatorBearerToken,
            idempotencyKey: uuidv7(),
            name: receptionistTemplate.name,
            templateGuid: phone.receptionist_template_guid,
            configuration: gatewayConfig,
            location: `${this.config.publicBaseUrl}/v1/receptionists/${phone.telnyx_assistant_id}`,
          });
          phone.receptionist_guid = recInstance.guid;

          await this.store.createReceptionist({
            instance_guid: recInstance.guid,
            template_guid: phone.receptionist_template_guid,
            parent_template_guid: null,
            owner_guid: phone.customer_guid,
            phone_guid: phone.phone_guid,
            name: receptionistTemplate.name,
            telnyx_assistant_id: phone.telnyx_assistant_id,
            phone_number: phone.number,
            template_json: receptionistTemplate,
            status: 'active',
            active: true,
            recording: 'off',
            created_at: new Date().toISOString(),
          });
        }

        this.markStepDone(phone, 'create-receptionist');
        phone = await this.store.updatePhone(phone);
      }

      // Step 6: assign-number
      if (!this.isStepDone(phone, 'assign-number')) {
        currentStep = 'assign-number';
        await this.telnyx.assignPhoneNumberToAssistant({
          apiKey,
          phoneNumber: phone.number!,
          assistantId: phone.telnyx_assistant_id!,
          webhookUrl: `${this.config.publicBaseUrl}/v1/webhooks/telnyx/calls`,
        });
        const msgAssign = await this.telnyx.assignPhoneNumberMessaging({
          apiKey,
          phoneNumber: phone.number!,
          messagingWebhookUrl: `${this.config.publicBaseUrl}/tools/phone/message-events`,
        });
        phone.telnyx_messaging_profile_id = msgAssign.messagingProfileId;
        this.markStepDone(phone, 'assign-number');
        phone = await this.store.updatePhone(phone);
      }

      // Step 7: make-event
      if (!this.isStepDone(phone, 'make-event')) {
        currentStep = 'make-event';
        await this.calnode.ensureEvent({
          slug: phone.template_json.calendar.event,
          title: phone.template_json.calendar.title,
          minutes: phone.template_json.calendar.minutes,
        });
        this.markStepDone(phone, 'make-event');
        phone = await this.store.updatePhone(phone);
      }

      // Step 8: register-phone
      if (!this.isStepDone(phone, 'register-phone')) {
        currentStep = 'register-phone';
        const phoneConfig = {
          customer_guid: phone.customer_guid,
          phone_guid: phone.phone_guid,
          business: phone.business_id,
          number: phone.template_json.number,
          calendar: phone.template_json.calendar,
          chatter: { answers_per_day: phone.template_json.chatter.answers_per_day },
          receptionist_guid: phone.receptionist_guid,
        };
        assertNoSecrets(phoneConfig, '/configuration');
        assertNoPhoneNumbers(phoneConfig, '/configuration');

        const phoneInstance = await this.gateway.registerInstance({
          bearerToken: operatorBearerToken,
          idempotencyKey: uuidv7(),
          name: phone.name,
          templateGuid: phone.template_guid!,
          configuration: phoneConfig,
          location: `${this.config.publicBaseUrl}/tools/phone/phones/${phone.phone_guid}`,
        });
        phone.instance_guid = phoneInstance.guid;
        this.markStepDone(phone, 'register-phone');
        phone = await this.store.updatePhone(phone);
      }

      // Step 9: finish
      if (!this.isStepDone(phone, 'finish')) {
        currentStep = 'finish';
        const now = new Date().toISOString();
        phone.status = 'running';
        phone.made_at = now;
        phone.failure = null;
        this.markStepDone(phone, 'finish');
        phone = await this.store.updatePhone(phone);

        await this.events.emit(
          buildEvent({
            name: 'phone.made',
            outcome: 'ok',
            template_guid: phone.template_guid,
            instance_guid: phone.instance_guid,
            actor_guid: phone.operator_guid,
            data: { phone_guid: phone.phone_guid },
          }),
        );
      }
    } catch (err) {
      const reason = (err as Error).message || 'Set-up failed.';
      this.markStepFailed(phone, currentStep, reason);
      await this.store.updatePhone(phone);
      await this.events.emit(
        buildEvent({
          name: 'phone.made',
          outcome: 'failed',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: phone.operator_guid,
          data: { phone_guid: phone.phone_guid, step: currentStep },
        }),
      );
    }
  }

  private assertCanReadPhone(caller: CallerContext, phone: StoredPhoneRecord | null): StoredPhoneRecord {
    if (!phone) {
      throw new AppProblemError('not-found', 'Phone not found.', 404);
    }
    if (!caller.isOperator && phone.customer_guid !== caller.userGuid) {
      throw new AppProblemError('not-found', 'Phone not found.', 404);
    }
    return phone;
  }

  async listPhones(caller: CallerContext): Promise<{ phones: PhoneRecord[] }> {
    const rows = caller.isOperator
      ? await this.store.listPhones()
      : await this.store.listPhones(caller.userGuid);
    return {
      phones: rows.map((r) => toPublicPhoneRecord(r, true)),
    };
  }

  async getPhone(caller: CallerContext, phoneGuid: string): Promise<PhoneRecord> {
    this.assertGuid(phoneGuid, 'phone_guid');
    const phone = this.assertCanReadPhone(caller, await this.store.getPhone(phoneGuid));
    return toPublicPhoneRecord(phone, true);
  }

  private async buildLivePhoneReport(phone: StoredPhoneRecord, account: StoredPhoneAccount | null): Promise<PhoneReport> {
    const keyHeld = Boolean(account?.key_held && account.encrypted_api_key);
    let numberInAccount = false;
    let numberOnReceptionist = false;
    let assistantInAccount = false;
    let recordingOff = true;
    let whatsappConnected = false;
    let messagesReachService = false;

    if (keyHeld && account?.encrypted_api_key) {
      const apiKey = decryptSecret(account.encrypted_api_key, this.config.secretEncryptionKey);
      const inspected = await this.telnyx
        .inspectPhoneState(apiKey, {
          phoneNumber: phone.number,
          assistantId: phone.telnyx_assistant_id,
          expectedCallWebhookUrl: `${this.config.publicBaseUrl}/v1/webhooks/telnyx/calls`,
          expectedMessageWebhookUrl: `${this.config.publicBaseUrl}/tools/phone/message-events`,
        })
        .catch(() => null);
      if (inspected) {
        numberInAccount = inspected.numberInAccount;
        numberOnReceptionist = inspected.numberOnReceptionist;
        assistantInAccount = inspected.assistantInAccount;
        recordingOff = inspected.recordingOff;
        whatsappConnected = inspected.whatsappConnected;
        messagesReachService = inspected.messagesReachService;
      }
    }

    const calExists = await this.calnode.eventExists(phone.template_json.calendar.event).catch(() => false);

    const report: PhoneReport = {
      schema_version: '1.0.0',
      phone_guid: phone.phone_guid,
      customer_guid: phone.customer_guid,
      name: phone.name,
      status: phone.status,
      time: new Date().toISOString(),
      template_guid: phone.template_guid,
      receptionist_template_guid: phone.receptionist_template_guid,
      receptionist_guid: phone.receptionist_guid,
      instance_guid: phone.instance_guid,
      account: {
        key_held: keyHeld,
      },
      number: {
        country: phone.template_json.number.country,
        area_code: phone.template_json.number.area_code,
        in_account: numberInAccount,
        on_receptionist: numberOnReceptionist,
      },
      assistant: {
        in_account: assistantInAccount,
        recording_off: recordingOff,
      },
      calendar: {
        provider: 'calnode',
        event: phone.template_json.calendar.event,
        exists: calExists,
      },
      chatter: {
        status: phone.chatter,
        whatsapp_connected: whatsappConnected,
        messages_reach_service: messagesReachService,
        switched_at: phone.chatter_switched_at,
      },
      steps: phone.steps_json,
      failure: phone.failure,
    };

    if (!validatePhoneReportSchema(report)) {
      throw new AppProblemError('internal', 'Generated Phone report failed phone-report.schema.json.', 500);
    }
    return report;
  }

  async getPhoneReport(caller: CallerContext, phoneGuid: string): Promise<PhoneReport> {
    this.assertGuid(phoneGuid, 'phone_guid');
    const phone = this.assertCanReadPhone(caller, await this.store.getPhone(phoneGuid));

    if (phone.status === 'removed' && phone.last_report_json) {
      return phone.last_report_json;
    }

    const account = await this.store.getPhoneAccount(phone.customer_guid);
    return this.buildLivePhoneReport(phone, account);
  }

  async removePhone(caller: CallerContext, phoneGuid: string): Promise<PhoneRecord> {
    this.assertGuid(phoneGuid, 'phone_guid');
    const phone = this.assertCanReadPhone(caller, await this.store.getPhone(phoneGuid));

    if (phone.status === 'making') {
      throw new AppProblemError(
        'set-up-running',
        'Set-up is still running. Wait until it finishes or fails before removing.',
        409,
      );
    }
    if (phone.status === 'removed') {
      return toPublicPhoneRecord(phone, true);
    }

    const neverRan = phone.made_at === null;
    const account = await this.store.getPhoneAccount(phone.customer_guid);
    const apiKey =
      account?.key_held && account.encrypted_api_key
        ? decryptSecret(account.encrypted_api_key, this.config.secretEncryptionKey)
        : null;

    // 2. Switch Chatter off & stop Telnyx sending number's reports
    if (phone.chatter === 'on') {
      phone.chatter = 'off';
      phone.chatter_switched_at = new Date().toISOString();
    }

    if (apiKey) {
      // 3. Take receptionist off the number & delete assistant (leave number in customer's account)
      if (phone.number) {
        await this.telnyx.unassignPhoneNumber(apiKey, phone.number).catch(() => {});
      }
      if (phone.telnyx_assistant_id) {
        await this.telnyx.deleteAssistant(apiKey, phone.telnyx_assistant_id).catch(() => {});
      }
    }

    await this.store.markReceptionistsByPhoneGuidInactive(phone.phone_guid);

    // 4. Remove the calendar event from Calnode
    await this.calnode.deleteEvent(phone.template_json.calendar.event).catch(() => {});

    // Clear any temporary WhatsApp code
    await this.store.deleteWhatsAppCode(phone.phone_guid);

    // 5. Take the last report before destroying the key (for Phones that ran, key_held becomes false in the final report).
    phone.status = 'removed';
    phone.removed_at = new Date().toISOString();
    const lastReport = await this.buildLivePhoneReport(phone, account);
    if (!neverRan) {
      lastReport.account.key_held = false;
    }
    lastReport.status = 'removed';
    lastReport.chatter.status = 'off';
    phone.last_report_json = lastReport;

    // 6. Destroy our copy of customer's key, transfer numbers, and test callers (keep if Phone never ran)
    if (!neverRan) {
      await this.store.destroyPhoneAccountSecrets(phone.customer_guid);
    }

    // 7. Mark removed and emit event
    const saved = await this.store.updatePhone(phone);
    await this.events.emit(
      buildEvent({
        name: 'phone.removed',
        outcome: 'ok',
        template_guid: saved.template_guid,
        instance_guid: saved.instance_guid,
        actor_guid: caller.userGuid,
        data: { phone_guid: saved.phone_guid },
      }),
    );

    return toPublicPhoneRecord(saved, true);
  }

  async readWhatsAppCode(caller: CallerContext, phoneGuid: string): Promise<WhatsAppCode> {
    this.assertGuid(phoneGuid, 'phone_guid');
    const phone = await this.store.getPhone(phoneGuid);
    // Strictly only the customer whose Phone it is (never an operator or another customer).
    if (!phone || caller.isOperator || phone.customer_guid !== caller.userGuid) {
      throw new AppProblemError('not-found', 'Phone not found.', 404);
    }
    if (phone.status !== 'running') {
      throw new AppProblemError('phone-not-running', 'The Phone is not running.', 409);
    }

    const stored = await this.store.getWhatsAppCode(phone.phone_guid);
    if (!stored || Date.parse(stored.expires_at) <= Date.now()) {
      if (stored) {
        await this.store.deleteWhatsAppCode(phone.phone_guid);
      }
      throw new AppProblemError('no-code', 'No WhatsApp code reached the Phone number in the last ten minutes.', 404);
    }

    const code = decryptSecret(stored.encrypted_code, this.config.secretEncryptionKey);
    return {
      code,
      received_at: stored.received_at,
      expires_at: stored.expires_at,
    };
  }

  async switchChatterOn(caller: CallerContext, phoneGuid: string): Promise<PhoneRecord> {
    if (!caller.isOperator) {
      throw new AppProblemError('not-allowed', 'Only an operator may switch Chatter on.', 403);
    }
    this.assertGuid(phoneGuid, 'phone_guid');
    const phone = await this.store.getPhone(phoneGuid);
    if (!phone) {
      throw new AppProblemError('not-found', 'Phone not found.', 404);
    }
    if (phone.status !== 'running' || !phone.number) {
      await this.events.emit(
        buildEvent({
          name: 'chatter.switched_on',
          outcome: 'refused',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: caller.userGuid,
          data: { phone_guid: phone.phone_guid },
        }),
      );
      throw new AppProblemError('phone-not-running', 'The Phone is not running. Nothing was changed.', 409);
    }

    if (phone.chatter === 'on') {
      return toPublicPhoneRecord(phone, true);
    }

    const account = await this.store.getPhoneAccount(phone.customer_guid);
    if (!account?.key_held || !account.encrypted_api_key) {
      throw new AppProblemError('account-not-connected', 'Customer account is not connected.', 409);
    }
    const apiKey = decryptSecret(account.encrypted_api_key, this.config.secretEncryptionKey);

    const waStatus = await this.telnyx.getWhatsAppPhoneStatus(apiKey, phone.number);
    if (!waStatus.connected) {
      await this.events.emit(
        buildEvent({
          name: 'chatter.switched_on',
          outcome: 'refused',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: caller.userGuid,
          data: { phone_guid: phone.phone_guid },
        }),
      );
      throw new AppProblemError(
        'whatsapp-not-connected',
        'WhatsApp does not show the Phone number as connected in the customer account.',
        409,
      );
    }

    const webhookRes = await this.telnyx.enableWhatsAppChatterWebhook({
      apiKey,
      phoneNumber: phone.number,
      messagingProfileId: phone.telnyx_messaging_profile_id ?? waStatus.messagingProfileId,
      messagingWebhookUrl: `${this.config.publicBaseUrl}/tools/phone/message-events`,
    });

    phone.chatter = 'on';
    phone.chatter_switched_at = new Date().toISOString();
    phone.telnyx_messaging_profile_id = webhookRes.messagingProfileId;
    const updated = await this.store.updatePhone(phone);

    await this.events.emit(
      buildEvent({
        name: 'chatter.switched_on',
        outcome: 'ok',
        template_guid: updated.template_guid,
        instance_guid: updated.instance_guid,
        actor_guid: caller.userGuid,
        data: { phone_guid: updated.phone_guid },
      }),
    );

    return toPublicPhoneRecord(updated, true);
  }

  async switchChatterOff(caller: CallerContext, phoneGuid: string): Promise<PhoneRecord> {
    this.assertGuid(phoneGuid, 'phone_guid');
    const phone = this.assertCanReadPhone(caller, await this.store.getPhone(phoneGuid));
    if (phone.status !== 'running') {
      throw new AppProblemError('phone-not-running', 'The Phone is not running. Nothing was changed.', 409);
    }

    if (phone.chatter === 'off') {
      return toPublicPhoneRecord(phone, true);
    }

    phone.chatter = 'off';
    phone.chatter_switched_at = new Date().toISOString();
    const updated = await this.store.updatePhone(phone);

    await this.events.emit(
      buildEvent({
        name: 'chatter.switched_off',
        outcome: 'ok',
        template_guid: updated.template_guid,
        instance_guid: updated.instance_guid,
        actor_guid: caller.userGuid,
        data: { phone_guid: updated.phone_guid },
      }),
    );

    return toPublicPhoneRecord(updated, true);
  }

  private getLocalDateInTimezone(timezone: string, date = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  }

  async receiveMessageEvent(params: {
    rawBody: Buffer;
    signature: string | undefined;
    timestamp: string | undefined;
    body: {
      data?: {
        id?: string;
        event_type?: string;
        occurred_at?: string;
        payload?: Record<string, unknown>;
      };
    };
  }): Promise<{ received: true }> {
    const payload = params.body?.data?.payload ?? {};
    const eventType = String(params.body?.data?.event_type ?? '');

    const toField = payload.to;
    let rawToNumber = '';
    let toLineType = '';
    if (Array.isArray(toField) && toField.length > 0 && toField[0] && typeof toField[0] === 'object') {
      const firstTo = toField[0] as { phone_number?: unknown; line_type?: unknown };
      rawToNumber = typeof firstTo.phone_number === 'string' ? firstTo.phone_number : '';
      toLineType = typeof firstTo.line_type === 'string' ? firstTo.line_type : '';
    } else if (typeof toField === 'string') {
      rawToNumber = toField;
    }

    let normalizedTo = '';
    try {
      if (rawToNumber) normalizedTo = normalizePhoneNumber(rawToNumber);
    } catch {
      normalizedTo = '';
    }

    const phone = normalizedTo ? await this.store.findActivePhoneByNumber(normalizedTo) : null;
    const account = phone ? await this.store.getPhoneAccount(phone.customer_guid) : null;
    const publicKey =
      account?.key_held && account.encrypted_public_key
        ? decryptSecret(account.encrypted_public_key, this.config.secretEncryptionKey)
        : '';

    if (
      !phone ||
      !account?.key_held ||
      !verifyTelnyxSignature(params.rawBody, params.signature, params.timestamp, publicKey)
    ) {
      throw new AppProblemError(
        'signature-refused',
        'The message report is not signed by the account of the Phone it names.',
        401,
      );
    }

    const direction = typeof payload.direction === 'string' ? payload.direction.toLowerCase() : 'inbound';
    const isMessageReceived =
      eventType === 'message.received' || eventType === 'whatsapp.message.received';
    if (!isMessageReceived || (direction !== 'inbound' && direction !== 'incoming')) {
      return { received: true };
    }

    const messageId =
      typeof payload.id === 'string' && payload.id.trim()
        ? payload.id.trim()
        : typeof params.body?.data?.id === 'string' && params.body.data.id.trim()
          ? params.body.data.id.trim()
          : '';
    if (messageId) {
      const isFirst = await this.store.markMessageEventProcessed(phone.phone_guid, messageId);
      if (!isFirst) {
        return { received: true };
      }
    }

    const fromField = payload.from;
    let rawFromNumber = '';
    let fromProvider = '';
    if (fromField && typeof fromField === 'object') {
      const fromObj = fromField as { phone_number?: unknown; provider?: unknown };
      rawFromNumber = typeof fromObj.phone_number === 'string' ? fromObj.phone_number : '';
      fromProvider = typeof fromObj.provider === 'string' ? fromObj.provider : '';
    } else if (typeof fromField === 'string') {
      rawFromNumber = fromField;
    }

    const msgType = typeof payload.type === 'string' ? payload.type.toLowerCase() : '';
    const payloadChannel = typeof payload.channel === 'string' ? payload.channel.toLowerCase() : '';
    const isWhatsApp =
      msgType === 'whatsapp' ||
      payloadChannel === 'whatsapp' ||
      eventType.toLowerCase().startsWith('whatsapp.') ||
      fromProvider.toLowerCase() === 'whatsapp' ||
      toLineType.toLowerCase() === 'whatsapp' ||
      Boolean(payload.whatsapp_message);

    // Step 2: Text (SMS) message -> extract WhatsApp verification code only; keep nothing else.
    if (!isWhatsApp) {
      const smsText = typeof payload.text === 'string' ? payload.text : '';
      const code = extractWhatsAppVerificationCode(smsText);
      if (code && phone.status === 'running') {
        const now = new Date();
        const expires = new Date(now.getTime() + 10 * 60_000);
        await this.store.upsertWhatsAppCode({
          phone_guid: phone.phone_guid,
          customer_guid: phone.customer_guid,
          encrypted_code: encryptSecret(code, this.config.secretEncryptionKey),
          received_at: now.toISOString(),
          expires_at: expires.toISOString(),
        });
      }
      return { received: true };
    }

    // Step 3: Decide whether to ignore WhatsApp message
    if (phone.status !== 'running' || phone.chatter !== 'on') {
      await this.events.emit(
        buildEvent({
          name: 'message.ignored',
          outcome: 'ok',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: null,
          data: { phone_guid: phone.phone_guid, reason: 'chatter-off' },
        }),
      );
      return { received: true };
    }

    let normalizedFrom = '';
    try {
      if (rawFromNumber) normalizedFrom = normalizePhoneNumber(rawFromNumber);
    } catch {
      normalizedFrom = '';
    }

    const testCallers: string[] = account.encrypted_test_callers_json
      ? (JSON.parse(decryptSecret(account.encrypted_test_callers_json, this.config.secretEncryptionKey)) as string[])
      : [];

    if (!normalizedFrom || !testCallers.includes(normalizedFrom)) {
      await this.events.emit(
        buildEvent({
          name: 'message.ignored',
          outcome: 'ok',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: null,
          data: { phone_guid: phone.phone_guid, reason: 'not-a-test-caller' },
        }),
      );
      return { received: true };
    }

    const localDate = this.getLocalDateInTimezone(phone.template_json.calendar.timezone);
    const usedToday = await this.store.getChatterDailyCount(phone.phone_guid, localDate);
    if (usedToday >= phone.template_json.chatter.answers_per_day) {
      await this.events.emit(
        buildEvent({
          name: 'message.ignored',
          outcome: 'ok',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: null,
          data: { phone_guid: phone.phone_guid, reason: 'limit-reached' },
        }),
      );
      return { received: true };
    }

    const apiKey = decryptSecret(account.encrypted_api_key!, this.config.secretEncryptionKey);
    const senderHash = hashSenderPhone(phone.phone_guid, normalizedFrom, this.config.secretEncryptionKey);
    const existingSession = await this.store.getChatterSession(phone.phone_guid, senderHash);
    const nowMs = Date.now();
    const isNewChat =
      !existingSession || nowMs - Date.parse(existingSession.last_message_at) > 24 * 60 * 60 * 1000;

    const mediaArr = Array.isArray(payload.media) ? payload.media : [];
    const nestedMsg =
      (payload.body && typeof payload.body === 'object' ? (payload.body as Record<string, unknown>) : null) ??
      (payload.whatsapp_message && typeof payload.whatsapp_message === 'object'
        ? (payload.whatsapp_message as Record<string, unknown>)
        : null);
    const nestedType = nestedMsg && typeof nestedMsg.type === 'string' ? nestedMsg.type.toLowerCase() : '';
    const nestedText =
      nestedMsg?.text && typeof nestedMsg.text === 'object'
        ? typeof (nestedMsg.text as { body?: unknown }).body === 'string'
          ? (nestedMsg.text as { body: string }).body.trim()
          : ''
        : typeof nestedMsg?.text === 'string'
          ? nestedMsg.text.trim()
          : '';
    const flatText = typeof payload.text === 'string' ? payload.text.trim() : '';
    const rawText = nestedText || flatText;

    const hasInteractiveOrNonText = Boolean(
      mediaArr.length > 0 ||
        (payload.payload && typeof payload.payload === 'object') ||
        (nestedMsg && nestedType !== 'text'),
    );
    const isPlainText = rawText.length > 0 && !hasInteractiveOrNonText;
    const kind: 'answer' | 'text-only' = isPlainText ? 'answer' : 'text-only';
    const messageWebhookUrl = `${this.config.publicBaseUrl}/tools/phone/message-events`;

    try {
      // Step 4: Open (if message starts a chat, send opening first — not counted in answers_per_day)
      if (isNewChat) {
        await this.telnyx.sendWhatsAppReply({
          apiKey,
          fromNumber: phone.number!,
          toNumber: normalizedFrom,
          messagingProfileId: phone.telnyx_messaging_profile_id,
          webhookUrl: messageWebhookUrl,
          text: phone.template_json.chatter.opening,
        });
      }

      let conversationId = isNewChat ? '' : existingSession!.telnyx_conversation_id;

      // Step 5 & 6: Reply based on kind
      if (!isPlainText) {
        await this.telnyx.sendWhatsAppReply({
          apiKey,
          fromNumber: phone.number!,
          toNumber: normalizedFrom,
          messagingProfileId: phone.telnyx_messaging_profile_id,
          webhookUrl: messageWebhookUrl,
          text: phone.template_json.chatter.text_only,
        });
      } else {
        const prompt = [
          '[Channel: WhatsApp written chat. Reply in plain text using only Business Knowledge.',
          'Do NOT call book_consultation or transfer_call. If asked to book or speak to someone, ask the person to call this telephone number.]',
          `Customer message: ${rawText}`,
        ].join(' ');
        const chatRes = await this.telnyx.askAssistantText({
          apiKey,
          assistantId: phone.telnyx_assistant_id!,
          conversationId,
          message: prompt,
          metadata: { channel: 'whatsapp', phone_guid: phone.phone_guid },
        });
        conversationId = chatRes.conversationId;

        await this.telnyx.sendWhatsAppReply({
          apiKey,
          fromNumber: phone.number!,
          toNumber: normalizedFrom,
          messagingProfileId: phone.telnyx_messaging_profile_id,
          webhookUrl: messageWebhookUrl,
          text: chatRes.reply,
        });
      }

      const nowIso = new Date().toISOString();
      await this.store.upsertChatterSession({
        session_guid: existingSession?.session_guid ?? uuidv7(),
        phone_guid: phone.phone_guid,
        sender_hash: senderHash,
        telnyx_conversation_id: conversationId,
        last_message_at: nowIso,
        created_at: existingSession?.created_at ?? nowIso,
      });

      await this.store.incrementChatterDailyCount(phone.phone_guid, localDate);

      await this.events.emit(
        buildEvent({
          name: 'message.answered',
          outcome: 'ok',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: null,
          data: { phone_guid: phone.phone_guid, kind },
        }),
      );
    } catch {
      await this.events.emit(
        buildEvent({
          name: 'message.answered',
          outcome: 'failed',
          template_guid: phone.template_guid,
          instance_guid: phone.instance_guid,
          actor_guid: null,
          data: { phone_guid: phone.phone_guid, kind },
        }),
      );
    }

    return { received: true };
  }

  // ===========================================================================
  // SOW 00-04 Operations (preserved + updated for Phone integration)
  // ===========================================================================

  private async resolveOwnerTelephonyCredentials(ownerGuid: string, phoneGuid?: string | null): Promise<{
    apiKey: string;
    publicKey: string;
    fromNumber: string | null;
    transferTargets: Record<string, string>;
    allowedTestCallers: string[] | null;
  }> {
    if (phoneGuid) {
      const phone = await this.store.getPhone(phoneGuid);
      if (!phone || phone.status === 'removed') {
        throw new AppProblemError('phone-not-running', 'This Phone has been removed.', 409);
      }
      const acct = await this.store.getPhoneAccount(phone.customer_guid);
      if (!acct || !acct.key_held || !acct.encrypted_api_key) {
        throw new AppProblemError('account-not-connected', 'Customer Telnyx account is not connected.', 409);
      }
      return {
        apiKey: decryptSecret(acct.encrypted_api_key, this.config.secretEncryptionKey),
        publicKey: acct.encrypted_public_key
          ? decryptSecret(acct.encrypted_public_key, this.config.secretEncryptionKey)
          : '',
        fromNumber: phone.number,
        transferTargets: acct.encrypted_people_json
          ? (JSON.parse(decryptSecret(acct.encrypted_people_json, this.config.secretEncryptionKey)) as Record<string, string>)
          : {},
        allowedTestCallers: acct.encrypted_test_callers_json
          ? (JSON.parse(decryptSecret(acct.encrypted_test_callers_json, this.config.secretEncryptionKey)) as string[])
          : [],
      };
    }

    const connection = await this.store.getTelnyxConnection(ownerGuid);
    if (!connection) {
      throw new AppProblemError('rule-violation', 'Connect your Telnyx account before using this operation.', 400);
    }
    return {
      apiKey: decryptSecret(connection.encrypted_api_key, this.config.secretEncryptionKey),
      publicKey: connection.encrypted_public_key
        ? decryptSecret(connection.encrypted_public_key, this.config.secretEncryptionKey)
        : this.config.telnyxPublicKey,
      fromNumber: connection.phone_number,
      transferTargets: this.config.transferTargets,
      allowedTestCallers: null,
    };
  }

  private async assertNotRemovedPhone(rec: StoredReceptionist): Promise<void> {
    if (!rec.phone_guid) return;
    const phone = await this.store.getPhone(rec.phone_guid);
    if (!phone || phone.status === 'removed') {
      throw new AppProblemError('phone-not-running', 'The Phone for this receptionist has been removed.', 409);
    }
  }

  async connectTelnyx(
    ownerGuid: string,
    input: { telnyx_api_key: string; telnyx_public_key?: string; phone_number?: string },
  ): Promise<{ connected: boolean; has_public_key: boolean; has_phone_number: boolean; updated_at: string }> {
    if (!input.telnyx_api_key || typeof input.telnyx_api_key !== 'string' || input.telnyx_api_key.trim().length < 10) {
      throw new AppProblemError('invalid-request', 'telnyx_api_key is required.', 400);
    }
    const encryptedApiKey = encryptSecret(input.telnyx_api_key.trim(), this.config.secretEncryptionKey);
    const encryptedPublicKey = input.telnyx_public_key?.trim()
      ? encryptSecret(input.telnyx_public_key.trim(), this.config.secretEncryptionKey)
      : null;
    const phoneNumber = input.phone_number?.trim() ? normalizePhoneNumber(input.phone_number) : null;

    const saved = await this.store.upsertTelnyxConnection({
      owner_guid: ownerGuid,
      encrypted_api_key: encryptedApiKey,
      encrypted_public_key: encryptedPublicKey,
      phone_number: phoneNumber,
      updated_at: new Date().toISOString(),
    });

    return {
      connected: true,
      has_public_key: Boolean(saved.encrypted_public_key || this.config.telnyxPublicKey),
      has_phone_number: Boolean(saved.phone_number),
      updated_at: saved.updated_at,
    };
  }

  async addTestCaller(
    ownerGuid: string,
    input: { label: string; phone_number: string; agreed_in_writing: boolean },
  ): Promise<TestCallerRecord> {
    if (!input.label || !input.label.trim()) {
      throw new AppProblemError('invalid-request', 'label is required.', 400);
    }
    if (input.agreed_in_writing !== true) {
      throw new AppProblemError('rule-violation', 'Test callers must have agreed in writing.', 400);
    }
    const normalized = normalizePhoneNumber(input.phone_number);
    return this.store.upsertTestCaller({
      test_caller_id: uuidv7(),
      owner_guid: ownerGuid,
      label: input.label.trim(),
      phone_number: normalized,
      agreed_in_writing: true,
      created_at: new Date().toISOString(),
    });
  }

  async listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]> {
    return this.store.listTestCallers(ownerGuid);
  }

  async listReceptionists(ownerGuid: string): Promise<ReceptionistRecord[]> {
    const rows = await this.store.listReceptionists(ownerGuid);
    return rows.map(toPublicReceptionist);
  }

  async listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]> {
    return this.store.listChanges(ownerGuid, instanceGuid);
  }

  async listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]> {
    return this.store.listOutboundRequests(ownerGuid, instanceGuid);
  }

  async createReceptionist(params: {
    ownerGuid: string;
    bearerToken: string;
    idempotencyKey: string;
    templateGuid: string;
    name?: string;
    phoneGuid?: string | null;
    overridePhoneNumber?: string | null;
  }): Promise<{ status: number; body: ReceptionistRecord; replayed: boolean }> {
    this.assertGuid(params.templateGuid, 'template_guid');

    return this.runIdempotent(params.ownerGuid, 'create_receptionist', params.idempotencyKey, async () => {
      let apiKey: string;
      let targetPhoneNumber: string | null = params.overridePhoneNumber ?? null;

      if (params.phoneGuid) {
        const phone = await this.store.getPhone(params.phoneGuid);
        if (!phone || phone.status === 'removed') {
          throw new AppProblemError('phone-not-running', 'The Phone for this receptionist has been removed.', 409);
        }
        const creds = await this.resolveOwnerTelephonyCredentials(params.ownerGuid, params.phoneGuid);
        apiKey = creds.apiKey;
        targetPhoneNumber = targetPhoneNumber ?? creds.fromNumber;
      } else {
        const connection = await this.store.getTelnyxConnection(params.ownerGuid);
        if (!connection) {
          await this.events.emit(
            buildEvent({
              name: 'receptionist.created',
              outcome: 'refused',
              template_guid: params.templateGuid,
              actor_guid: params.ownerGuid,
              data: { reason: 'telnyx-not-connected' },
            }),
          );
          throw new AppProblemError('rule-violation', 'Connect your Telnyx account before creating a receptionist.', 400);
        }
        apiKey = decryptSecret(connection.encrypted_api_key, this.config.secretEncryptionKey);
        targetPhoneNumber = targetPhoneNumber ?? connection.phone_number;
      }

      const templateRecord = await this.gateway.getTemplate({
        bearerToken: params.bearerToken,
        templateGuid: params.templateGuid,
      });

      let validTemplate: ReceptionistTemplate;
      try {
        validTemplate = validateReceptionistTemplate(templateRecord.template);
      } catch (err) {
        await this.events.emit(
          buildEvent({
            name: 'receptionist.created',
            outcome: 'refused',
            template_guid: params.templateGuid,
            actor_guid: params.ownerGuid,
            data: { reason: err instanceof AppProblemError ? err.problem.type : 'invalid-template' },
          }),
        );
        throw err;
      }

      const receptionistName = (params.name?.trim() || validTemplate.name).slice(0, 80);

      const { assistantId, recordingOff } = await this.telnyx.createAssistant({
        apiKey,
        template: validTemplate,
        name: receptionistName,
        publicBaseUrl: this.config.publicBaseUrl,
        toolSecret: this.config.receptionistToolSecret,
      });

      if (!recordingOff) {
        await this.events.emit(
          buildEvent({
            name: 'receptionist.created',
            outcome: 'refused',
            template_guid: params.templateGuid,
            actor_guid: params.ownerGuid,
            data: { reason: 'recording-not-off' },
          }),
        );
        throw new AppProblemError('rule-violation', 'Recording must be off on the Telnyx assistant.', 400);
      }

      if (targetPhoneNumber) {
        await this.telnyx.assignPhoneNumberToAssistant({
          apiKey,
          phoneNumber: targetPhoneNumber,
          assistantId,
          webhookUrl: `${this.config.publicBaseUrl}/v1/webhooks/telnyx/calls`,
        });
      }

      const gatewayConfig = {
        business: validTemplate.business,
        voice: validTemplate.voice,
        language: validTemplate.language,
        calendar: validTemplate.calendar,
        recording: validTemplate.recording,
        telnyx_assistant_id: assistantId,
      };
      assertNoSecrets(gatewayConfig, '/configuration');
      assertNoPhoneNumbers(gatewayConfig, '/configuration');

      const instanceRecord = await this.gateway.registerInstance({
        bearerToken: params.bearerToken,
        idempotencyKey: params.idempotencyKey,
        name: receptionistName,
        templateGuid: params.templateGuid,
        configuration: gatewayConfig,
        location: `${this.config.publicBaseUrl}/v1/receptionists/${assistantId}`,
      });

      const stored = await this.store.createReceptionist({
        instance_guid: instanceRecord.guid,
        template_guid: params.templateGuid,
        parent_template_guid: templateRecord.parent_template_guid,
        owner_guid: params.ownerGuid,
        phone_guid: params.phoneGuid ?? null,
        name: receptionistName,
        telnyx_assistant_id: assistantId,
        phone_number: targetPhoneNumber,
        template_json: validTemplate,
        status: 'active',
        active: true,
        recording: 'off',
        created_at: new Date().toISOString(),
      });

      await this.events.emit(
        buildEvent({
          name: 'receptionist.created',
          outcome: 'ok',
          template_guid: stored.template_guid,
          instance_guid: stored.instance_guid,
          actor_guid: params.ownerGuid,
          data: {},
        }),
      );

      return { status: 201, body: toPublicReceptionist(stored), replayed: false };
    });
  }

  async getReceptionist(ownerGuid: string, instanceGuid: string): Promise<ReceptionistRecord> {
    this.assertGuid(instanceGuid, 'instance_guid');
    const rec = await this.store.getReceptionist(instanceGuid);
    if (!rec || rec.owner_guid !== ownerGuid) {
      throw new AppProblemError('not-found', 'Receptionist not found.', 404);
    }
    return toPublicReceptionist(rec);
  }

  async proposeChange(params: {
    ownerGuid: string;
    idempotencyKey: string;
    instanceGuid: string;
    field: 'greeting' | 'knowledge';
    greeting?: string;
    knowledge?: KnowledgeItem[];
    reason?: string;
  }): Promise<{ status: number; body: ChangeRecord; replayed: boolean }> {
    this.assertGuid(params.instanceGuid, 'instance_guid');

    return this.runIdempotent(params.ownerGuid, 'propose_change', params.idempotencyKey, async () => {
      const rec = await this.store.getReceptionist(params.instanceGuid);
      if (!rec || rec.owner_guid !== params.ownerGuid) {
        throw new AppProblemError('not-found', 'Receptionist not found.', 404);
      }
      await this.assertNotRemovedPhone(rec);

      assertNoSecrets({ greeting: params.greeting, knowledge: params.knowledge, reason: params.reason }, '');

      const candidate: ReceptionistTemplate = structuredClone(rec.template_json);
      if (params.field === 'greeting') {
        if (!params.greeting || typeof params.greeting !== 'string' || !params.greeting.trim()) {
          throw new AppProblemError('invalid-request', 'greeting is required when field is greeting.', 400);
        }
        if (!greetingDisclosesAi(params.greeting)) {
          throw new AppProblemError('rule-violation', 'Proposed greeting must state that it is an AI.', 400);
        }
        candidate.greeting = params.greeting.trim();
      } else if (params.field === 'knowledge') {
        if (!Array.isArray(params.knowledge) || params.knowledge.length === 0) {
          throw new AppProblemError('invalid-request', 'knowledge array is required when field is knowledge.', 400);
        }
        candidate.knowledge = params.knowledge;
      } else {
        throw new AppProblemError('invalid-request', 'field must be greeting or knowledge.', 400);
      }

      validateReceptionistTemplate(candidate);

      const change = await this.store.createChange({
        change_guid: uuidv7(),
        instance_guid: rec.instance_guid,
        template_guid: rec.template_guid,
        owner_guid: params.ownerGuid,
        field: params.field,
        greeting: params.field === 'greeting' ? candidate.greeting : null,
        knowledge: params.field === 'knowledge' ? candidate.knowledge : null,
        reason: params.reason?.trim() ?? null,
        status: 'pending',
        new_template_guid: null,
        new_instance_guid: null,
        created_at: new Date().toISOString(),
        decided_at: null,
      });

      await this.events.emit(
        buildEvent({
          name: 'change.proposed',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: params.ownerGuid,
          data: { change_guid: change.change_guid },
        }),
      );

      return { status: 201, body: change, replayed: false };
    });
  }

  async approveChange(params: {
    ownerGuid: string;
    bearerToken: string;
    idempotencyKey: string;
    changeGuid: string;
  }): Promise<{
    status: number;
    body: { change: ChangeRecord; new_template_guid: string; new_receptionist: ReceptionistRecord };
    replayed: boolean;
  }> {
    this.assertGuid(params.changeGuid, 'change_guid');

    if (this.inFlightApprovals.has(params.changeGuid)) {
      throw new AppProblemError('rule-violation', 'Approval for this change is already in progress.', 409);
    }
    this.inFlightApprovals.add(params.changeGuid);
    try {
      return await this.runIdempotent(
        params.ownerGuid,
        `approve_change:${params.changeGuid}`,
        params.idempotencyKey,
        async () => {
          const change = await this.store.getChange(params.changeGuid);
          if (!change || change.owner_guid !== params.ownerGuid) {
            throw new AppProblemError('not-found', 'Change request not found.', 404);
          }
          if (change.status !== 'pending') {
            throw new AppProblemError('rule-violation', `Change is already ${change.status}.`, 400);
          }

          const oldRec = await this.store.getReceptionist(change.instance_guid);
          if (!oldRec || oldRec.owner_guid !== params.ownerGuid) {
            throw new AppProblemError('not-found', 'Original receptionist not found.', 404);
          }
          await this.assertNotRemovedPhone(oldRec);

          const updatedTemplate: ReceptionistTemplate = structuredClone(oldRec.template_json);
          if (change.field === 'greeting' && change.greeting) {
            updatedTemplate.greeting = change.greeting;
          } else if (change.field === 'knowledge' && change.knowledge) {
            updatedTemplate.knowledge = change.knowledge;
          }
          validateReceptionistTemplate(updatedTemplate);

          let newTemplateRecord;
          try {
            newTemplateRecord = await this.gateway.registerTemplate({
              bearerToken: params.bearerToken,
              idempotencyKey: uuidv7(),
              name: updatedTemplate.name,
              parentTemplateGuid: oldRec.template_guid,
              schema: receptionistTemplateSchema,
              template: updatedTemplate,
              sourceUri: null,
            });
          } catch (err) {
            // Operator-set-up Phones registered the initial Template under the operator's token in the Gateway.
            if (oldRec.phone_guid && err instanceof AppProblemError && err.problem.status === 404) {
              newTemplateRecord = await this.gateway.registerTemplate({
                bearerToken: params.bearerToken,
                idempotencyKey: uuidv7(),
                name: updatedTemplate.name,
                parentTemplateGuid: null,
                schema: receptionistTemplateSchema,
                template: updatedTemplate,
                sourceUri: null,
              });
            } else {
              throw err;
            }
          }

          const created = await this.createReceptionist({
            ownerGuid: params.ownerGuid,
            bearerToken: params.bearerToken,
            idempotencyKey: uuidv7(),
            templateGuid: newTemplateRecord.guid,
            name: oldRec.name,
            phoneGuid: oldRec.phone_guid ?? null,
            overridePhoneNumber: oldRec.phone_number,
          });

          await this.store.markReceptionistSuperseded(oldRec.instance_guid);

          // If this receptionist belongs to a SOW 5 Phone, point that Phone (and its Chatter) to the new assistant.
          if (oldRec.phone_guid) {
            await this.store.updatePhoneByReceptionist({
              phoneGuid: oldRec.phone_guid,
              receptionistGuid: created.body.instance_guid,
              receptionistTemplateGuid: newTemplateRecord.guid,
              telnyxAssistantId: created.body.telnyx_assistant_id,
              receptionistTemplateJson: updatedTemplate,
            });
          }

          const updatedChange = await this.store.updateChangeDecision({
            changeGuid: change.change_guid,
            status: 'approved',
            newTemplateGuid: newTemplateRecord.guid,
            newInstanceGuid: created.body.instance_guid,
            decidedAt: new Date().toISOString(),
          });

          await this.events.emit(
            buildEvent({
              name: 'change.approved',
              outcome: 'ok',
              template_guid: oldRec.template_guid,
              instance_guid: created.body.instance_guid,
              actor_guid: params.ownerGuid,
              data: {
                change_guid: change.change_guid,
                new_template_guid: newTemplateRecord.guid,
              },
            }),
          );

          return {
            status: 200,
            body: {
              change: updatedChange,
              new_template_guid: newTemplateRecord.guid,
              new_receptionist: created.body,
            },
            replayed: false,
          };
        },
      );
    } finally {
      this.inFlightApprovals.delete(params.changeGuid);
    }
  }

  async rejectChange(ownerGuid: string, changeGuid: string): Promise<ChangeRecord> {
    this.assertGuid(changeGuid, 'change_guid');
    const change = await this.store.getChange(changeGuid);
    if (!change || change.owner_guid !== ownerGuid) {
      throw new AppProblemError('not-found', 'Change request not found.', 404);
    }
    if (change.status !== 'pending') {
      throw new AppProblemError('rule-violation', `Change is already ${change.status}.`, 400);
    }

    const updated = await this.store.updateChangeDecision({
      changeGuid,
      status: 'rejected',
      newTemplateGuid: null,
      newInstanceGuid: null,
      decidedAt: new Date().toISOString(),
    });

    await this.events.emit(
      buildEvent({
        name: 'change.rejected',
        outcome: 'ok',
        template_guid: change.template_guid,
        instance_guid: change.instance_guid,
        actor_guid: ownerGuid,
        data: { change_guid: change.change_guid },
      }),
    );

    return updated;
  }

  private async checkLimits(rec: StoredReceptionist): Promise<string | null> {
    const today = new Date().toISOString().slice(0, 10);
    const usage = await this.store.getTodayUsage(rec.instance_guid, today);
    if (usage.callsCount >= rec.template_json.limits.calls_per_day) {
      return 'daily-calls-limit-reached';
    }
    if (usage.totalCostUsd >= rec.template_json.limits.cost_per_day_usd) {
      return 'daily-cost-limit-reached';
    }
    return null;
  }

  async requestOutboundCall(params: {
    ownerGuid: string;
    idempotencyKey: string;
    instanceGuid: string;
    testCallerId: string;
    reason: string;
  }): Promise<{ status: number; body: OutboundCallRequestRecord; replayed: boolean }> {
    this.assertGuid(params.instanceGuid, 'instance_guid');
    this.assertGuid(params.testCallerId, 'test_caller_id');

    return this.runIdempotent(params.ownerGuid, 'request_outbound_call', params.idempotencyKey, async () => {
      const rec = await this.store.getReceptionist(params.instanceGuid);
      if (!rec || rec.owner_guid !== params.ownerGuid) {
        throw new AppProblemError('not-found', 'Receptionist not found.', 404);
      }
      await this.assertNotRemovedPhone(rec);
      if (!rec.template_json.outbound.allowed) {
        throw new AppProblemError('rule-violation', 'Outbound calls are not allowed by this Template.', 400);
      }

      const testCaller = await this.store.getTestCaller(params.ownerGuid, params.testCallerId);
      if (!testCaller || !testCaller.agreed_in_writing) {
        throw new AppProblemError('rule-violation', 'Recipient is not on the agreed test callers list.', 400);
      }

      assertNoSecrets({ reason: params.reason }, '/reason');
      if (!params.reason || !params.reason.trim()) {
        throw new AppProblemError('invalid-request', 'reason is required.', 400);
      }

      const reqRecord = await this.store.createOutboundRequest({
        request_guid: uuidv7(),
        instance_guid: rec.instance_guid,
        owner_guid: params.ownerGuid,
        test_caller_id: testCaller.test_caller_id,
        reason: params.reason.trim(),
        status: 'pending',
        call_guid: null,
        created_at: new Date().toISOString(),
        approved_at: null,
      });

      await this.events.emit(
        buildEvent({
          name: 'outbound.requested',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: params.ownerGuid,
          data: { request_guid: reqRecord.request_guid },
        }),
      );

      return { status: 201, body: reqRecord, replayed: false };
    });
  }

  async approveOutboundCall(params: {
    ownerGuid: string;
    idempotencyKey: string;
    requestGuid: string;
  }): Promise<{ status: number; body: { request: OutboundCallRequestRecord; call_guid: string }; replayed: boolean }> {
    this.assertGuid(params.requestGuid, 'request_guid');

    return this.runIdempotent(
      params.ownerGuid,
      `approve_outbound:${params.requestGuid}`,
      params.idempotencyKey,
      async () => {
        const reqRecord = await this.store.getOutboundRequest(params.requestGuid);
        if (!reqRecord || reqRecord.owner_guid !== params.ownerGuid) {
          throw new AppProblemError('not-found', 'Outbound call request not found.', 404);
        }
        if (reqRecord.status !== 'pending') {
          throw new AppProblemError('rule-violation', `Outbound call request is already ${reqRecord.status}.`, 400);
        }

        const rec = await this.store.getReceptionist(reqRecord.instance_guid);
        if (!rec || rec.owner_guid !== params.ownerGuid) {
          throw new AppProblemError('not-found', 'Receptionist not found.', 404);
        }
        await this.assertNotRemovedPhone(rec);
        if (!rec.template_json.outbound.allowed) {
          throw new AppProblemError('rule-violation', 'Outbound calls are not allowed by this Template.', 400);
        }

        const limitHit = await this.checkLimits(rec);
        if (limitHit) {
          throw new AppProblemError('limit-reached', `Call refused: ${limitHit}.`, 400);
        }

        const testCaller = await this.store.getTestCaller(params.ownerGuid, reqRecord.test_caller_id);
        if (!testCaller || !testCaller.agreed_in_writing) {
          throw new AppProblemError('rule-violation', 'Recipient is not on the agreed test callers list.', 400);
        }

        const creds = await this.resolveOwnerTelephonyCredentials(params.ownerGuid, rec.phone_guid);
        if (!creds.fromNumber) {
          throw new AppProblemError('rule-violation', 'Owner Telnyx phone number is not configured.', 400);
        }

        const callGuid = uuidv7();
        const { callControlId } = await this.telnyx.placeOutboundCall({
          apiKey: creds.apiKey,
          fromNumber: creds.fromNumber,
          toNumber: testCaller.phone_number,
          assistantId: rec.telnyx_assistant_id,
          webhookUrl: `${this.config.publicBaseUrl}/v1/webhooks/telnyx/calls`,
          clientState: JSON.stringify({ call_guid: callGuid, instance_guid: rec.instance_guid }),
        });

        await this.store.createCall({
          call_guid: callGuid,
          instance_guid: rec.instance_guid,
          owner_guid: params.ownerGuid,
          telnyx_call_control_id: callControlId,
          started_at: new Date().toISOString(),
          ended_at: null,
          duration_seconds: 0,
          direction: 'outbound',
          outcome: 'in_progress',
          cost_usd: 0,
        });

        const approvedAt = new Date().toISOString();
        const updatedReq = await this.store.updateOutboundRequest({
          requestGuid: reqRecord.request_guid,
          status: 'placed',
          callGuid,
          approvedAt,
        });

        await this.events.emit(
          buildEvent({
            name: 'outbound.approved',
            outcome: 'ok',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: params.ownerGuid,
            data: { request_guid: reqRecord.request_guid },
          }),
        );

        await this.events.emit(
          buildEvent({
            name: 'call.answered',
            outcome: 'ok',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: params.ownerGuid,
            data: { call_guid: callGuid, direction: 'outbound' },
          }),
        );

        return { status: 200, body: { request: updatedReq, call_guid: callGuid }, replayed: false };
      },
    );
  }

  private sumCallCostFromDetailRecords(
    call: StoredCallRecord,
    records: TelnyxDetailCostRecord[],
    knownSessionId?: string,
  ): number {
    const matched = new Set<TelnyxDetailCostRecord>();
    let sessionId = knownSessionId || null;

    if (call.telnyx_call_control_id) {
      for (const rec of records) {
        if (rec.callControlId && rec.callControlId === call.telnyx_call_control_id) {
          matched.add(rec);
          if (!sessionId && rec.telnyxSessionId) {
            sessionId = rec.telnyxSessionId;
          }
        }
      }
    }

    if (sessionId) {
      for (const rec of records) {
        if (rec.telnyxSessionId === sessionId) {
          matched.add(rec);
        }
      }
    }

    if (matched.size === 0) return 0;
    let total = 0;
    for (const rec of matched) {
      total += rec.costUsd;
    }
    return Math.round(total * 10_000) / 10_000;
  }

  private scheduleDetailCostSync(ownerGuid: string, phoneGuid: string | null, callGuid: string, attempt = 1): void {
    const delayMs = attempt === 1 ? 10_000 : 25_000;
    const timer = setTimeout(() => {
      this.activeCostTimers.delete(timer);
      void (async () => {
        try {
          const call = await this.store.getCall(callGuid);
          if (!call || call.cost_usd > 0) return;
          const creds = await this.resolveOwnerTelephonyCredentials(ownerGuid, phoneGuid);
          const records = await this.telnyx.fetchRecentDetailCosts(creds.apiKey, { pages: 1, pageSize: 50 });
          const total = records.length
            ? this.sumCallCostFromDetailRecords(call, records, this.callGuidToSessionId.get(callGuid))
            : 0;
          if (total > 0) {
            await this.store.updateCall({ callGuid, costUsd: total });
          } else if (attempt === 1) {
            this.scheduleDetailCostSync(ownerGuid, phoneGuid, callGuid, 2);
          }
        } catch {
          // Best-effort billing sync; never fail background timer.
        }
      })();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.activeCostTimers.add(timer);
  }

  async syncOwnerCallCosts(
    ownerGuid: string,
    targetCalls: CallRecord[],
    opts?: { pages?: number; pageSize?: number },
  ): Promise<number> {
    if (targetCalls.length === 0) return 0;
    const recs = await this.store.listReceptionists(ownerGuid);
    const recByInstance = new Map(recs.map((r) => [r.instance_guid, r]));
    const byPhone = new Map<string, CallRecord[]>();
    for (const call of targetCalls) {
      const key = recByInstance.get(call.instance_guid)?.phone_guid ?? 'legacy';
      const arr = byPhone.get(key) ?? [];
      arr.push(call);
      byPhone.set(key, arr);
    }

    let updatedCount = 0;
    for (const [phoneKey, groupCalls] of byPhone.entries()) {
      try {
        const creds = await this.resolveOwnerTelephonyCredentials(
          ownerGuid,
          phoneKey === 'legacy' ? null : phoneKey,
        );
        const records = await this.telnyx.fetchRecentDetailCosts(creds.apiKey, opts);
        if (records.length === 0) continue;
        for (const call of groupCalls) {
          const stored = await this.store.getCall(call.call_guid);
          if (!stored) continue;
          const total = this.sumCallCostFromDetailRecords(
            stored,
            records,
            this.callGuidToSessionId.get(call.call_guid),
          );
          if (total > 0) {
            await this.store.updateCall({ callGuid: call.call_guid, costUsd: total });
            updatedCount += 1;
          }
        }
      } catch {
        // Account key disconnected or unreachable; skip group cleanly.
      }
    }
    return updatedCount;
  }

  async backfillZeroCostsForOwner(ownerGuid: string): Promise<number> {
    const { calls } = await this.store.listCalls(ownerGuid, undefined, 200, 0);
    const zeroEnded = calls.filter((c) => c.cost_usd === 0 && c.outcome !== 'in_progress' && c.duration_seconds > 0);
    return this.syncOwnerCallCosts(ownerGuid, zeroEnded, { pages: 10, pageSize: 100 });
  }

  async listCalls(ownerGuid: string, instanceGuid?: string, limit = 50, offset = 0): Promise<{ calls: CallRecord[]; total: number }> {
    if (instanceGuid) this.assertGuid(instanceGuid, 'instance_guid');
    const initial = await this.store.listCalls(ownerGuid, instanceGuid, limit, offset);
    // Only check brand-new ended calls (< 3 min old) inline so normal Calls page loads stay instant (< 10ms)
    const recentCutoffMs = Date.now() - 3 * 60 * 1000;
    const recentZero = initial.calls.filter(
      (c) =>
        c.cost_usd === 0 &&
        c.outcome !== 'in_progress' &&
        c.duration_seconds > 0 &&
        Date.parse(c.started_at) >= recentCutoffMs,
    );
    if (recentZero.length === 0) return initial;

    try {
      const updated = await this.syncOwnerCallCosts(ownerGuid, recentZero, { pages: 1, pageSize: 50 });
      if (updated > 0) {
        return this.store.listCalls(ownerGuid, instanceGuid, limit, offset);
      }
    } catch {
      // Never fail listCalls if billing sync fails.
    }
    return initial;
  }

  async getCall(ownerGuid: string, callGuid: string): Promise<CallRecord> {
    this.assertGuid(callGuid, 'call_guid');
    const call = await this.store.getCall(callGuid);
    if (!call || call.owner_guid !== ownerGuid) {
      throw new AppProblemError('not-found', 'Call record not found.', 404);
    }
    return {
      call_guid: call.call_guid,
      instance_guid: call.instance_guid,
      owner_guid: call.owner_guid,
      started_at: call.started_at,
      ended_at: call.ended_at,
      duration_seconds: call.duration_seconds,
      direction: call.direction,
      outcome: call.outcome,
      cost_usd: call.cost_usd,
    };
  }

  private scheduleMinuteLimit(apiKey: string, callControlId: string, minutesPerCall: number): void {
    const ms = Math.max(1, minutesPerCall) * 60_000;
    const existing = this.activeMinuteTimers.get(callControlId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.activeMinuteTimers.delete(callControlId);
      void this.telnyx
        .speakAndHangup(apiKey, callControlId, 'We have reached the maximum call length. Goodbye.')
        .catch(() => {});
    }, ms);
    timer.unref();
    this.activeMinuteTimers.set(callControlId, timer);
  }

  async receiveCallEvent(params: {
    rawBody: Buffer;
    signature: string | undefined;
    timestamp: string | undefined;
    body: {
      data?: {
        event_type?: string;
        occurred_at?: string;
        payload?: Record<string, unknown>;
      };
    };
  }): Promise<{ accepted: boolean; action: 'answered' | 'refused_unlisted' | 'refused_limit' | 'ended' | 'ignored'; call_guid: string | null }> {
    const payload = params.body?.data?.payload ?? {};
    const eventType = params.body?.data?.event_type ?? '';
    const callControlId = typeof payload.call_control_id === 'string' ? payload.call_control_id : '';
    const callSessionId = typeof payload.call_session_id === 'string' ? payload.call_session_id : '';
    const toNumber = typeof payload.to === 'string' ? payload.to : '';
    const fromNumber = typeof payload.from === 'string' ? payload.from : '';
    const directionRaw = typeof payload.direction === 'string' ? payload.direction : 'incoming';
    const direction: 'inbound' | 'outbound' =
      directionRaw === 'outgoing' || directionRaw === 'outbound' ? 'outbound' : 'inbound';

    const parsedClientState = (() => {
      if (typeof payload.client_state !== 'string' || !payload.client_state) return null;
      try {
        return JSON.parse(Buffer.from(payload.client_state, 'base64').toString('utf8')) as {
          transfer_parent_ccid?: string;
          call_guid?: string;
          instance_guid?: string;
          hangup_after_speak?: boolean;
        };
      } catch {
        return null;
      }
    })();

    const sessionParent = callSessionId ? this.sessionToParentCall.get(callSessionId) ?? null : null;
    const existingCall = callControlId ? await this.store.findCallByControlId(callControlId) : null;
    let rec: StoredReceptionist | null = existingCall
      ? await this.store.getReceptionist(existingCall.instance_guid)
      : null;

    if (!rec && parsedClientState?.instance_guid) {
      rec = await this.store.getReceptionist(parsedClientState.instance_guid);
    }
    if (!rec && sessionParent?.instanceGuid) {
      rec = await this.store.getReceptionist(sessionParent.instanceGuid);
    }
    if (!rec && toNumber) {
      rec = await this.store.findActiveReceptionistByPhone(toNumber);
    }
    if (!rec && fromNumber) {
      rec = await this.store.findActiveReceptionistByPhone(fromNumber);
    }

    if (!rec) {
      if (!verifyTelnyxSignature(params.rawBody, params.signature, params.timestamp, this.config.telnyxPublicKey)) {
        throw new AppProblemError('invalid-signature', 'Invalid or missing Telnyx webhook signature.', 401);
      }
      return { accepted: true, action: 'ignored', call_guid: null };
    }

    // Check against the account of the Phone (SOW 5) or SOW 00-04 telnyx_connections
    let creds: {
      apiKey: string;
      publicKey: string;
      allowedTestCallers: string[] | null;
    };
    try {
      creds = await this.resolveOwnerTelephonyCredentials(rec.owner_guid, rec.phone_guid);
    } catch {
      throw new AppProblemError('invalid-signature', 'No active account for this Phone.', 401);
    }

    if (!verifyTelnyxSignature(params.rawBody, params.signature, params.timestamp, creds.publicKey)) {
      throw new AppProblemError('invalid-signature', 'Invalid or missing Telnyx webhook signature.', 401);
    }

    if (eventType === 'call.initiated' && direction === 'inbound') {
      let isTestCaller = false;
      if (fromNumber) {
        if (creds.allowedTestCallers !== null) {
          try {
            const norm = normalizePhoneNumber(fromNumber);
            isTestCaller = creds.allowedTestCallers.includes(norm);
          } catch {
            isTestCaller = false;
          }
        } else {
          isTestCaller = Boolean(await this.store.findTestCallerByPhone(rec.owner_guid, fromNumber));
        }
      }

      if (!isTestCaller) {
        const refusedCallGuid = uuidv7();
        await this.store.createCall({
          call_guid: refusedCallGuid,
          instance_guid: rec.instance_guid,
          owner_guid: rec.owner_guid,
          telnyx_call_control_id: callControlId || null,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_seconds: 0,
          direction: 'inbound',
          outcome: 'refused',
          cost_usd: 0,
        });
        if (callControlId) {
          await this.telnyx.speakAndHangup(creds.apiKey, callControlId, UNLISTED_OR_LIMIT_SENTENCE);
        }
        await this.events.emit(
          buildEvent({
            name: 'call.refused',
            outcome: 'refused',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: null,
            data: { reason: 'caller-not-on-test-list' },
          }),
        );
        return { accepted: true, action: 'refused_unlisted', call_guid: refusedCallGuid };
      }

      const limitHit = await this.checkLimits(rec);
      if (limitHit) {
        const refusedCallGuid = uuidv7();
        await this.store.createCall({
          call_guid: refusedCallGuid,
          instance_guid: rec.instance_guid,
          owner_guid: rec.owner_guid,
          telnyx_call_control_id: callControlId || null,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_seconds: 0,
          direction: 'inbound',
          outcome: 'refused',
          cost_usd: 0,
        });
        if (callControlId) {
          await this.telnyx.speakAndHangup(creds.apiKey, callControlId, UNLISTED_OR_LIMIT_SENTENCE);
        }
        await this.events.emit(
          buildEvent({
            name: 'call.refused',
            outcome: 'refused',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: null,
            data: { reason: limitHit },
          }),
        );
        return { accepted: true, action: 'refused_limit', call_guid: refusedCallGuid };
      }

      const callGuid = uuidv7();
      await this.store.createCall({
        call_guid: callGuid,
        instance_guid: rec.instance_guid,
        owner_guid: rec.owner_guid,
        telnyx_call_control_id: callControlId || null,
        started_at: new Date().toISOString(),
        ended_at: null,
        duration_seconds: 0,
        direction: 'inbound',
        outcome: 'in_progress',
        cost_usd: 0,
      });

      if (callControlId) {
        if (callSessionId) {
          this.callGuidToSessionId.set(callGuid, callSessionId);
          this.sessionToParentCall.set(callSessionId, {
            parentCcid: callControlId,
            callGuid,
            instanceGuid: rec.instance_guid,
          });
        }
        await this.telnyx.answerCall(creds.apiKey, callControlId, JSON.stringify({ call_guid: callGuid }));
      }

      await this.events.emit(
        buildEvent({
          name: 'call.answered',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: null,
          data: { call_guid: callGuid, direction: 'inbound' },
        }),
      );
      return { accepted: true, action: 'answered', call_guid: callGuid };
    }

    if (eventType === 'call.answered' && existingCall && existingCall.outcome === 'in_progress') {
      if (callControlId) {
        if (callSessionId && !this.sessionToParentCall.has(callSessionId)) {
          this.sessionToParentCall.set(callSessionId, {
            parentCcid: callControlId,
            callGuid: existingCall.call_guid,
            instanceGuid: rec.instance_guid,
          });
        }
        await this.telnyx.startAssistantOnCall(creds.apiKey, callControlId, rec.telnyx_assistant_id);
        this.scheduleMinuteLimit(creds.apiKey, callControlId, rec.template_json.limits.minutes_per_call);
      }
      return { accepted: true, action: 'answered', call_guid: existingCall.call_guid };
    }

    if (
      (eventType === 'call.machine.detection.ended' || eventType === 'call.machine.greeting.ended') &&
      existingCall
    ) {
      const amdResult = typeof payload.result === 'string' ? payload.result.toLowerCase() : '';
      if (callControlId && (amdResult === 'machine' || amdResult === 'fax' || amdResult.startsWith('machine_'))) {
        await this.telnyx.hangupCall(creds.apiKey, callControlId).catch(() => {});
      }
      return { accepted: true, action: 'ended', call_guid: existingCall.call_guid };
    }

    if (eventType === 'call.bridged') {
      const parentCcid = parsedClientState?.transfer_parent_ccid ?? sessionParent?.parentCcid;
      if (parentCcid && (parsedClientState?.transfer_parent_ccid || this.transferredParents.has(parentCcid))) {
        this.bridgedTransferParents.add(parentCcid);
      }
      return {
        accepted: true,
        action: 'ignored',
        call_guid: parsedClientState?.call_guid ?? sessionParent?.callGuid ?? existingCall?.call_guid ?? null,
      };
    }

    if (eventType === 'call.speak.ended' && parsedClientState?.hangup_after_speak && callControlId) {
      await this.telnyx.hangupCall(creds.apiKey, callControlId).catch(() => {});
      return { accepted: true, action: 'ended', call_guid: parsedClientState.call_guid ?? existingCall?.call_guid ?? null };
    }

    // Handle transfer target leg (Leg B) hanging up busy / unanswered / rejected / ended after talk.
    const legBParentCcid = parsedClientState?.transfer_parent_ccid ?? sessionParent?.parentCcid;
    const isTransferLegB =
      eventType === 'call.hangup' &&
      Boolean(legBParentCcid) &&
      Boolean(callControlId) &&
      legBParentCcid !== callControlId &&
      Boolean(parsedClientState?.transfer_parent_ccid || (legBParentCcid && this.transferredParents.has(legBParentCcid)));
    if (isTransferLegB && legBParentCcid) {
      const wasBridged = this.bridgedTransferParents.has(legBParentCcid);
      this.bridgedTransferParents.delete(legBParentCcid);
      this.transferredParents.delete(legBParentCcid);
      const targetCallGuid = parsedClientState?.call_guid ?? sessionParent?.callGuid ?? null;

      const message = wasBridged
        ? 'The owner has ended the call. Thank you for calling, goodbye.'
        : 'Our owner is busy or unavailable right now and could not take your call. Please try again later. Goodbye.';
      const speakState = JSON.stringify({
        instance_guid: rec.instance_guid,
        call_guid: targetCallGuid ?? undefined,
        hangup_after_speak: true,
      });
      try {
        await this.telnyx.speakOnActiveCall(creds.apiKey, legBParentCcid, message, speakState);
      } catch {
        await this.telnyx.hangupCall(creds.apiKey, legBParentCcid).catch(() => {});
      }
      return { accepted: true, action: 'ended', call_guid: targetCallGuid };
    }

    if (eventType === 'call.cost' && existingCall) {
      const totalCostRaw =
        payload.total_cost ?? payload.cost_usd ?? (payload.cost as { amount?: unknown } | undefined)?.amount;
      const costUsd = typeof totalCostRaw === 'number' ? totalCostRaw : Number(totalCostRaw ?? existingCall.cost_usd);
      if (Number.isFinite(costUsd) && costUsd >= 0) {
        await this.store.updateCall({ callGuid: existingCall.call_guid, costUsd });
      }
      return { accepted: true, action: 'ignored', call_guid: existingCall.call_guid };
    }

    if (eventType === 'call.hangup' && existingCall) {
      this.bridgedTransferParents.delete(callControlId);
      this.transferredParents.delete(callControlId);
      if (callSessionId) {
        this.sessionToParentCall.delete(callSessionId);
      }
      const timer = this.activeMinuteTimers.get(callControlId);
      if (timer) {
        clearTimeout(timer);
        this.activeMinuteTimers.delete(callControlId);
      }
      if (existingCall.outcome === 'refused') {
        return { accepted: true, action: 'ignored', call_guid: existingCall.call_guid };
      }

      const endedAt = params.body?.data?.occurred_at ?? new Date().toISOString();
      const durationFromPayload = typeof payload.duration_seconds === 'number' ? payload.duration_seconds : null;
      const computedDuration = Math.max(
        0,
        Math.round((new Date(endedAt).getTime() - new Date(existingCall.started_at).getTime()) / 1000),
      );
      const durationSeconds = durationFromPayload ?? computedDuration;
      const costUsd = typeof payload.cost_usd === 'number' ? payload.cost_usd : existingCall.cost_usd;

      await this.store.updateCall({
        callGuid: existingCall.call_guid,
        endedAt,
        durationSeconds,
        outcome: existingCall.outcome === 'transferred' ? 'transferred' : 'completed',
        costUsd,
      });

      await this.events.emit(
        buildEvent({
          name: 'call.ended',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: null,
          data: {
            call_guid: existingCall.call_guid,
            direction: existingCall.direction,
            seconds: durationSeconds,
            cost_usd: costUsd,
          },
        }),
      );

      if (costUsd === 0) {
        this.scheduleDetailCostSync(rec.owner_guid, rec.phone_guid ?? null, existingCall.call_guid);
      }

      return { accepted: true, action: 'ended', call_guid: existingCall.call_guid };
    }

    return { accepted: true, action: 'ignored', call_guid: existingCall?.call_guid ?? null };
  }

  private async resolveToolCallContext(params: {
    instanceGuid?: string;
    callGuid?: string;
    callControlId?: string;
  }): Promise<{ instanceGuid: string; callGuid: string }> {
    let instanceGuid = params.instanceGuid?.trim() || '';
    let callGuid = params.callGuid?.trim() || '';

    if ((!instanceGuid || !callGuid) && params.callControlId) {
      const byCcid = await this.store.findCallByControlId(params.callControlId.trim());
      if (byCcid) {
        instanceGuid = instanceGuid || byCcid.instance_guid;
        callGuid = callGuid || byCcid.call_guid;
      }
    }

    if (!instanceGuid || !callGuid) {
      throw new AppProblemError(
        'rule-violation',
        'Bookings and transfers are only permitted during an active voice call.',
        400,
      );
    }

    this.assertGuid(instanceGuid, 'instance_guid');
    this.assertGuid(callGuid, 'call_guid');
    return { instanceGuid, callGuid };
  }

  private async fetchCalnodeSlotsRange(eventSlug: string, start: Date, end: Date): Promise<Array<{ start: string }>> {
    const url = `${this.config.calnodeUrl}/v1/event-types/${encodeURIComponent(eventSlug)}/slots?start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = (await res.json()) as { slots?: Array<{ start: string }> };
    return data.slots ?? [];
  }

  private async fetchNextOpenSlotsText(
    eventSlug: string,
    timezone: string,
    requestedStartTime?: string,
  ): Promise<string> {
    try {
      const now = new Date();
      const weekdayShort = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(now);
      const weekdayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
      const dayOfWeek = weekdayMap[weekdayShort] ?? 1;
      const daysUntilEndOfNextWeek = 7 - dayOfWeek + 8;

      const week1End = new Date(now.getTime() + 7 * 24 * 3600_000);
      const week2End = new Date(now.getTime() + daysUntilEndOfNextWeek * 24 * 3600_000);

      const dayKeyFmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      const todayKey = dayKeyFmt.format(now);
      const [ty, tm, td] = todayKey.split('-').map(Number);
      const endOfNextWeekKey = new Date(Date.UTC(ty, tm - 1, td + (7 - dayOfWeek + 7))).toISOString().slice(0, 10);

      const rangeQueries: Array<Promise<Array<{ start: string }>>> = [
        this.fetchCalnodeSlotsRange(eventSlug, now, week1End),
        this.fetchCalnodeSlotsRange(eventSlug, week1End, week2End),
      ];

      const reqDate = requestedStartTime ? new Date(requestedStartTime) : null;
      const hasValidFutureReq = Boolean(
        reqDate && !Number.isNaN(reqDate.getTime()) && reqDate.getTime() >= now.getTime() - 24 * 3600_000,
      );
      const requestedDayKey = hasValidFutureReq && reqDate ? dayKeyFmt.format(reqDate) : null;

      if (hasValidFutureReq && reqDate && reqDate.getTime() > week2End.getTime()) {
        const reqWinStart = new Date(Math.max(now.getTime(), reqDate.getTime() - 24 * 3600_000));
        const reqWinEnd = new Date(reqDate.getTime() + 36 * 3600_000);
        rangeQueries.push(this.fetchCalnodeSlotsRange(eventSlug, reqWinStart, reqWinEnd));
      }

      const settled = await Promise.allSettled(rangeQueries);
      const seen = new Set<string>();
      const rawSlots: Array<{ start: string }> = [];
      for (const r of settled) {
        if (r.status !== 'fulfilled') continue;
        for (const s of r.value) {
          if (s.start && !seen.has(s.start)) {
            seen.add(s.start);
            rawSlots.push(s);
          }
        }
      }
      rawSlots.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
      if (rawSlots.length === 0) return '';

      const dayLabelFmt = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      });
      const timeFmt = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      });

      const byDay = new Map<string, { label: string; slots: Array<{ start: string; timeText: string }> }>();
      for (const s of rawSlots) {
        const dt = new Date(s.start);
        const dayKey = dayKeyFmt.format(dt);
        let entry = byDay.get(dayKey);
        if (!entry) {
          entry = { label: dayLabelFmt.format(dt), slots: [] };
          byDay.set(dayKey, entry);
        }
        entry.slots.push({ start: s.start, timeText: timeFmt.format(dt) });
      }

      const parts: string[] = [];
      if (requestedDayKey && byDay.has(requestedDayKey)) {
        const reqEntry = byDay.get(requestedDayKey)!;
        const reqTimes = reqEntry.slots.slice(0, 8).map((s) => `${s.timeText} [${s.start}]`).join(', ');
        parts.push(`Open slots on requested date ${reqEntry.label}: ${reqTimes}`);
      }

      const daySummaries: string[] = [];
      for (const [dayKey, entry] of byDay) {
        if (dayKey > endOfNextWeekKey || entry.slots.length === 0) continue;
        const first = entry.slots[0];
        const last = entry.slots[entry.slots.length - 1];
        const mid = entry.slots[Math.floor(entry.slots.length / 2)];
        if (entry.slots.length === 1) {
          daySummaries.push(`${entry.label}: ${first.timeText} [${first.start}]`);
        } else {
          daySummaries.push(
            `${entry.label}: ${first.timeText} to ${last.timeText} (${entry.slots.length} open slots, e.g. ${first.timeText} [${first.start}], ${mid.timeText} [${mid.start}])`,
          );
        }
      }

      if (daySummaries.length > 0) {
        parts.push(`Current & next week availability (${timezone}): ${daySummaries.join('; ')}`);
      }
      return parts.join('. ');
    } catch {
      return '';
    }
  }

  async bookConsultation(params: {
    instanceGuid?: string;
    callGuid?: string;
    callControlId?: string;
    idempotencyKey: string;
    callerName: string;
    callerEmail: string;
    startTime: string;
    notes?: string;
  }): Promise<{ status: 'booked' | 'failed'; booking_id: string | null; event: string; timezone: string; start_time: string; message: string | null }> {
    const ctx = await this.resolveToolCallContext(params);

    const rec = await this.store.getReceptionist(ctx.instanceGuid);
    if (!rec) {
      throw new AppProblemError('not-found', 'Receptionist not found.', 404);
    }
    await this.assertNotRemovedPhone(rec);

    const eventSlug = rec.template_json.calendar.event;
    const timezone = rec.template_json.calendar.timezone;

    const requestedMs = Date.parse(params.startTime);
    if (!Number.isNaN(requestedMs) && requestedMs < Date.now() - 60_000) {
      await this.events.emit(
        buildEvent({
          name: 'booking.made',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      const openSlots = await this.fetchNextOpenSlotsText(eventSlug, timezone, params.startTime);
      return {
        status: 'failed',
        booking_id: null,
        event: eventSlug,
        timezone,
        start_time: params.startTime,
        message: openSlots
          ? `Requested time ${params.startTime} is in the past (current UTC time is ${new Date().toISOString()}). Available open slots: ${openSlots}`
          : `Requested time ${params.startTime} is in the past (current UTC time is ${new Date().toISOString()}).`,
      };
    }

    try {
      const res = await fetch(this.config.n8nBookingWebhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.config.n8nWebhookSecret ? { 'X-Webhook-Secret': this.config.n8nWebhookSecret } : {}),
        },
        body: JSON.stringify({
          idempotency_key: params.idempotencyKey,
          event_type_slug: eventSlug,
          start_at: params.startTime,
          name: params.callerName,
          email: params.callerEmail,
          timezone,
          notes: params.notes ?? '',
        }),
      });

      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; booking?: { id?: string }; error?: string };
      if (!res.ok || body.ok === false) {
        await this.events.emit(
          buildEvent({
            name: 'booking.made',
            outcome: 'failed',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            data: { call_guid: ctx.callGuid },
          }),
        );
        const openSlots = await this.fetchNextOpenSlotsText(eventSlug, timezone, params.startTime);
        const baseMsg = body.error ?? `Booking webhook failed (${res.status}).`;
        return {
          status: 'failed',
          booking_id: null,
          event: eventSlug,
          timezone,
          start_time: params.startTime,
          message: openSlots ? `${baseMsg} Available open slots: ${openSlots}` : baseMsg,
        };
      }

      await this.events.emit(
        buildEvent({
          name: 'booking.made',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      return {
        status: 'booked',
        booking_id: body.booking?.id ?? null,
        event: eventSlug,
        timezone,
        start_time: params.startTime,
        message: null,
      };
    } catch (err) {
      await this.events.emit(
        buildEvent({
          name: 'booking.made',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      return {
        status: 'failed',
        booking_id: null,
        event: eventSlug,
        timezone,
        start_time: params.startTime,
        message: (err as Error).message,
      };
    }
  }

  async transferCall(params: {
    instanceGuid?: string;
    callGuid?: string;
    callControlId?: string;
    targetId: string;
  }): Promise<{ status: 'transferred' | 'failed'; call_guid: string; target_id: string; message: string | null }> {
    const ctx = await this.resolveToolCallContext(params);

    const rec = await this.store.getReceptionist(ctx.instanceGuid);
    if (!rec) {
      throw new AppProblemError('not-found', 'Receptionist not found.', 404);
    }
    await this.assertNotRemovedPhone(rec);

    if (!rec.template_json.transfer_to.includes(params.targetId)) {
      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      throw new AppProblemError('rule-violation', `Target "${params.targetId}" is not in transfer_to.`, 400);
    }

    const creds = await this.resolveOwnerTelephonyCredentials(rec.owner_guid, rec.phone_guid);
    const targetNumber = creds.transferTargets[params.targetId];
    if (!targetNumber) {
      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      throw new AppProblemError('rule-violation', `No telephone number is configured for target "${params.targetId}".`, 400);
    }

    const call = await this.store.getCall(ctx.callGuid);
    if (!call || !call.telnyx_call_control_id) {
      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      throw new AppProblemError('not-found', 'Active call control session not found.', 404);
    }

    try {
      const transferState = JSON.stringify({
        transfer_parent_ccid: call.telnyx_call_control_id,
        call_guid: call.call_guid,
        instance_guid: rec.instance_guid,
      });
      this.transferredParents.add(call.telnyx_call_control_id);
      await this.telnyx.transferCall(creds.apiKey, call.telnyx_call_control_id, targetNumber, transferState);
      await this.store.updateCall({ callGuid: call.call_guid, outcome: 'transferred' });

      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );

      return {
        status: 'transferred',
        call_guid: ctx.callGuid,
        target_id: params.targetId,
        message: null,
      };
    } catch (err) {
      this.transferredParents.delete(call.telnyx_call_control_id);
      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      return {
        status: 'failed',
        call_guid: ctx.callGuid,
        target_id: params.targetId,
        message: (err as Error).message,
      };
    }
  }
}
