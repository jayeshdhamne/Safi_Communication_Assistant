// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

export type ProblemType =
  | 'invalid-request'
  | 'template-fails-schema'
  | 'file-fails-schema'
  | 'hash-mismatch'
  | 'secret-found'
  | 'not-signed-in'
  | 'not-allowed'
  | 'not-found'
  | 'key-refused'
  | 'account-not-connected'
  | 'customer-has-phone'
  | 'transfer-number-missing'
  | 'set-up-running'
  | 'phone-not-running'
  | 'whatsapp-not-connected'
  | 'no-code'
  | 'signature-refused'
  | 'rule-violation'
  | 'limit-reached'
  | 'invalid-signature'
  | 'internal';

export interface ProblemErrorItem {
  path: string;
  message: string;
}

export interface Problem {
  type: ProblemType;
  title: string;
  status: number;
  errors?: ProblemErrorItem[];
}

export interface KnowledgeItem {
  title: string;
  text: string;
}

export interface ReceptionistTemplate {
  schema_version: '1.0.0';
  name: string;
  business: string;
  greeting: string;
  says_it_is_ai: true;
  voice: string;
  language: string;
  knowledge: KnowledgeItem[];
  calendar: {
    provider: 'calnode';
    event: string;
    timezone: string;
  };
  transfer_to: string[];
  outbound: {
    allowed: boolean;
    needs_owner_approval: true;
  };
  limits: {
    calls_per_day: number;
    minutes_per_call: number;
    cost_per_day_usd: number;
  };
  recording: 'off';
}

export interface PhoneTemplate {
  schema_version: '1.0.0';
  name: string;
  business: string;
  greeting: string;
  says_it_is_ai: true;
  voice: string;
  language: string;
  knowledge: KnowledgeItem[];
  calendar: {
    provider: 'calnode';
    event: string;
    title: string;
    minutes: number;
    timezone: string;
  };
  transfer_to: string[];
  outbound: {
    allowed: boolean;
    needs_owner_approval: true;
  };
  limits: {
    calls_per_day: number;
    minutes_per_call: number;
    cost_per_day_usd: number;
  };
  recording: 'off';
  number: {
    country: string;
    area_code: string | null;
  };
  chatter: {
    opening: string;
    text_only: string;
    answers_per_day: number;
  };
}

export interface BusinessDescription {
  schema_version: '1.0.0';
  id: string;
  name: string;
  legal_name: string;
  website: string;
  summary: string;
  offer: {
    name: string;
    description: string;
    first_consultation: 'free' | 'paid';
    pricing: 'published' | 'on-request';
  };
  delivery: {
    total_weeks: number;
    steps: Array<{
      id: string;
      name: string;
      first_week: number;
      last_week: number;
      what_happens: string;
    }>;
  };
  service: {
    channels: Array<'email' | 'phone' | 'chat' | 'web'>;
    human: string;
    runs_in: string;
  };
  contact: {
    phone: string;
    email: string;
    address: string;
  };
  facts: Array<{
    id: string;
    title: string;
    text: string;
  }>;
}

export interface GatewayReceipt {
  receipt_guid: string;
  record_sha256: string;
  archived_at: string;
}

export interface TemplateRecord {
  guid: string;
  name: string;
  parent_template_guid: string | null;
  schema: Record<string, unknown>;
  template: ReceptionistTemplate | PhoneTemplate | Record<string, unknown>;
  source_uri: string | null;
  owner_guid: string;
  status: 'registered';
  receipt: GatewayReceipt;
}

export interface InstanceRecord {
  guid: string;
  name: string;
  template_guid: string;
  configuration: Record<string, unknown>;
  configuration_hash: string;
  location: string;
  owner_guid: string;
  status: 'registered';
  receipt: GatewayReceipt;
}

export interface ReceptionistRecord {
  instance_guid: string;
  template_guid: string;
  parent_template_guid: string | null;
  owner_guid: string;
  name: string;
  telnyx_assistant_id: string;
  status: 'active' | 'superseded';
  active: boolean;
  recording: 'off';
  created_at: string;
}

export interface StoredReceptionist extends ReceptionistRecord {
  phone_guid?: string | null;
  phone_number: string | null;
  template_json: ReceptionistTemplate;
}

export interface ChangeRecord {
  change_guid: string;
  instance_guid: string;
  template_guid: string;
  owner_guid: string;
  field: 'greeting' | 'knowledge';
  greeting: string | null;
  knowledge: KnowledgeItem[] | null;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected';
  new_template_guid: string | null;
  new_instance_guid: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface TestCallerRecord {
  test_caller_id: string;
  owner_guid: string;
  label: string;
  phone_number: string;
  agreed_in_writing: boolean;
  created_at: string;
}

export interface OutboundCallRequestRecord {
  request_guid: string;
  instance_guid: string;
  owner_guid: string;
  test_caller_id: string;
  reason: string;
  status: 'pending' | 'approved' | 'placed' | 'refused';
  call_guid: string | null;
  created_at: string;
  approved_at: string | null;
}

export interface CallRecord {
  call_guid: string;
  instance_guid: string;
  owner_guid: string;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number;
  direction: 'inbound' | 'outbound';
  outcome: 'in_progress' | 'completed' | 'refused' | 'transferred' | 'failed';
  cost_usd: number;
}

export interface StoredCallRecord extends CallRecord {
  telnyx_call_control_id: string | null;
}

export interface TelnyxConnectionRecord {
  owner_guid: string;
  encrypted_api_key: string;
  encrypted_public_key: string | null;
  phone_number: string | null;
  updated_at: string;
}

export type PhoneSetupStep =
  | 'check'
  | 'store-business'
  | 'register-template'
  | 'order-number'
  | 'create-receptionist'
  | 'assign-number'
  | 'make-event'
  | 'register-phone'
  | 'finish';

export type PhoneStatus = 'making' | 'running' | 'failed' | 'removed';

export interface PhoneFailure {
  step: PhoneSetupStep;
  reason: string;
}

export interface PhoneReportStep {
  step: PhoneSetupStep;
  outcome: 'done' | 'failed' | 'not-reached';
  at: string | null;
}

export interface PhoneRecord {
  phone_guid: string;
  customer_guid: string;
  name: string;
  status: PhoneStatus;
  step: PhoneSetupStep | null;
  number: string | null;
  chatter: 'off' | 'on';
  template_guid: string | null;
  receptionist_guid: string | null;
  instance_guid: string | null;
  made_at: string | null;
  removed_at: string | null;
  failure: PhoneFailure | null;
}

export interface StoredPhoneRecord extends PhoneRecord {
  operator_guid: string;
  business_id: string;
  business_json: BusinessDescription | null;
  template_json: PhoneTemplate;
  receptionist_template_json: ReceptionistTemplate | null;
  receptionist_template_guid: string | null;
  telnyx_number_id: string | null;
  telnyx_messaging_profile_id: string | null;
  telnyx_assistant_id: string | null;
  chatter_switched_at: string | null;
  steps_json: PhoneReportStep[];
  idempotency_key: string | null;
  request_sha256: string | null;
  last_report_json: PhoneReport | null;
  created_at: string;
  updated_at: string;
}

export interface PhoneReport {
  schema_version: '1.0.0';
  phone_guid: string;
  customer_guid: string;
  name: string;
  status: PhoneStatus;
  time: string;
  template_guid: string | null;
  receptionist_template_guid: string | null;
  receptionist_guid: string | null;
  instance_guid: string | null;
  account: {
    key_held: boolean;
  };
  number: {
    country: string;
    area_code: string | null;
    in_account: boolean;
    on_receptionist: boolean;
  };
  assistant: {
    in_account: boolean;
    recording_off: boolean;
  };
  calendar: {
    provider: 'calnode';
    event: string;
    exists: boolean;
  };
  chatter: {
    status: 'off' | 'on';
    whatsapp_connected: boolean;
    messages_reach_service: boolean;
    switched_at: string | null;
  };
  steps: PhoneReportStep[];
  failure: PhoneFailure | null;
}

export interface ConnectAccountRequest {
  api_key: string;
  agrees_to_charges: true;
  people: Array<{ id: string; telephone: string }>;
  test_callers: string[];
}

export interface AccountRecord {
  customer_guid: string;
  connected: true;
  connected_at: string;
  people: string[];
  test_callers: number;
}

export interface AccountSummary {
  customer_guid: string;
  connected_at: string;
  phone_guid: string | null;
}

export interface StoredPhoneAccount {
  customer_guid: string;
  encrypted_api_key: string | null;
  encrypted_public_key: string | null;
  encrypted_people_json: string | null;
  encrypted_test_callers_json: string | null;
  people_ids: string[];
  test_callers_count: number;
  key_held: boolean;
  connected_at: string;
  updated_at: string;
}

export interface WhatsAppCode {
  code: string;
  received_at: string;
  expires_at: string;
}

export interface StoredWhatsAppCode {
  phone_guid: string;
  customer_guid: string;
  encrypted_code: string;
  received_at: string;
  expires_at: string;
}

export interface ChatterSessionRecord {
  session_guid: string;
  phone_guid: string;
  sender_hash: string;
  telnyx_conversation_id: string;
  last_message_at: string;
  created_at: string;
}

export interface ServiceEvent {
  event_guid: string;
  time: string;
  service: 'communication-assistant';
  name:
    | 'receptionist.created'
    | 'change.proposed'
    | 'change.approved'
    | 'change.rejected'
    | 'call.answered'
    | 'call.refused'
    | 'call.ended'
    | 'booking.made'
    | 'call.transferred'
    | 'outbound.requested'
    | 'outbound.approved'
    | 'account.connected'
    | 'number.ordered'
    | 'phone.made'
    | 'phone.removed'
    | 'chatter.switched_on'
    | 'chatter.switched_off'
    | 'message.answered'
    | 'message.ignored';
  outcome: 'ok' | 'refused' | 'failed';
  template_guid: string | null;
  instance_guid: string | null;
  actor_guid: string | null;
  trace_id: string | null;
  data: Record<string, string | number | boolean | null>;
}
