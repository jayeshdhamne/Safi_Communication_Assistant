// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import pg from 'pg';
import type {
  CallRecord,
  ChangeRecord,
  ChatterSessionRecord,
  OutboundCallRequestRecord,
  PhoneReport,
  PhoneTemplate,
  ReceptionistTemplate,
  StoredCallRecord,
  StoredPhoneAccount,
  StoredPhoneRecord,
  StoredReceptionist,
  StoredWhatsAppCode,
  TelnyxConnectionRecord,
  TestCallerRecord,
} from './types.js';

const { Pool } = pg;

export interface Store {
  upsertTelnyxConnection(rec: TelnyxConnectionRecord): Promise<TelnyxConnectionRecord>;
  getTelnyxConnection(ownerGuid: string): Promise<TelnyxConnectionRecord | null>;

  upsertTestCaller(rec: TestCallerRecord): Promise<TestCallerRecord>;
  listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]>;
  getTestCaller(ownerGuid: string, testCallerId: string): Promise<TestCallerRecord | null>;
  findTestCallerByPhone(ownerGuid: string, phoneNumber: string): Promise<TestCallerRecord | null>;

  createReceptionist(rec: StoredReceptionist): Promise<StoredReceptionist>;
  getReceptionist(instanceGuid: string): Promise<StoredReceptionist | null>;
  listReceptionists(ownerGuid: string): Promise<StoredReceptionist[]>;
  findActiveReceptionistByPhone(phoneNumber: string): Promise<StoredReceptionist | null>;
  findReceptionistByAssistantId(assistantId: string): Promise<StoredReceptionist | null>;
  markReceptionistSuperseded(instanceGuid: string): Promise<void>;
  markReceptionistsByPhoneGuidInactive(phoneGuid: string): Promise<void>;

  createChange(rec: ChangeRecord): Promise<ChangeRecord>;
  getChange(changeGuid: string): Promise<ChangeRecord | null>;
  listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]>;
  updateChangeDecision(params: {
    changeGuid: string;
    status: 'approved' | 'rejected';
    newTemplateGuid: string | null;
    newInstanceGuid: string | null;
    decidedAt: string;
  }): Promise<ChangeRecord>;

  createOutboundRequest(rec: OutboundCallRequestRecord): Promise<OutboundCallRequestRecord>;
  getOutboundRequest(requestGuid: string): Promise<OutboundCallRequestRecord | null>;
  listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]>;
  updateOutboundRequest(params: {
    requestGuid: string;
    status: 'approved' | 'placed' | 'refused';
    callGuid: string | null;
    approvedAt: string | null;
  }): Promise<OutboundCallRequestRecord>;

  createCall(rec: StoredCallRecord): Promise<StoredCallRecord>;
  getCall(callGuid: string): Promise<StoredCallRecord | null>;
  findCallByControlId(controlId: string): Promise<StoredCallRecord | null>;
  updateCall(params: {
    callGuid: string;
    endedAt?: string | null;
    durationSeconds?: number;
    outcome?: CallRecord['outcome'];
    costUsd?: number;
  }): Promise<StoredCallRecord>;
  listCalls(ownerGuid: string, instanceGuid?: string, limit?: number, offset?: number): Promise<{ calls: CallRecord[]; total: number }>;
  getTodayUsage(instanceGuid: string, utcDatePrefix: string): Promise<{ callsCount: number; totalCostUsd: number }>;

  getIdempotent(ownerGuid: string, operation: string, idempotencyKey: string): Promise<{ status: number; body: unknown } | null>;
  saveIdempotent(ownerGuid: string, operation: string, idempotencyKey: string, status: number, body: unknown): Promise<void>;

  // SOW 00/14/01: The Phone and Chatter
  upsertPhoneAccount(rec: StoredPhoneAccount): Promise<StoredPhoneAccount>;
  getPhoneAccount(customerGuid: string): Promise<StoredPhoneAccount | null>;
  listConnectedPhoneAccounts(): Promise<StoredPhoneAccount[]>;
  destroyPhoneAccountSecrets(customerGuid: string): Promise<void>;

  createPhone(rec: StoredPhoneRecord): Promise<StoredPhoneRecord>;
  updatePhone(rec: StoredPhoneRecord): Promise<StoredPhoneRecord>;
  getPhone(phoneGuid: string): Promise<StoredPhoneRecord | null>;
  getPhoneByIdempotencyKey(idempotencyKey: string): Promise<StoredPhoneRecord | null>;
  listPhones(customerGuid?: string): Promise<StoredPhoneRecord[]>;
  findActivePhoneByCustomer(customerGuid: string): Promise<StoredPhoneRecord | null>;
  findActivePhoneByNumber(phoneNumber: string): Promise<StoredPhoneRecord | null>;
  findRemovedPhoneNumbersByCustomer(customerGuid: string): Promise<string[]>;
  updatePhoneByReceptionist(params: {
    phoneGuid: string;
    receptionistGuid: string;
    receptionistTemplateGuid: string;
    telnyxAssistantId: string;
    receptionistTemplateJson: ReceptionistTemplate;
  }): Promise<void>;

  upsertWhatsAppCode(rec: StoredWhatsAppCode): Promise<void>;
  getWhatsAppCode(phoneGuid: string): Promise<StoredWhatsAppCode | null>;
  deleteWhatsAppCode(phoneGuid: string): Promise<void>;

  getChatterSession(phoneGuid: string, senderHash: string): Promise<ChatterSessionRecord | null>;
  upsertChatterSession(rec: ChatterSessionRecord): Promise<ChatterSessionRecord>;

  getChatterDailyCount(phoneGuid: string, localDate: string): Promise<number>;
  incrementChatterDailyCount(phoneGuid: string, localDate: string): Promise<number>;

  markMessageEventProcessed(phoneGuid: string, messageId: string): Promise<boolean>;
}

function toIso(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      ssl: connectionString.includes('supabase.com') ? { rejectUnauthorized: false } : undefined,
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async upsertTelnyxConnection(rec: TelnyxConnectionRecord): Promise<TelnyxConnectionRecord> {
    const res = await this.pool.query(
      `INSERT INTO telnyx_connections (owner_guid, encrypted_api_key, encrypted_public_key, phone_number, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_guid) DO UPDATE SET
         encrypted_api_key = EXCLUDED.encrypted_api_key,
         encrypted_public_key = COALESCE(EXCLUDED.encrypted_public_key, telnyx_connections.encrypted_public_key),
         phone_number = COALESCE(EXCLUDED.phone_number, telnyx_connections.phone_number),
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [rec.owner_guid, rec.encrypted_api_key, rec.encrypted_public_key, rec.phone_number, rec.updated_at],
    );
    const r = res.rows[0];
    return {
      owner_guid: r.owner_guid,
      encrypted_api_key: r.encrypted_api_key,
      encrypted_public_key: r.encrypted_public_key,
      phone_number: r.phone_number,
      updated_at: toIso(r.updated_at)!,
    };
  }

  async getTelnyxConnection(ownerGuid: string): Promise<TelnyxConnectionRecord | null> {
    const res = await this.pool.query(`SELECT * FROM telnyx_connections WHERE owner_guid = $1`, [ownerGuid]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      owner_guid: r.owner_guid,
      encrypted_api_key: r.encrypted_api_key,
      encrypted_public_key: r.encrypted_public_key,
      phone_number: r.phone_number,
      updated_at: toIso(r.updated_at)!,
    };
  }

  async upsertTestCaller(rec: TestCallerRecord): Promise<TestCallerRecord> {
    const res = await this.pool.query(
      `INSERT INTO test_callers (test_caller_id, owner_guid, label, phone_number, agreed_in_writing, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (owner_guid, phone_number) DO UPDATE SET
         label = EXCLUDED.label,
         agreed_in_writing = EXCLUDED.agreed_in_writing
       RETURNING *`,
      [rec.test_caller_id, rec.owner_guid, rec.label, rec.phone_number, rec.agreed_in_writing, rec.created_at],
    );
    const r = res.rows[0];
    return {
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    };
  }

  async listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM test_callers WHERE owner_guid = $1 ORDER BY created_at ASC`,
      [ownerGuid],
    );
    return res.rows.map((r) => ({
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    }));
  }

  async getTestCaller(ownerGuid: string, testCallerId: string): Promise<TestCallerRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM test_callers WHERE owner_guid = $1 AND test_caller_id = $2`,
      [ownerGuid, testCallerId],
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    };
  }

  async findTestCallerByPhone(ownerGuid: string, phoneNumber: string): Promise<TestCallerRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM test_callers WHERE owner_guid = $1 AND phone_number = $2 AND agreed_in_writing = TRUE`,
      [ownerGuid, phoneNumber],
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    };
  }

  private mapReceptionist(r: pg.QueryResultRow): StoredReceptionist {
    return {
      instance_guid: r.instance_guid,
      template_guid: r.template_guid,
      parent_template_guid: r.parent_template_guid,
      owner_guid: r.owner_guid,
      phone_guid: r.phone_guid ?? null,
      name: r.name,
      telnyx_assistant_id: r.telnyx_assistant_id,
      phone_number: r.phone_number,
      template_json: r.template_json as ReceptionistTemplate,
      status: r.status,
      active: r.active,
      recording: 'off',
      created_at: toIso(r.created_at)!,
    };
  }

  async createReceptionist(rec: StoredReceptionist): Promise<StoredReceptionist> {
    const res = await this.pool.query(
      `INSERT INTO receptionists
         (instance_guid, template_guid, parent_template_guid, owner_guid, phone_guid, name, telnyx_assistant_id, phone_number, template_json, status, active, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [
        rec.instance_guid,
        rec.template_guid,
        rec.parent_template_guid,
        rec.owner_guid,
        rec.phone_guid ?? null,
        rec.name,
        rec.telnyx_assistant_id,
        rec.phone_number,
        JSON.stringify(rec.template_json),
        rec.status,
        rec.active,
        rec.created_at,
      ],
    );
    return this.mapReceptionist(res.rows[0]);
  }

  async getReceptionist(instanceGuid: string): Promise<StoredReceptionist | null> {
    const res = await this.pool.query(`SELECT * FROM receptionists WHERE instance_guid = $1`, [instanceGuid]);
    return res.rows[0] ? this.mapReceptionist(res.rows[0]) : null;
  }

  async listReceptionists(ownerGuid: string): Promise<StoredReceptionist[]> {
    const res = await this.pool.query(
      `SELECT * FROM receptionists WHERE owner_guid = $1 ORDER BY created_at DESC`,
      [ownerGuid],
    );
    return res.rows.map((r) => this.mapReceptionist(r));
  }

  async findActiveReceptionistByPhone(phoneNumber: string): Promise<StoredReceptionist | null> {
    const res = await this.pool.query(
      `SELECT * FROM receptionists WHERE phone_number = $1 AND active = TRUE ORDER BY created_at DESC LIMIT 1`,
      [phoneNumber],
    );
    return res.rows[0] ? this.mapReceptionist(res.rows[0]) : null;
  }

  async findReceptionistByAssistantId(assistantId: string): Promise<StoredReceptionist | null> {
    const res = await this.pool.query(
      `SELECT * FROM receptionists WHERE telnyx_assistant_id = $1 LIMIT 1`,
      [assistantId],
    );
    return res.rows[0] ? this.mapReceptionist(res.rows[0]) : null;
  }

  async markReceptionistSuperseded(instanceGuid: string): Promise<void> {
    await this.pool.query(
      `UPDATE receptionists SET status = 'superseded', active = FALSE WHERE instance_guid = $1`,
      [instanceGuid],
    );
  }

  async markReceptionistsByPhoneGuidInactive(phoneGuid: string): Promise<void> {
    await this.pool.query(
      `UPDATE receptionists SET status = 'superseded', active = FALSE WHERE phone_guid = $1`,
      [phoneGuid],
    );
  }

  private mapChange(r: pg.QueryResultRow): ChangeRecord {
    return {
      change_guid: r.change_guid,
      instance_guid: r.instance_guid,
      template_guid: r.template_guid,
      owner_guid: r.owner_guid,
      field: r.field,
      greeting: r.greeting,
      knowledge: r.knowledge,
      reason: r.reason,
      status: r.status,
      new_template_guid: r.new_template_guid,
      new_instance_guid: r.new_instance_guid,
      created_at: toIso(r.created_at)!,
      decided_at: toIso(r.decided_at),
    };
  }

  async createChange(rec: ChangeRecord): Promise<ChangeRecord> {
    const res = await this.pool.query(
      `INSERT INTO proposed_changes
         (change_guid, instance_guid, template_guid, owner_guid, field, greeting, knowledge, reason, status, new_template_guid, new_instance_guid, created_at, decided_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        rec.change_guid,
        rec.instance_guid,
        rec.template_guid,
        rec.owner_guid,
        rec.field,
        rec.greeting,
        rec.knowledge ? JSON.stringify(rec.knowledge) : null,
        rec.reason,
        rec.status,
        rec.new_template_guid,
        rec.new_instance_guid,
        rec.created_at,
        rec.decided_at,
      ],
    );
    return this.mapChange(res.rows[0]);
  }

  async getChange(changeGuid: string): Promise<ChangeRecord | null> {
    const res = await this.pool.query(`SELECT * FROM proposed_changes WHERE change_guid = $1`, [changeGuid]);
    return res.rows[0] ? this.mapChange(res.rows[0]) : null;
  }

  async listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]> {
    const res = instanceGuid
      ? await this.pool.query(
          `SELECT * FROM proposed_changes WHERE owner_guid = $1 AND instance_guid = $2 ORDER BY created_at DESC`,
          [ownerGuid, instanceGuid],
        )
      : await this.pool.query(
          `SELECT * FROM proposed_changes WHERE owner_guid = $1 ORDER BY created_at DESC`,
          [ownerGuid],
        );
    return res.rows.map((r) => this.mapChange(r));
  }

  async updateChangeDecision(params: {
    changeGuid: string;
    status: 'approved' | 'rejected';
    newTemplateGuid: string | null;
    newInstanceGuid: string | null;
    decidedAt: string;
  }): Promise<ChangeRecord> {
    const res = await this.pool.query(
      `UPDATE proposed_changes
       SET status = $2, new_template_guid = $3, new_instance_guid = $4, decided_at = $5
       WHERE change_guid = $1
       RETURNING *`,
      [params.changeGuid, params.status, params.newTemplateGuid, params.newInstanceGuid, params.decidedAt],
    );
    return this.mapChange(res.rows[0]);
  }

  private mapOutbound(r: pg.QueryResultRow): OutboundCallRequestRecord {
    return {
      request_guid: r.request_guid,
      instance_guid: r.instance_guid,
      owner_guid: r.owner_guid,
      test_caller_id: r.test_caller_id,
      reason: r.reason,
      status: r.status,
      call_guid: r.call_guid,
      created_at: toIso(r.created_at)!,
      approved_at: toIso(r.approved_at),
    };
  }

  async createOutboundRequest(rec: OutboundCallRequestRecord): Promise<OutboundCallRequestRecord> {
    const res = await this.pool.query(
      `INSERT INTO outbound_call_requests
         (request_guid, instance_guid, owner_guid, test_caller_id, reason, status, call_guid, created_at, approved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [
        rec.request_guid,
        rec.instance_guid,
        rec.owner_guid,
        rec.test_caller_id,
        rec.reason,
        rec.status,
        rec.call_guid,
        rec.created_at,
        rec.approved_at,
      ],
    );
    return this.mapOutbound(res.rows[0]);
  }

  async getOutboundRequest(requestGuid: string): Promise<OutboundCallRequestRecord | null> {
    const res = await this.pool.query(`SELECT * FROM outbound_call_requests WHERE request_guid = $1`, [requestGuid]);
    return res.rows[0] ? this.mapOutbound(res.rows[0]) : null;
  }

  async listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]> {
    const res = instanceGuid
      ? await this.pool.query(
          `SELECT * FROM outbound_call_requests WHERE owner_guid = $1 AND instance_guid = $2 ORDER BY created_at DESC`,
          [ownerGuid, instanceGuid],
        )
      : await this.pool.query(
          `SELECT * FROM outbound_call_requests WHERE owner_guid = $1 ORDER BY created_at DESC`,
          [ownerGuid],
        );
    return res.rows.map((r) => this.mapOutbound(r));
  }

  async updateOutboundRequest(params: {
    requestGuid: string;
    status: 'approved' | 'placed' | 'refused';
    callGuid: string | null;
    approvedAt: string | null;
  }): Promise<OutboundCallRequestRecord> {
    const res = await this.pool.query(
      `UPDATE outbound_call_requests
       SET status = $2, call_guid = $3, approved_at = $4
       WHERE request_guid = $1
       RETURNING *`,
      [params.requestGuid, params.status, params.callGuid, params.approvedAt],
    );
    return this.mapOutbound(res.rows[0]);
  }

  private mapCall(r: pg.QueryResultRow): StoredCallRecord {
    return {
      call_guid: r.call_guid,
      instance_guid: r.instance_guid,
      owner_guid: r.owner_guid,
      telnyx_call_control_id: r.telnyx_call_control_id,
      started_at: toIso(r.started_at)!,
      ended_at: toIso(r.ended_at),
      duration_seconds: Number(r.duration_seconds),
      direction: r.direction,
      outcome: r.outcome,
      cost_usd: Number(r.cost_usd),
    };
  }

  async createCall(rec: StoredCallRecord): Promise<StoredCallRecord> {
    const res = await this.pool.query(
      `INSERT INTO calls
         (call_guid, instance_guid, owner_guid, telnyx_call_control_id, started_at, ended_at, duration_seconds, direction, outcome, cost_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        rec.call_guid,
        rec.instance_guid,
        rec.owner_guid,
        rec.telnyx_call_control_id,
        rec.started_at,
        rec.ended_at,
        rec.duration_seconds,
        rec.direction,
        rec.outcome,
        rec.cost_usd,
      ],
    );
    return this.mapCall(res.rows[0]);
  }

  async getCall(callGuid: string): Promise<StoredCallRecord | null> {
    const res = await this.pool.query(`SELECT * FROM calls WHERE call_guid = $1`, [callGuid]);
    return res.rows[0] ? this.mapCall(res.rows[0]) : null;
  }

  async findCallByControlId(controlId: string): Promise<StoredCallRecord | null> {
    const res = await this.pool.query(`SELECT * FROM calls WHERE telnyx_call_control_id = $1`, [controlId]);
    return res.rows[0] ? this.mapCall(res.rows[0]) : null;
  }

  async updateCall(params: {
    callGuid: string;
    endedAt?: string | null;
    durationSeconds?: number;
    outcome?: CallRecord['outcome'];
    costUsd?: number;
  }): Promise<StoredCallRecord> {
    const res = await this.pool.query(
      `UPDATE calls SET
         ended_at = COALESCE($2, ended_at),
         duration_seconds = COALESCE($3, duration_seconds),
         outcome = COALESCE($4, outcome),
         cost_usd = COALESCE($5, cost_usd)
       WHERE call_guid = $1
       RETURNING *`,
      [
        params.callGuid,
        params.endedAt ?? null,
        params.durationSeconds ?? null,
        params.outcome ?? null,
        params.costUsd ?? null,
      ],
    );
    return this.mapCall(res.rows[0]);
  }

  async listCalls(
    ownerGuid: string,
    instanceGuid?: string,
    limit = 50,
    offset = 0,
  ): Promise<{ calls: CallRecord[]; total: number }> {
    const countRes = instanceGuid
      ? await this.pool.query(
          `SELECT COUNT(*)::int AS total FROM calls WHERE owner_guid = $1 AND instance_guid = $2`,
          [ownerGuid, instanceGuid],
        )
      : await this.pool.query(`SELECT COUNT(*)::int AS total FROM calls WHERE owner_guid = $1`, [ownerGuid]);

    const rowsRes = instanceGuid
      ? await this.pool.query(
          `SELECT * FROM calls WHERE owner_guid = $1 AND instance_guid = $2 ORDER BY started_at DESC LIMIT $3 OFFSET $4`,
          [ownerGuid, instanceGuid, limit, offset],
        )
      : await this.pool.query(
          `SELECT * FROM calls WHERE owner_guid = $1 ORDER BY started_at DESC LIMIT $2 OFFSET $3`,
          [ownerGuid, limit, offset],
        );

    return {
      calls: rowsRes.rows.map((r) => {
        const c = this.mapCall(r);
        return {
          call_guid: c.call_guid,
          instance_guid: c.instance_guid,
          owner_guid: c.owner_guid,
          started_at: c.started_at,
          ended_at: c.ended_at,
          duration_seconds: c.duration_seconds,
          direction: c.direction,
          outcome: c.outcome,
          cost_usd: c.cost_usd,
        };
      }),
      total: Number(countRes.rows[0].total),
    };
  }

  async getTodayUsage(instanceGuid: string, utcDatePrefix: string): Promise<{ callsCount: number; totalCostUsd: number }> {
    const start = `${utcDatePrefix}T00:00:00.000Z`;
    const end = `${utcDatePrefix}T23:59:59.999Z`;
    const res = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(cost_usd), 0)::float AS total_cost
       FROM calls
       WHERE instance_guid = $1 AND started_at >= $2 AND started_at <= $3 AND outcome <> 'refused'`,
      [instanceGuid, start, end],
    );
    return {
      callsCount: Number(res.rows[0].cnt),
      totalCostUsd: Number(res.rows[0].total_cost),
    };
  }

  async getIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
  ): Promise<{ status: number; body: unknown } | null> {
    const res = await this.pool.query(
      `SELECT response_status, response_body FROM idempotency_keys
       WHERE owner_guid = $1 AND operation = $2 AND idempotency_key = $3`,
      [ownerGuid, operation, idempotencyKey],
    );
    if (res.rows.length === 0) return null;
    return { status: res.rows[0].response_status, body: res.rows[0].response_body };
  }

  async saveIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
    status: number,
    body: unknown,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO idempotency_keys (owner_guid, operation, idempotency_key, response_status, response_body)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_guid, operation, idempotency_key) DO NOTHING`,
      [ownerGuid, operation, idempotencyKey, status, JSON.stringify(body)],
    );
  }

  // SOW 00/14/01: Phone Accounts, Phones, WhatsApp Codes, Chatter

  private mapPhoneAccount(r: pg.QueryResultRow): StoredPhoneAccount {
    return {
      customer_guid: r.customer_guid,
      encrypted_api_key: r.encrypted_api_key,
      encrypted_public_key: r.encrypted_public_key,
      encrypted_people_json: r.encrypted_people_json,
      encrypted_test_callers_json: r.encrypted_test_callers_json,
      people_ids: (r.people_ids ?? []) as string[],
      test_callers_count: Number(r.test_callers_count ?? 0),
      key_held: Boolean(r.key_held),
      connected_at: toIso(r.connected_at)!,
      updated_at: toIso(r.updated_at)!,
    };
  }

  async upsertPhoneAccount(rec: StoredPhoneAccount): Promise<StoredPhoneAccount> {
    const res = await this.pool.query(
      `INSERT INTO phone_accounts
         (customer_guid, encrypted_api_key, encrypted_public_key, encrypted_people_json, encrypted_test_callers_json,
          people_ids, test_callers_count, key_held, connected_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (customer_guid) DO UPDATE SET
         encrypted_api_key = EXCLUDED.encrypted_api_key,
         encrypted_public_key = EXCLUDED.encrypted_public_key,
         encrypted_people_json = EXCLUDED.encrypted_people_json,
         encrypted_test_callers_json = EXCLUDED.encrypted_test_callers_json,
         people_ids = EXCLUDED.people_ids,
         test_callers_count = EXCLUDED.test_callers_count,
         key_held = EXCLUDED.key_held,
         connected_at = EXCLUDED.connected_at,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        rec.customer_guid,
        rec.encrypted_api_key,
        rec.encrypted_public_key,
        rec.encrypted_people_json,
        rec.encrypted_test_callers_json,
        JSON.stringify(rec.people_ids),
        rec.test_callers_count,
        rec.key_held,
        rec.connected_at,
        rec.updated_at,
      ],
    );
    return this.mapPhoneAccount(res.rows[0]);
  }

  async getPhoneAccount(customerGuid: string): Promise<StoredPhoneAccount | null> {
    const res = await this.pool.query(`SELECT * FROM phone_accounts WHERE customer_guid = $1`, [customerGuid]);
    return res.rows[0] ? this.mapPhoneAccount(res.rows[0]) : null;
  }

  async listConnectedPhoneAccounts(): Promise<StoredPhoneAccount[]> {
    const res = await this.pool.query(
      `SELECT * FROM phone_accounts WHERE key_held = TRUE ORDER BY connected_at DESC`,
    );
    return res.rows.map((r) => this.mapPhoneAccount(r));
  }

  async destroyPhoneAccountSecrets(customerGuid: string): Promise<void> {
    await this.pool.query(
      `UPDATE phone_accounts
       SET encrypted_api_key = NULL,
           encrypted_public_key = NULL,
           encrypted_people_json = NULL,
           encrypted_test_callers_json = NULL,
           people_ids = '[]'::jsonb,
           test_callers_count = 0,
           key_held = FALSE,
           updated_at = now()
       WHERE customer_guid = $1`,
      [customerGuid],
    );
  }

  private mapPhone(r: pg.QueryResultRow): StoredPhoneRecord {
    return {
      phone_guid: r.phone_guid,
      customer_guid: r.customer_guid,
      operator_guid: r.operator_guid,
      name: r.name,
      business_id: r.business_id,
      business_json: r.business_json ?? null,
      template_json: r.template_json as PhoneTemplate,
      receptionist_template_json: r.receptionist_template_json ?? null,
      status: r.status,
      step: r.step ?? null,
      steps_json: r.steps_json ?? [],
      failure: r.failure_json ?? null,
      number: r.number ?? null,
      telnyx_number_id: r.telnyx_number_id ?? null,
      telnyx_messaging_profile_id: r.telnyx_messaging_profile_id ?? null,
      telnyx_assistant_id: r.telnyx_assistant_id ?? null,
      chatter: r.chatter,
      chatter_switched_at: toIso(r.chatter_switched_at),
      template_guid: r.template_guid ?? null,
      receptionist_template_guid: r.receptionist_template_guid ?? null,
      receptionist_guid: r.receptionist_guid ?? null,
      instance_guid: r.instance_guid ?? null,
      idempotency_key: r.idempotency_key ?? null,
      request_sha256: r.request_sha256 ?? null,
      last_report_json: (r.last_report_json as PhoneReport | null) ?? null,
      made_at: toIso(r.made_at),
      removed_at: toIso(r.removed_at),
      created_at: toIso(r.created_at)!,
      updated_at: toIso(r.updated_at)!,
    };
  }

  async createPhone(rec: StoredPhoneRecord): Promise<StoredPhoneRecord> {
    const res = await this.pool.query(
      `INSERT INTO phones
         (phone_guid, customer_guid, operator_guid, name, business_id, business_json, template_json,
          receptionist_template_json, status, step, steps_json, failure_json, number, telnyx_number_id,
          telnyx_messaging_profile_id, telnyx_assistant_id, chatter, chatter_switched_at, template_guid,
          receptionist_template_guid, receptionist_guid, instance_guid, idempotency_key, request_sha256,
          last_report_json, made_at, removed_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
       RETURNING *`,
      [
        rec.phone_guid,
        rec.customer_guid,
        rec.operator_guid,
        rec.name,
        rec.business_id,
        rec.business_json ? JSON.stringify(rec.business_json) : null,
        JSON.stringify(rec.template_json),
        rec.receptionist_template_json ? JSON.stringify(rec.receptionist_template_json) : null,
        rec.status,
        rec.step,
        JSON.stringify(rec.steps_json),
        rec.failure ? JSON.stringify(rec.failure) : null,
        rec.number,
        rec.telnyx_number_id,
        rec.telnyx_messaging_profile_id,
        rec.telnyx_assistant_id,
        rec.chatter,
        rec.chatter_switched_at,
        rec.template_guid,
        rec.receptionist_template_guid,
        rec.receptionist_guid,
        rec.instance_guid,
        rec.idempotency_key,
        rec.request_sha256,
        rec.last_report_json ? JSON.stringify(rec.last_report_json) : null,
        rec.made_at,
        rec.removed_at,
        rec.created_at,
        rec.updated_at,
      ],
    );
    return this.mapPhone(res.rows[0]);
  }

  async updatePhone(rec: StoredPhoneRecord): Promise<StoredPhoneRecord> {
    const res = await this.pool.query(
      `UPDATE phones SET
         business_json = $2,
         template_json = $3,
         receptionist_template_json = $4,
         status = $5,
         step = $6,
         steps_json = $7,
         failure_json = $8,
         number = $9,
         telnyx_number_id = $10,
         telnyx_messaging_profile_id = $11,
         telnyx_assistant_id = $12,
         chatter = $13,
         chatter_switched_at = $14,
         template_guid = $15,
         receptionist_template_guid = $16,
         receptionist_guid = $17,
         instance_guid = $18,
         last_report_json = $19,
         made_at = $20,
         removed_at = $21,
         updated_at = $22
       WHERE phone_guid = $1
       RETURNING *`,
      [
        rec.phone_guid,
        rec.business_json ? JSON.stringify(rec.business_json) : null,
        JSON.stringify(rec.template_json),
        rec.receptionist_template_json ? JSON.stringify(rec.receptionist_template_json) : null,
        rec.status,
        rec.step,
        JSON.stringify(rec.steps_json),
        rec.failure ? JSON.stringify(rec.failure) : null,
        rec.number,
        rec.telnyx_number_id,
        rec.telnyx_messaging_profile_id,
        rec.telnyx_assistant_id,
        rec.chatter,
        rec.chatter_switched_at,
        rec.template_guid,
        rec.receptionist_template_guid,
        rec.receptionist_guid,
        rec.instance_guid,
        rec.last_report_json ? JSON.stringify(rec.last_report_json) : null,
        rec.made_at,
        rec.removed_at,
        new Date().toISOString(),
      ],
    );
    return this.mapPhone(res.rows[0]);
  }

  async getPhone(phoneGuid: string): Promise<StoredPhoneRecord | null> {
    const res = await this.pool.query(`SELECT * FROM phones WHERE phone_guid = $1`, [phoneGuid]);
    return res.rows[0] ? this.mapPhone(res.rows[0]) : null;
  }

  async getPhoneByIdempotencyKey(idempotencyKey: string): Promise<StoredPhoneRecord | null> {
    const res = await this.pool.query(`SELECT * FROM phones WHERE idempotency_key = $1`, [idempotencyKey]);
    return res.rows[0] ? this.mapPhone(res.rows[0]) : null;
  }

  async listPhones(customerGuid?: string): Promise<StoredPhoneRecord[]> {
    const res = customerGuid
      ? await this.pool.query(`SELECT * FROM phones WHERE customer_guid = $1 ORDER BY created_at DESC`, [customerGuid])
      : await this.pool.query(`SELECT * FROM phones ORDER BY created_at DESC`);
    return res.rows.map((r) => this.mapPhone(r));
  }

  async findActivePhoneByCustomer(customerGuid: string): Promise<StoredPhoneRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM phones WHERE customer_guid = $1 AND status <> 'removed' ORDER BY created_at DESC LIMIT 1`,
      [customerGuid],
    );
    return res.rows[0] ? this.mapPhone(res.rows[0]) : null;
  }

  async findActivePhoneByNumber(phoneNumber: string): Promise<StoredPhoneRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM phones WHERE number = $1 AND status <> 'removed' ORDER BY created_at DESC LIMIT 1`,
      [phoneNumber],
    );
    return res.rows[0] ? this.mapPhone(res.rows[0]) : null;
  }

  async findRemovedPhoneNumbersByCustomer(customerGuid: string): Promise<string[]> {
    const res = await this.pool.query(
      `SELECT DISTINCT number FROM phones WHERE customer_guid = $1 AND status = 'removed' AND number IS NOT NULL`,
      [customerGuid],
    );
    return res.rows.map((r) => String(r.number));
  }

  async updatePhoneByReceptionist(params: {
    phoneGuid: string;
    receptionistGuid: string;
    receptionistTemplateGuid: string;
    telnyxAssistantId: string;
    receptionistTemplateJson: ReceptionistTemplate;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE phones
       SET receptionist_guid = $2,
           receptionist_template_guid = $3,
           telnyx_assistant_id = $4,
           receptionist_template_json = $5,
           updated_at = now()
       WHERE phone_guid = $1`,
      [
        params.phoneGuid,
        params.receptionistGuid,
        params.receptionistTemplateGuid,
        params.telnyxAssistantId,
        JSON.stringify(params.receptionistTemplateJson),
      ],
    );
  }

  async upsertWhatsAppCode(rec: StoredWhatsAppCode): Promise<void> {
    await this.pool.query(
      `INSERT INTO whatsapp_codes (phone_guid, customer_guid, encrypted_code, received_at, expires_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (phone_guid) DO UPDATE SET
         encrypted_code = EXCLUDED.encrypted_code,
         received_at = EXCLUDED.received_at,
         expires_at = EXCLUDED.expires_at`,
      [rec.phone_guid, rec.customer_guid, rec.encrypted_code, rec.received_at, rec.expires_at],
    );
  }

  async getWhatsAppCode(phoneGuid: string): Promise<StoredWhatsAppCode | null> {
    const res = await this.pool.query(`SELECT * FROM whatsapp_codes WHERE phone_guid = $1`, [phoneGuid]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      phone_guid: r.phone_guid,
      customer_guid: r.customer_guid,
      encrypted_code: r.encrypted_code,
      received_at: toIso(r.received_at)!,
      expires_at: toIso(r.expires_at)!,
    };
  }

  async deleteWhatsAppCode(phoneGuid: string): Promise<void> {
    await this.pool.query(`DELETE FROM whatsapp_codes WHERE phone_guid = $1`, [phoneGuid]);
  }

  async getChatterSession(phoneGuid: string, senderHash: string): Promise<ChatterSessionRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM chatter_sessions WHERE phone_guid = $1 AND sender_hash = $2`,
      [phoneGuid, senderHash],
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      session_guid: r.session_guid,
      phone_guid: r.phone_guid,
      sender_hash: r.sender_hash,
      telnyx_conversation_id: r.telnyx_conversation_id,
      last_message_at: toIso(r.last_message_at)!,
      created_at: toIso(r.created_at)!,
    };
  }

  async upsertChatterSession(rec: ChatterSessionRecord): Promise<ChatterSessionRecord> {
    const res = await this.pool.query(
      `INSERT INTO chatter_sessions (session_guid, phone_guid, sender_hash, telnyx_conversation_id, last_message_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (phone_guid, sender_hash) DO UPDATE SET
         telnyx_conversation_id = EXCLUDED.telnyx_conversation_id,
         last_message_at = EXCLUDED.last_message_at
       RETURNING *`,
      [rec.session_guid, rec.phone_guid, rec.sender_hash, rec.telnyx_conversation_id, rec.last_message_at, rec.created_at],
    );
    const r = res.rows[0];
    return {
      session_guid: r.session_guid,
      phone_guid: r.phone_guid,
      sender_hash: r.sender_hash,
      telnyx_conversation_id: r.telnyx_conversation_id,
      last_message_at: toIso(r.last_message_at)!,
      created_at: toIso(r.created_at)!,
    };
  }

  async getChatterDailyCount(phoneGuid: string, localDate: string): Promise<number> {
    const res = await this.pool.query(
      `SELECT answer_count FROM chatter_daily_counts WHERE phone_guid = $1 AND local_date = $2`,
      [phoneGuid, localDate],
    );
    return res.rows.length > 0 ? Number(res.rows[0].answer_count) : 0;
  }

  async incrementChatterDailyCount(phoneGuid: string, localDate: string): Promise<number> {
    const res = await this.pool.query(
      `INSERT INTO chatter_daily_counts (phone_guid, local_date, answer_count)
       VALUES ($1, $2, 1)
       ON CONFLICT (phone_guid, local_date) DO UPDATE SET
         answer_count = chatter_daily_counts.answer_count + 1
       RETURNING answer_count`,
      [phoneGuid, localDate],
    );
    return Number(res.rows[0].answer_count);
  }

  async markMessageEventProcessed(phoneGuid: string, messageId: string): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO processed_message_events (phone_guid, message_id)
       VALUES ($1, $2)
       ON CONFLICT (phone_guid, message_id) DO NOTHING
       RETURNING message_id`,
      [phoneGuid, messageId],
    );
    return res.rows.length > 0;
  }
}

export class MemoryStore implements Store {
  private readonly connections = new Map<string, TelnyxConnectionRecord>();
  private readonly testCallers = new Map<string, TestCallerRecord>();
  private readonly receptionists = new Map<string, StoredReceptionist>();
  private readonly changes = new Map<string, ChangeRecord>();
  private readonly outbound = new Map<string, OutboundCallRequestRecord>();
  private readonly calls = new Map<string, StoredCallRecord>();
  private readonly idempotency = new Map<string, { status: number; body: unknown }>();
  private readonly phoneAccounts = new Map<string, StoredPhoneAccount>();
  private readonly phones = new Map<string, StoredPhoneRecord>();
  private readonly whatsappCodes = new Map<string, StoredWhatsAppCode>();
  private readonly chatterSessions = new Map<string, ChatterSessionRecord>();
  private readonly chatterDailyCounts = new Map<string, number>();
  private readonly processedMessages = new Set<string>();

  async upsertTelnyxConnection(rec: TelnyxConnectionRecord): Promise<TelnyxConnectionRecord> {
    const prev = this.connections.get(rec.owner_guid);
    const next: TelnyxConnectionRecord = {
      owner_guid: rec.owner_guid,
      encrypted_api_key: rec.encrypted_api_key,
      encrypted_public_key: rec.encrypted_public_key ?? prev?.encrypted_public_key ?? null,
      phone_number: rec.phone_number ?? prev?.phone_number ?? null,
      updated_at: rec.updated_at,
    };
    this.connections.set(rec.owner_guid, next);
    return structuredClone(next);
  }

  async getTelnyxConnection(ownerGuid: string): Promise<TelnyxConnectionRecord | null> {
    const rec = this.connections.get(ownerGuid);
    return rec ? structuredClone(rec) : null;
  }

  async upsertTestCaller(rec: TestCallerRecord): Promise<TestCallerRecord> {
    for (const existing of this.testCallers.values()) {
      if (existing.owner_guid === rec.owner_guid && existing.phone_number === rec.phone_number) {
        const updated = { ...existing, label: rec.label, agreed_in_writing: rec.agreed_in_writing };
        this.testCallers.set(existing.test_caller_id, updated);
        return structuredClone(updated);
      }
    }
    this.testCallers.set(rec.test_caller_id, structuredClone(rec));
    return structuredClone(rec);
  }

  async listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]> {
    return [...this.testCallers.values()]
      .filter((r) => r.owner_guid === ownerGuid)
      .map((r) => structuredClone(r));
  }

  async getTestCaller(ownerGuid: string, testCallerId: string): Promise<TestCallerRecord | null> {
    const rec = this.testCallers.get(testCallerId);
    return rec && rec.owner_guid === ownerGuid ? structuredClone(rec) : null;
  }

  async findTestCallerByPhone(ownerGuid: string, phoneNumber: string): Promise<TestCallerRecord | null> {
    for (const r of this.testCallers.values()) {
      if (r.owner_guid === ownerGuid && r.phone_number === phoneNumber && r.agreed_in_writing) {
        return structuredClone(r);
      }
    }
    return null;
  }

  async createReceptionist(rec: StoredReceptionist): Promise<StoredReceptionist> {
    this.receptionists.set(rec.instance_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getReceptionist(instanceGuid: string): Promise<StoredReceptionist | null> {
    const r = this.receptionists.get(instanceGuid);
    return r ? structuredClone(r) : null;
  }

  async listReceptionists(ownerGuid: string): Promise<StoredReceptionist[]> {
    return [...this.receptionists.values()]
      .filter((r) => r.owner_guid === ownerGuid)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((r) => structuredClone(r));
  }

  async findActiveReceptionistByPhone(phoneNumber: string): Promise<StoredReceptionist | null> {
    const matches = [...this.receptionists.values()]
      .filter((r) => r.phone_number === phoneNumber && r.active)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  async findReceptionistByAssistantId(assistantId: string): Promise<StoredReceptionist | null> {
    for (const r of this.receptionists.values()) {
      if (r.telnyx_assistant_id === assistantId) return structuredClone(r);
    }
    return null;
  }

  async markReceptionistSuperseded(instanceGuid: string): Promise<void> {
    const r = this.receptionists.get(instanceGuid);
    if (r) {
      r.status = 'superseded';
      r.active = false;
    }
  }

  async markReceptionistsByPhoneGuidInactive(phoneGuid: string): Promise<void> {
    for (const r of this.receptionists.values()) {
      if (r.phone_guid === phoneGuid) {
        r.status = 'superseded';
        r.active = false;
      }
    }
  }

  async createChange(rec: ChangeRecord): Promise<ChangeRecord> {
    this.changes.set(rec.change_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getChange(changeGuid: string): Promise<ChangeRecord | null> {
    const c = this.changes.get(changeGuid);
    return c ? structuredClone(c) : null;
  }

  async listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]> {
    return [...this.changes.values()]
      .filter((c) => c.owner_guid === ownerGuid && (!instanceGuid || c.instance_guid === instanceGuid))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((c) => structuredClone(c));
  }

  async updateChangeDecision(params: {
    changeGuid: string;
    status: 'approved' | 'rejected';
    newTemplateGuid: string | null;
    newInstanceGuid: string | null;
    decidedAt: string;
  }): Promise<ChangeRecord> {
    const c = this.changes.get(params.changeGuid)!;
    c.status = params.status;
    c.new_template_guid = params.newTemplateGuid;
    c.new_instance_guid = params.newInstanceGuid;
    c.decided_at = params.decidedAt;
    return structuredClone(c);
  }

  async createOutboundRequest(rec: OutboundCallRequestRecord): Promise<OutboundCallRequestRecord> {
    this.outbound.set(rec.request_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getOutboundRequest(requestGuid: string): Promise<OutboundCallRequestRecord | null> {
    const r = this.outbound.get(requestGuid);
    return r ? structuredClone(r) : null;
  }

  async listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]> {
    return [...this.outbound.values()]
      .filter((r) => r.owner_guid === ownerGuid && (!instanceGuid || r.instance_guid === instanceGuid))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((r) => structuredClone(r));
  }

  async updateOutboundRequest(params: {
    requestGuid: string;
    status: 'approved' | 'placed' | 'refused';
    callGuid: string | null;
    approvedAt: string | null;
  }): Promise<OutboundCallRequestRecord> {
    const r = this.outbound.get(params.requestGuid)!;
    r.status = params.status;
    r.call_guid = params.callGuid;
    r.approved_at = params.approvedAt;
    return structuredClone(r);
  }

  async createCall(rec: StoredCallRecord): Promise<StoredCallRecord> {
    this.calls.set(rec.call_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getCall(callGuid: string): Promise<StoredCallRecord | null> {
    const c = this.calls.get(callGuid);
    return c ? structuredClone(c) : null;
  }

  async findCallByControlId(controlId: string): Promise<StoredCallRecord | null> {
    for (const c of this.calls.values()) {
      if (c.telnyx_call_control_id === controlId) return structuredClone(c);
    }
    return null;
  }

  async updateCall(params: {
    callGuid: string;
    endedAt?: string | null;
    durationSeconds?: number;
    outcome?: CallRecord['outcome'];
    costUsd?: number;
  }): Promise<StoredCallRecord> {
    const c = this.calls.get(params.callGuid)!;
    if (params.endedAt !== undefined) c.ended_at = params.endedAt;
    if (params.durationSeconds !== undefined) c.duration_seconds = params.durationSeconds;
    if (params.outcome !== undefined) c.outcome = params.outcome;
    if (params.costUsd !== undefined) c.cost_usd = params.costUsd;
    return structuredClone(c);
  }

  async listCalls(
    ownerGuid: string,
    instanceGuid?: string,
    limit = 50,
    offset = 0,
  ): Promise<{ calls: CallRecord[]; total: number }> {
    const all = [...this.calls.values()]
      .filter((c) => c.owner_guid === ownerGuid && (!instanceGuid || c.instance_guid === instanceGuid))
      .sort((a, b) => b.started_at.localeCompare(a.started_at));
    const sliced = all.slice(offset, offset + limit).map((c) => ({
      call_guid: c.call_guid,
      instance_guid: c.instance_guid,
      owner_guid: c.owner_guid,
      started_at: c.started_at,
      ended_at: c.ended_at,
      duration_seconds: c.duration_seconds,
      direction: c.direction,
      outcome: c.outcome,
      cost_usd: c.cost_usd,
    }));
    return { calls: sliced, total: all.length };
  }

  async getTodayUsage(instanceGuid: string, utcDatePrefix: string): Promise<{ callsCount: number; totalCostUsd: number }> {
    let callsCount = 0;
    let totalCostUsd = 0;
    for (const c of this.calls.values()) {
      if (c.instance_guid === instanceGuid && c.started_at.startsWith(utcDatePrefix) && c.outcome !== 'refused') {
        callsCount += 1;
        totalCostUsd += c.cost_usd;
      }
    }
    return { callsCount, totalCostUsd };
  }

  async getIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
  ): Promise<{ status: number; body: unknown } | null> {
    return this.idempotency.get(`${ownerGuid}:${operation}:${idempotencyKey}`) ?? null;
  }

  async saveIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
    status: number,
    body: unknown,
  ): Promise<void> {
    const key = `${ownerGuid}:${operation}:${idempotencyKey}`;
    if (!this.idempotency.has(key)) {
      this.idempotency.set(key, { status, body: structuredClone(body) });
    }
  }

  async upsertPhoneAccount(rec: StoredPhoneAccount): Promise<StoredPhoneAccount> {
    this.phoneAccounts.set(rec.customer_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getPhoneAccount(customerGuid: string): Promise<StoredPhoneAccount | null> {
    const rec = this.phoneAccounts.get(customerGuid);
    return rec ? structuredClone(rec) : null;
  }

  async listConnectedPhoneAccounts(): Promise<StoredPhoneAccount[]> {
    return [...this.phoneAccounts.values()]
      .filter((a) => a.key_held)
      .sort((a, b) => b.connected_at.localeCompare(a.connected_at))
      .map((a) => structuredClone(a));
  }

  async destroyPhoneAccountSecrets(customerGuid: string): Promise<void> {
    const rec = this.phoneAccounts.get(customerGuid);
    if (!rec) return;
    rec.encrypted_api_key = null;
    rec.encrypted_public_key = null;
    rec.encrypted_people_json = null;
    rec.encrypted_test_callers_json = null;
    rec.people_ids = [];
    rec.test_callers_count = 0;
    rec.key_held = false;
    rec.updated_at = new Date().toISOString();
  }

  async createPhone(rec: StoredPhoneRecord): Promise<StoredPhoneRecord> {
    this.phones.set(rec.phone_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async updatePhone(rec: StoredPhoneRecord): Promise<StoredPhoneRecord> {
    const copy = structuredClone(rec);
    copy.updated_at = new Date().toISOString();
    this.phones.set(copy.phone_guid, copy);
    return structuredClone(copy);
  }

  async getPhone(phoneGuid: string): Promise<StoredPhoneRecord | null> {
    const p = this.phones.get(phoneGuid);
    return p ? structuredClone(p) : null;
  }

  async getPhoneByIdempotencyKey(idempotencyKey: string): Promise<StoredPhoneRecord | null> {
    for (const p of this.phones.values()) {
      if (p.idempotency_key === idempotencyKey) return structuredClone(p);
    }
    return null;
  }

  async listPhones(customerGuid?: string): Promise<StoredPhoneRecord[]> {
    return [...this.phones.values()]
      .filter((p) => !customerGuid || p.customer_guid === customerGuid)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((p) => structuredClone(p));
  }

  async findActivePhoneByCustomer(customerGuid: string): Promise<StoredPhoneRecord | null> {
    const list = [...this.phones.values()]
      .filter((p) => p.customer_guid === customerGuid && p.status !== 'removed')
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return list[0] ? structuredClone(list[0]) : null;
  }

  async findActivePhoneByNumber(phoneNumber: string): Promise<StoredPhoneRecord | null> {
    for (const p of this.phones.values()) {
      if (p.number === phoneNumber && p.status !== 'removed') return structuredClone(p);
    }
    return null;
  }

  async findRemovedPhoneNumbersByCustomer(customerGuid: string): Promise<string[]> {
    const nums = new Set<string>();
    for (const p of this.phones.values()) {
      if (p.customer_guid === customerGuid && p.status === 'removed' && p.number) {
        nums.add(p.number);
      }
    }
    return [...nums];
  }

  async updatePhoneByReceptionist(params: {
    phoneGuid: string;
    receptionistGuid: string;
    receptionistTemplateGuid: string;
    telnyxAssistantId: string;
    receptionistTemplateJson: ReceptionistTemplate;
  }): Promise<void> {
    const p = this.phones.get(params.phoneGuid);
    if (!p) return;
    p.receptionist_guid = params.receptionistGuid;
    p.receptionist_template_guid = params.receptionistTemplateGuid;
    p.telnyx_assistant_id = params.telnyxAssistantId;
    p.receptionist_template_json = structuredClone(params.receptionistTemplateJson);
    p.updated_at = new Date().toISOString();
  }

  async upsertWhatsAppCode(rec: StoredWhatsAppCode): Promise<void> {
    this.whatsappCodes.set(rec.phone_guid, structuredClone(rec));
  }

  async getWhatsAppCode(phoneGuid: string): Promise<StoredWhatsAppCode | null> {
    const c = this.whatsappCodes.get(phoneGuid);
    return c ? structuredClone(c) : null;
  }

  async deleteWhatsAppCode(phoneGuid: string): Promise<void> {
    this.whatsappCodes.delete(phoneGuid);
  }

  async getChatterSession(phoneGuid: string, senderHash: string): Promise<ChatterSessionRecord | null> {
    const s = this.chatterSessions.get(`${phoneGuid}:${senderHash}`);
    return s ? structuredClone(s) : null;
  }

  async upsertChatterSession(rec: ChatterSessionRecord): Promise<ChatterSessionRecord> {
    this.chatterSessions.set(`${rec.phone_guid}:${rec.sender_hash}`, structuredClone(rec));
    return structuredClone(rec);
  }

  async getChatterDailyCount(phoneGuid: string, localDate: string): Promise<number> {
    return this.chatterDailyCounts.get(`${phoneGuid}:${localDate}`) ?? 0;
  }

  async incrementChatterDailyCount(phoneGuid: string, localDate: string): Promise<number> {
    const k = `${phoneGuid}:${localDate}`;
    const next = (this.chatterDailyCounts.get(k) ?? 0) + 1;
    this.chatterDailyCounts.set(k, next);
    return next;
  }

  async markMessageEventProcessed(phoneGuid: string, messageId: string): Promise<boolean> {
    const k = `${phoneGuid}:${messageId}`;
    if (this.processedMessages.has(k)) return false;
    this.processedMessages.add(k);
    return true;
  }
}
