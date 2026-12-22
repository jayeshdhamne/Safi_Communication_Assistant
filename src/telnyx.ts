// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import crypto from 'node:crypto';
import type { ReceptionistTemplate } from './types.js';

export interface CreateAssistantInput {
  apiKey: string;
  template: ReceptionistTemplate;
  name: string;
  publicBaseUrl: string;
  toolSecret: string;
  instanceGuidHint?: string;
}

export interface AssignNumberInput {
  apiKey: string;
  phoneNumber: string;
  assistantId: string;
  webhookUrl: string;
}

export interface PlaceOutboundCallInput {
  apiKey: string;
  fromNumber: string;
  toNumber: string;
  assistantId: string;
  webhookUrl: string;
  clientState: string;
}

export interface TelnyxNumberInfo {
  id: string;
  phoneNumber: string;
  status: string;
  connectionId: string | null;
  messagingProfileId: string | null;
}

export interface TelnyxLiveInspection {
  numberInAccount: boolean;
  numberOnReceptionist: boolean;
  assistantInAccount: boolean;
  recordingOff: boolean;
  whatsappConnected: boolean;
  messagesReachService: boolean;
}

export interface TelnyxClient {
  createAssistant(input: CreateAssistantInput): Promise<{ assistantId: string; recordingOff: boolean }>;
  deleteAssistant(apiKey: string, assistantId: string): Promise<void>;
  assignPhoneNumberToAssistant(input: AssignNumberInput): Promise<void>;
  assignPhoneNumberMessaging(input: {
    apiKey: string;
    phoneNumber: string;
    messagingWebhookUrl: string;
    profileName?: string;
  }): Promise<{ messagingProfileId: string }>;
  unassignPhoneNumber(apiKey: string, phoneNumber: string): Promise<void>;
  placeOutboundCall(input: PlaceOutboundCallInput): Promise<{ callControlId: string }>;
  answerCall(apiKey: string, callControlId: string, clientState?: string): Promise<void>;
  startAssistantOnCall(apiKey: string, callControlId: string, assistantId: string): Promise<void>;
  speakAndHangup(apiKey: string, callControlId: string, sentence: string): Promise<void>;
  speakOnActiveCall(apiKey: string, callControlId: string, sentence: string, clientState?: string): Promise<void>;
  hangupCall(apiKey: string, callControlId: string): Promise<void>;
  transferCall(
    apiKey: string,
    callControlId: string,
    targetPhoneNumber: string,
    clientState?: string,
  ): Promise<void>;

  verifyAccountKey(apiKey: string): Promise<{ valid: boolean; publicKey: string | null }>;
  findNumberInAccount(apiKey: string, phoneNumber: string): Promise<TelnyxNumberInfo | null>;
  orderLocalNumber(
    apiKey: string,
    opts: { country: string; areaCode: string | null },
  ): Promise<{ id: string; phoneNumber: string }>;
  getWhatsAppPhoneStatus(
    apiKey: string,
    phoneNumber: string,
  ): Promise<{ connected: boolean; messagingProfileId: string | null }>;
  enableWhatsAppChatterWebhook(input: {
    apiKey: string;
    phoneNumber: string;
    messagingProfileId: string | null;
    messagingWebhookUrl: string;
  }): Promise<{ messagingProfileId: string }>;
  inspectPhoneState(
    apiKey: string,
    opts: {
      phoneNumber: string | null;
      assistantId: string | null;
      expectedCallWebhookUrl: string;
      expectedMessageWebhookUrl: string;
    },
  ): Promise<TelnyxLiveInspection>;
  askAssistantText(input: {
    apiKey: string;
    assistantId: string;
    conversationId?: string | null;
    message: string;
    metadata?: Record<string, string>;
  }): Promise<{ conversationId: string; reply: string }>;
  sendWhatsAppReply(input: {
    apiKey: string;
    fromNumber: string;
    toNumber: string;
    messagingProfileId?: string | null;
    webhookUrl: string;
    text: string;
  }): Promise<{ messageId: string }>;
  fetchRecentDetailCosts(
    apiKey: string,
    opts?: { pages?: number; pageSize?: number },
  ): Promise<TelnyxDetailCostRecord[]>;
}

export interface TelnyxDetailCostRecord {
  recordType: 'call-control' | 'ai-voice-assistant';
  costUsd: number;
  callControlId: string | null;
  telnyxSessionId: string | null;
  startedAt: string | null;
}

const VOICE_MAP: Record<string, string> = {
  standard: 'Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02',
};

export function buildAssistantInstructions(template: ReceptionistTemplate): string {
  const knowledgeLines = template.knowledge
    .map((item, idx) => `${idx + 1}. ${item.title}: ${item.text}`)
    .join('\n');

  const todayIso = new Date().toISOString().slice(0, 10);
  const currentYear = new Date().getUTCFullYear();

  return [
    `You are "${template.name}", the AI telephone receptionist for business "${template.business}".`,
    `Language: ${template.language}.`,
    'Voice & conversation style:',
    '- Speak naturally in 1 to 2 short sentences per turn. Never read out numbered lists or bullet points.',
    '- Wait patiently for the caller to finish speaking; never rush them.',
    'Strict rules:',
    '1. Always begin with your greeting, which states clearly that you are an AI.',
    '2. Answer questions strictly and only from the Business Knowledge below. Never invent facts, prices, or promises.',
    '3. If the caller asks something not covered in Business Knowledge (or asks about pricing), state clearly that you do not have that information / do not quote prices, and offer to book a free consultation or transfer to a named person.',
    '4. On voice calls, you may call only two tools: `book_consultation` and `transfer_call`. Never attempt any other action.',
    `5. Allowed transfer target IDs: ${template.transfer_to.join(', ') || 'none'}.`,
    `6. Calendar: provider=${template.calendar.provider}, event=${template.calendar.event}, timezone=${template.calendar.timezone}.`,
    '7. When booking a free consultation on a voice call, ask one question at a time in order: (a) full name, (b) email address, (c) preferred weekday and time. Whenever you acknowledge a detail (such as their name), immediately ask the next missing question in that same response—never stop after only saying thank you. Never re-ask a detail the caller already gave. Convert spoken "at" or "at the rate" to "@" and "dot" to ".", and confirm the email once clearly.',
    `8. Current date context: today is ${todayIso} (current year is ${currentYear}). Always use year ${currentYear} or later when booking. Pass start_time as UTC ISO-8601 (e.g. ${currentYear}-12-11T15:00:00Z). If book_consultation reports the requested time is unavailable or in the past, briefly summarize the available days and hours from its message (covering this week and next week, or the requested date) in 1 to 2 natural sentences without reading long timestamp lists, and ask which day and time works best.`,
    '9. Written / WhatsApp chat rule: If a message is marked as a written WhatsApp chat, answer strictly from Business Knowledge in concise plain text, NEVER call `book_consultation` or `transfer_call`, and if the user asks to book an appointment or speak to a person, politely ask them to call this telephone number instead.',
    '',
    'Business Knowledge:',
    knowledgeLines,
  ].join('\n');
}

export class HttpTelnyxClient implements TelnyxClient {
  private readonly baseUrl = 'https://api.telnyx.com/v2';

  private async telnyxRequest<T>(
    apiKey: string,
    path: string,
    method: string,
    body?: unknown,
  ): Promise<{ ok: boolean; status: number; data: T; rawText: string }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const rawText = await res.text();
    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, data: parsed as T, rawText };
  }

  private async telnyxFetch<T>(apiKey: string, path: string, method: string, body?: unknown): Promise<T> {
    const res = await this.telnyxRequest<T>(apiKey, path, method, body);
    if (!res.ok) {
      throw new Error(`Telnyx API ${method} ${path} failed (${res.status}): ${res.rawText}`);
    }
    return res.data;
  }

  async verifyAccountKey(apiKey: string): Promise<{ valid: boolean; publicKey: string | null }> {
    const bal = await this.telnyxRequest(apiKey, '/balance', 'GET');
    if (bal.status === 401 || bal.status === 403) {
      return { valid: false, publicKey: null };
    }
    if (!bal.ok) {
      throw new Error(`Telnyx /balance check failed (${bal.status}): ${bal.rawText}`);
    }

    let publicKey: string | null = null;
    const pkRes = await this.telnyxRequest<{ data?: { public?: string } }>(apiKey, '/public_key', 'GET');
    if (pkRes.ok && pkRes.data?.data?.public && pkRes.data.data.public.trim().length > 0) {
      publicKey = pkRes.data.data.public.trim();
    } else if (pkRes.ok) {
      // Brand-new Telnyx accounts may not have generated an active public key yet.
      const gen = await this.telnyxRequest<{ data?: { id?: string; public?: string } }>(
        apiKey,
        '/inactive_key',
        'POST',
        {},
      );
      if (gen.ok && gen.data?.data?.id) {
        const act = await this.telnyxRequest<{ data?: { public?: string } }>(
          apiKey,
          `/inactive_key/${gen.data.data.id}/activate`,
          'POST',
          {},
        );
        if (act.ok && act.data?.data?.public) {
          publicKey = act.data.data.public.trim();
        } else if (gen.data.data.public) {
          publicKey = gen.data.data.public.trim();
        }
      }
    }

    return { valid: true, publicKey };
  }

  async findNumberInAccount(apiKey: string, phoneNumber: string): Promise<TelnyxNumberInfo | null> {
    const encoded = encodeURIComponent(phoneNumber);
    const res = await this.telnyxFetch<{
      data?: Array<{
        id: string;
        phone_number: string;
        status: string;
        connection_id?: string | null;
        messaging_profile_id?: string | null;
      }>;
    }>(apiKey, `/phone_numbers?filter[phone_number]=${encoded}`, 'GET');
    const row = res.data?.[0];
    if (!row) return null;
    return {
      id: row.id,
      phoneNumber: row.phone_number,
      status: row.status,
      connectionId: row.connection_id ?? null,
      messagingProfileId: row.messaging_profile_id || null,
    };
  }

  async orderLocalNumber(
    apiKey: string,
    opts: { country: string; areaCode: string | null },
  ): Promise<{ id: string; phoneNumber: string }> {
    const searchNumbers = async (bestEffort: boolean): Promise<string[]> => {
      const qs = new URLSearchParams();
      qs.append('filter[country_code]', opts.country);
      qs.append('filter[phone_number_type]', 'local');
      qs.append('filter[features][]', 'voice');
      qs.append('filter[features][]', 'sms');
      if (opts.areaCode) {
        qs.append('filter[national_destination_code]', opts.areaCode);
      }
      if (bestEffort) {
        qs.append('filter[best_effort]', 'true');
      }
      qs.append('filter[limit]', '5');
      const res = await this.telnyxRequest<{ data?: Array<{ phone_number: string }> }>(
        apiKey,
        `/available_phone_numbers?${qs.toString()}`,
        'GET',
      );
      if (!res.ok) return [];
      return (res.data?.data ?? []).map((item) => item.phone_number).filter(Boolean);
    };

    let candidates = await searchNumbers(false);
    if (candidates.length === 0 && opts.areaCode) {
      candidates = await searchNumbers(true);
    }
    if (candidates.length === 0) {
      throw new Error(`No available local voice+sms numbers found in ${opts.country}${opts.areaCode ? ` (${opts.areaCode})` : ''}.`);
    }

    const chosen = candidates[0];
    await this.telnyxFetch(apiKey, '/number_orders', 'POST', {
      phone_numbers: [{ phone_number: chosen }],
    });

    // Wait up to 45 seconds for Telnyx to show the ordered number as active.
    for (let attempt = 0; attempt < 22; attempt += 1) {
      const info = await this.findNumberInAccount(apiKey, chosen);
      if (info && info.status === 'active') {
        return { id: info.id, phoneNumber: info.phoneNumber };
      }
      await new Promise((r) => setTimeout(r, 2000));
    }

    const finalCheck = await this.findNumberInAccount(apiKey, chosen);
    if (finalCheck) {
      return { id: finalCheck.id, phoneNumber: finalCheck.phoneNumber };
    }
    throw new Error('Ordered Telnyx number did not become active in time.');
  }

  async createAssistant(input: CreateAssistantInput): Promise<{ assistantId: string; recordingOff: boolean }> {
    const voice = VOICE_MAP[input.template.voice] ?? VOICE_MAP.standard;
    const tools = [
      {
        type: 'webhook',
        webhook: {
          name: 'book_consultation',
          description: 'Book the free consultation in Calnode when the caller wants to schedule a meeting on a voice call. Never use in written WhatsApp chat.',
          url: `${input.publicBaseUrl}/v1/tools/book-consultation`,
          method: 'POST',
          headers: [{ name: 'Authorization', value: `Bearer ${input.toolSecret}` }],
          body_parameters: {
            type: 'object',
            required: ['caller_name', 'caller_email', 'start_time'],
            properties: {
              caller_name: { type: 'string', description: 'Caller full name' },
              caller_email: { type: 'string', description: 'Caller email address' },
              start_time: { type: 'string', description: 'Requested ISO-8601 UTC start time' },
              notes: { type: 'string', description: 'Optional booking notes' },
            },
          },
        },
      },
      {
        type: 'webhook',
        webhook: {
          name: 'transfer_call',
          description: 'Transfer the voice caller to an allowed person ID from transfer_to. Never use in written WhatsApp chat.',
          url: `${input.publicBaseUrl}/v1/tools/transfer-call`,
          method: 'POST',
          headers: [{ name: 'Authorization', value: `Bearer ${input.toolSecret}` }],
          body_parameters: {
            type: 'object',
            required: ['target_id'],
            properties: {
              target_id: {
                type: 'string',
                enum: input.template.transfer_to,
                description: 'Allowed target person ID',
              },
            },
          },
        },
      },
    ];

    const langCode = input.template.language.split('-')[0] || 'en';
    const payload = {
      name: input.name,
      model: process.env.TELNYX_ASSISTANT_MODEL || 'zai-org/GLM-5.3-Flash',
      instructions: buildAssistantInstructions(input.template),
      greeting: input.template.greeting,
      voice_settings: {
        voice,
        voice_speed: 0.85,
        similarity_boost: 0.5,
        style: 0.0,
        use_speaker_boost: true,
        ...(langCode === 'en' ? { language_boost: 'English' } : {}),
        expressive_mode: true,
      },
      transcription: {
        model: 'deepgram/flux',
        language: langCode,
        settings: {
          eot_threshold: 0.8,
          eot_timeout_ms: 5000,
          eager_eot_threshold: 0.8,
        },
      },
      interruption_settings: {
        enable: true,
        disable_greeting_interruption: true,
        start_speaking_plan: {
          wait_seconds: 0.1,
          transcription_endpointing_plan: {
            on_punctuation_seconds: 0.1,
            on_no_punctuation_seconds: 0.1,
            on_number_seconds: 0.1,
          },
        },
        interrupt_prediction_threshold: 0.55,
      },
      telephony_settings: {
        supports_unauthenticated_web_calls: false,
        noise_suppression: 'disabled',
        user_idle_timeout_secs: 20,
        user_idle_reply_secs: 8,
        voicemail_detection: {
          detection_mode: 'premium',
          on_voicemail_detected: {
            action: 'stop_assistant',
          },
        },
        recording_settings: {
          enabled: false,
        },
      },
      enabled_features: ['telephony'],
      tools,
    };

    const res = await this.telnyxFetch<{
      id?: string;
      telephony_settings?: { recording_settings?: { enabled?: boolean } };
      data?: { id?: string; telephony_settings?: { recording_settings?: { enabled?: boolean } } };
    }>(input.apiKey, '/ai/assistants', 'POST', payload);
    const assistantId = res.id ?? res.data?.id;
    if (!assistantId) {
      throw new Error('Telnyx did not return an assistant ID.');
    }
    let recordingEnabled =
      res.telephony_settings?.recording_settings?.enabled ??
      res.data?.telephony_settings?.recording_settings?.enabled;
    if (recordingEnabled === undefined) {
      const verified = await this.telnyxFetch<{
        telephony_settings?: { recording_settings?: { enabled?: boolean } };
        data?: { telephony_settings?: { recording_settings?: { enabled?: boolean } } };
      }>(input.apiKey, `/ai/assistants/${assistantId}`, 'GET');
      recordingEnabled =
        verified.telephony_settings?.recording_settings?.enabled ??
        verified.data?.telephony_settings?.recording_settings?.enabled;
    }
    return { assistantId, recordingOff: recordingEnabled === false };
  }

  async deleteAssistant(apiKey: string, assistantId: string): Promise<void> {
    const res = await this.telnyxRequest(apiKey, `/ai/assistants/${encodeURIComponent(assistantId)}`, 'DELETE');
    if (!res.ok && res.status !== 404) {
      throw new Error(`Telnyx delete assistant failed (${res.status}): ${res.rawText}`);
    }
  }

  async assignPhoneNumberToAssistant(input: AssignNumberInput): Promise<void> {
    const phoneRecord = await this.findNumberInAccount(input.apiKey, input.phoneNumber);
    if (!phoneRecord) {
      throw new Error('Telnyx phone number not found on account.');
    }

    const profiles = await this.telnyxFetch<{ data?: Array<{ id: string }> }>(
      input.apiKey,
      '/outbound_voice_profiles',
      'GET',
    );
    const outboundProfileId = profiles.data?.[0]?.id;
    const outboundConfig = outboundProfileId ? { outbound_voice_profile_id: outboundProfileId } : undefined;

    const apps = await this.telnyxFetch<{ data?: Array<{ id: string; application_name?: string }> }>(
      input.apiKey,
      '/call_control_applications',
      'GET',
    );
    let appId = apps.data?.find((a) => a.application_name === 'safi-communication-assistant')?.id;
    if (!appId) {
      const created = await this.telnyxFetch<{ data: { id: string } }>(
        input.apiKey,
        '/call_control_applications',
        'POST',
        {
          application_name: 'safi-communication-assistant',
          webhook_event_url: input.webhookUrl,
          webhook_api_version: '2',
          active: true,
          ...(outboundConfig ? { outbound: outboundConfig } : {}),
        },
      );
      appId = created.data.id;
    } else {
      await this.telnyxFetch(input.apiKey, `/call_control_applications/${appId}`, 'PATCH', {
        webhook_event_url: input.webhookUrl,
        active: true,
        ...(outboundConfig ? { outbound: outboundConfig } : {}),
      });
    }

    await this.telnyxFetch(input.apiKey, `/phone_numbers/${phoneRecord.id}`, 'PATCH', {
      connection_id: appId,
    });
  }

  async assignPhoneNumberMessaging(input: {
    apiKey: string;
    phoneNumber: string;
    messagingWebhookUrl: string;
    profileName?: string;
  }): Promise<{ messagingProfileId: string }> {
    const phoneRecord = await this.findNumberInAccount(input.apiKey, input.phoneNumber);
    if (!phoneRecord) {
      throw new Error('Telnyx phone number not found on account.');
    }

    const profileName = input.profileName || 'safi-phone-chatter';
    const profiles = await this.telnyxFetch<{
      data?: Array<{ id: string; name?: string; webhook_url?: string }>;
    }>(input.apiKey, '/messaging_profiles', 'GET');
    let profileId = profiles.data?.find((p) => p.name === profileName)?.id;

    if (!profileId) {
      const created = await this.telnyxFetch<{ data: { id: string } }>(input.apiKey, '/messaging_profiles', 'POST', {
        name: profileName,
        enabled: true,
        webhook_url: input.messagingWebhookUrl,
        webhook_api_version: '2',
        whitelisted_destinations: ['US', 'CA', 'GB', 'IN', 'AU'],
      });
      profileId = created.data.id;
    } else {
      await this.telnyxFetch(input.apiKey, `/messaging_profiles/${profileId}`, 'PATCH', {
        enabled: true,
        webhook_url: input.messagingWebhookUrl,
        webhook_api_version: '2',
      });
    }

    await this.telnyxFetch(input.apiKey, `/phone_numbers/${phoneRecord.id}/messaging`, 'PATCH', {
      messaging_profile_id: profileId,
    });

    return { messagingProfileId: profileId };
  }

  async unassignPhoneNumber(apiKey: string, phoneNumber: string): Promise<void> {
    const phoneRecord = await this.findNumberInAccount(apiKey, phoneNumber);
    if (!phoneRecord) return;
    await this.telnyxRequest(apiKey, `/phone_numbers/${phoneRecord.id}`, 'PATCH', {
      connection_id: null,
    });
    await this.telnyxRequest(apiKey, `/phone_numbers/${phoneRecord.id}/messaging`, 'PATCH', {
      messaging_profile_id: '',
    });
  }

  async getWhatsAppPhoneStatus(
    apiKey: string,
    phoneNumber: string,
  ): Promise<{ connected: boolean; messagingProfileId: string | null }> {
    const encoded = encodeURIComponent(phoneNumber);
    const single = await this.telnyxRequest<{
      data?: { phone_number?: string; status?: string; messaging_profile_id?: string | null };
    }>(apiKey, `/whatsapp/phone_numbers/${encoded}`, 'GET');
    if (single.ok && single.data?.data) {
      const st = (single.data.data.status ?? '').toLowerCase();
      const connected = st !== 'disconnected' && st !== 'deleted' && st !== 'failed';
      return {
        connected,
        messagingProfileId: single.data.data.messaging_profile_id || null,
      };
    }

    const list = await this.telnyxRequest<{
      data?: Array<{ phone_number?: string; status?: string; messaging_profile_id?: string | null }>;
    }>(apiKey, '/whatsapp/phone_numbers', 'GET');
    if (list.ok && Array.isArray(list.data?.data)) {
      const match = list.data.data.find((item) => item.phone_number === phoneNumber);
      if (match) {
        const st = (match.status ?? '').toLowerCase();
        return {
          connected: st !== 'disconnected' && st !== 'deleted' && st !== 'failed',
          messagingProfileId: match.messaging_profile_id || null,
        };
      }
    }
    return { connected: false, messagingProfileId: null };
  }

  async enableWhatsAppChatterWebhook(input: {
    apiKey: string;
    phoneNumber: string;
    messagingProfileId: string | null;
    messagingWebhookUrl: string;
  }): Promise<{ messagingProfileId: string }> {
    let profileId = input.messagingProfileId;
    if (!profileId) {
      const assigned = await this.assignPhoneNumberMessaging({
        apiKey: input.apiKey,
        phoneNumber: input.phoneNumber,
        messagingWebhookUrl: input.messagingWebhookUrl,
      });
      profileId = assigned.messagingProfileId;
    } else {
      await this.telnyxRequest(input.apiKey, `/messaging_profiles/${profileId}`, 'PATCH', {
        enabled: true,
        webhook_url: input.messagingWebhookUrl,
        webhook_api_version: '2',
      });
    }

    // Attempt to bind the WhatsApp phone number to the same Messaging Profile where supported.
    await this.telnyxRequest(
      input.apiKey,
      `/whatsapp/phone_numbers/${encodeURIComponent(input.phoneNumber)}`,
      'PATCH',
      { messaging_profile_id: profileId },
    );

    return { messagingProfileId: profileId };
  }

  async inspectPhoneState(
    apiKey: string,
    opts: {
      phoneNumber: string | null;
      assistantId: string | null;
      expectedCallWebhookUrl: string;
      expectedMessageWebhookUrl: string;
    },
  ): Promise<TelnyxLiveInspection> {
    let numberInAccount = false;
    let numberOnReceptionist = false;
    let assistantInAccount = false;
    let recordingOff = true;
    let whatsappConnected = false;
    let messagesReachService = false;

    if (opts.phoneNumber) {
      const info = await this.findNumberInAccount(apiKey, opts.phoneNumber).catch(() => null);
      if (info) {
        numberInAccount = info.status === 'active';
        if (info.connectionId) {
          const app = await this.telnyxRequest<{
            data?: { active?: boolean; webhook_event_url?: string };
          }>(apiKey, `/call_control_applications/${info.connectionId}`, 'GET');
          if (app.ok && app.data?.data?.active && app.data.data.webhook_event_url === opts.expectedCallWebhookUrl) {
            numberOnReceptionist = true;
          }
        }
        if (info.messagingProfileId) {
          const mp = await this.telnyxRequest<{
            data?: { enabled?: boolean; webhook_url?: string };
          }>(apiKey, `/messaging_profiles/${info.messagingProfileId}`, 'GET');
          if (mp.ok && mp.data?.data?.enabled !== false && mp.data?.data?.webhook_url === opts.expectedMessageWebhookUrl) {
            messagesReachService = true;
          }
        }
      }

      const wa = await this.getWhatsAppPhoneStatus(apiKey, opts.phoneNumber).catch(() => ({
        connected: false,
        messagingProfileId: null,
      }));
      whatsappConnected = wa.connected;
      if (wa.connected && wa.messagingProfileId && !messagesReachService) {
        const mp = await this.telnyxRequest<{
          data?: { enabled?: boolean; webhook_url?: string };
        }>(apiKey, `/messaging_profiles/${wa.messagingProfileId}`, 'GET');
        if (mp.ok && mp.data?.data?.enabled !== false && mp.data?.data?.webhook_url === opts.expectedMessageWebhookUrl) {
          messagesReachService = true;
        }
      }
    }

    if (opts.assistantId) {
      const asst = await this.telnyxRequest<{
        telephony_settings?: { recording_settings?: { enabled?: boolean } };
        data?: { telephony_settings?: { recording_settings?: { enabled?: boolean } } };
      }>(apiKey, `/ai/assistants/${encodeURIComponent(opts.assistantId)}`, 'GET');
      if (asst.ok) {
        assistantInAccount = true;
        const recEnabled =
          asst.data?.telephony_settings?.recording_settings?.enabled ??
          asst.data?.data?.telephony_settings?.recording_settings?.enabled;
        recordingOff = recEnabled === false;
      }
    }

    return {
      numberInAccount,
      numberOnReceptionist,
      assistantInAccount,
      recordingOff,
      whatsappConnected,
      messagesReachService,
    };
  }

  async askAssistantText(input: {
    apiKey: string;
    assistantId: string;
    conversationId?: string | null;
    message: string;
    metadata?: Record<string, string>;
  }): Promise<{ conversationId: string; reply: string }> {
    let conversationId = input.conversationId?.trim() || null;
    const createConversation = async (): Promise<string> => {
      const created = await this.telnyxFetch<{ id?: string; data?: { id?: string } }>(
        input.apiKey,
        '/ai/conversations',
        'POST',
        {
          name: 'whatsapp-chatter',
          metadata: input.metadata ?? { channel: 'whatsapp' },
        },
      );
      const id = created.id ?? created.data?.id ?? null;
      if (!id) {
        throw new Error('Telnyx did not return a conversation ID.');
      }
      return id;
    };

    if (!conversationId) {
      conversationId = await createConversation();
    }

    let chatCall = await this.telnyxRequest<{ content?: string; data?: { content?: string } }>(
      input.apiKey,
      `/ai/assistants/${encodeURIComponent(input.assistantId)}/chat`,
      'POST',
      {
        conversation_id: conversationId,
        content: input.message,
      },
    );
    if (!chatCall.ok && chatCall.status === 404) {
      // Recover automatically if a stored conversation_id is missing/expired in Telnyx.
      conversationId = await createConversation();
      chatCall = await this.telnyxRequest<{ content?: string; data?: { content?: string } }>(
        input.apiKey,
        `/ai/assistants/${encodeURIComponent(input.assistantId)}/chat`,
        'POST',
        {
          conversation_id: conversationId,
          content: input.message,
        },
      );
    }
    if (!chatCall.ok) {
      throw new Error(`Telnyx chat failed (${chatCall.status}).`);
    }
    const res = chatCall.data ?? {};
    const reply = (res.content ?? res.data?.content ?? '').trim();
    if (!reply) {
      throw new Error('Telnyx assistant returned an empty chat reply.');
    }
    return { conversationId, reply };
  }

  async sendWhatsAppReply(input: {
    apiKey: string;
    fromNumber: string;
    toNumber: string;
    messagingProfileId?: string | null;
    webhookUrl: string;
    text: string;
  }): Promise<{ messageId: string }> {
    const res = await this.telnyxFetch<{ data?: { id?: string } }>(
      input.apiKey,
      '/messages/whatsapp',
      'POST',
      {
        from: input.fromNumber,
        to: input.toNumber,
        ...(input.messagingProfileId ? { messaging_profile_id: input.messagingProfileId } : {}),
        webhook_url: input.webhookUrl,
        whatsapp_message: {
          type: 'text',
          text: { body: input.text },
        },
      },
    );
    return { messageId: res.data?.id ?? crypto.randomUUID() };
  }

  async placeOutboundCall(input: PlaceOutboundCallInput): Promise<{ callControlId: string }> {
    const apps = await this.telnyxFetch<{ data?: Array<{ id: string; application_name?: string }> }>(
      input.apiKey,
      '/call_control_applications',
      'GET',
    );
    const appId = apps.data?.find((a) => a.application_name === 'safi-communication-assistant')?.id ?? apps.data?.[0]?.id;
    const res = await this.telnyxFetch<{ data: { call_control_id: string } }>(input.apiKey, '/calls', 'POST', {
      connection_id: appId,
      to: input.toNumber,
      from: input.fromNumber,
      webhook_url: input.webhookUrl,
      answering_machine_detection: 'detect',
      client_state: Buffer.from(input.clientState, 'utf8').toString('base64'),
    });
    return { callControlId: res.data.call_control_id };
  }

  async answerCall(apiKey: string, callControlId: string, clientState?: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/answer`, 'POST', {
      ...(clientState ? { client_state: Buffer.from(clientState, 'utf8').toString('base64') } : {}),
    });
  }

  async startAssistantOnCall(apiKey: string, callControlId: string, assistantId: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/ai_assistant_start`, 'POST', {
      assistant: { id: assistantId },
    });
  }

  async speakAndHangup(apiKey: string, callControlId: string, sentence: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/answer`, 'POST', {});
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/speak`, 'POST', {
      payload: sentence,
      voice: 'female',
      language: 'en-US',
    });
    setTimeout(() => {
      void this.hangupCall(apiKey, callControlId).catch(() => {});
    }, 5000);
  }

  async speakOnActiveCall(
    apiKey: string,
    callControlId: string,
    sentence: string,
    clientState?: string,
  ): Promise<void> {
    try {
      await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/speak`, 'POST', {
        payload: sentence,
        voice: 'female',
        language: 'en-US',
        ...(clientState ? { client_state: Buffer.from(clientState, 'utf8').toString('base64') } : {}),
      });
    } catch (err) {
      await this.hangupCall(apiKey, callControlId).catch(() => {});
      throw err;
    }
    setTimeout(() => {
      void this.hangupCall(apiKey, callControlId).catch(() => {});
    }, 6500);
  }

  async hangupCall(apiKey: string, callControlId: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/hangup`, 'POST', {});
  }

  async fetchRecentDetailCosts(
    apiKey: string,
    opts?: { pages?: number; pageSize?: number },
  ): Promise<TelnyxDetailCostRecord[]> {
    type RawDetailRow = {
      cost?: string | number | null;
      call_control_id?: string | null;
      telnyx_session_id?: string | null;
      started_at?: string | null;
      created_at?: string | null;
    };
    const maxPages = Math.min(20, Math.max(1, opts?.pages ?? 1));
    const pageSize = Math.min(100, Math.max(1, opts?.pageSize ?? 50));

    const fetchKind = async (recordType: 'call-control' | 'ai-voice-assistant'): Promise<TelnyxDetailCostRecord[]> => {
      const out: TelnyxDetailCostRecord[] = [];
      for (let page = 1; page <= maxPages; page += 1) {
        const res = await this.telnyxRequest<{ data?: RawDetailRow[] }>(
          apiKey,
          `/detail_records?filter[record_type]=${recordType}&page[number]=${page}&page[size]=${pageSize}`,
          'GET',
        );
        if (!res.ok || !Array.isArray(res.data?.data) || res.data.data.length === 0) break;
        for (const row of res.data.data) {
          const costNum = Number(row.cost ?? 0);
          if (!Number.isFinite(costNum) || costNum < 0) continue;
          out.push({
            recordType,
            costUsd: costNum,
            callControlId: typeof row.call_control_id === 'string' ? row.call_control_id : null,
            telnyxSessionId: typeof row.telnyx_session_id === 'string' ? row.telnyx_session_id : null,
            startedAt:
              typeof row.started_at === 'string'
                ? row.started_at
                : typeof row.created_at === 'string'
                  ? row.created_at
                  : null,
          });
        }
        if (res.data.data.length < pageSize) break;
      }
      return out;
    };

    const [ccRows, aiRows] = await Promise.all([
      fetchKind('call-control').catch(() => [] as TelnyxDetailCostRecord[]),
      fetchKind('ai-voice-assistant').catch(() => [] as TelnyxDetailCostRecord[]),
    ]);
    return [...ccRows, ...aiRows];
  }

  async transferCall(
    apiKey: string,
    callControlId: string,
    targetPhoneNumber: string,
    clientState?: string,
  ): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/transfer`, 'POST', {
      to: targetPhoneNumber,
      timeout_secs: 25,
      ...(clientState ? { client_state: Buffer.from(clientState, 'utf8').toString('base64') } : {}),
    });
  }
}

export class MockTelnyxClient implements TelnyxClient {
  public assistantSeq = 0;
  public numberSeq = 0;
  public msgSeq = 0;
  public readonly invalidKeys = new Set<string>();
  public readonly accountPublicKeys = new Map<string, string>();
  public readonly accountNumbers = new Map<string, Map<string, TelnyxNumberInfo>>();
  public readonly whatsappConnectedNumbers = new Map<string, Set<string>>();
  public readonly whatsappWebhookLinked = new Set<string>();
  public readonly assistants = new Map<string, CreateAssistantInput & { apiKey: string }>();
  public readonly deletedAssistants = new Set<string>();
  public readonly phoneAssignments: AssignNumberInput[] = [];
  public readonly outboundCalls: PlaceOutboundCallInput[] = [];
  public readonly actions: Array<{ type: string; callControlId: string; detail?: string }> = [];
  public detailCostRecords: TelnyxDetailCostRecord[] = [];
  public readonly conversations = new Map<string, Array<{ role: 'user' | 'assistant'; text: string }>>();
  public readonly sentWhatsAppMessages: Array<{
    apiKey: string;
    from: string;
    to: string;
    text: string;
    at: string;
  }> = [];

  private getAcctNumbers(apiKey: string): Map<string, TelnyxNumberInfo> {
    let map = this.accountNumbers.get(apiKey);
    if (!map) {
      map = new Map();
      this.accountNumbers.set(apiKey, map);
    }
    return map;
  }

  async verifyAccountKey(apiKey: string): Promise<{ valid: boolean; publicKey: string | null }> {
    if (this.invalidKeys.has(apiKey) || apiKey.startsWith('BAD_')) {
      return { valid: false, publicKey: null };
    }
    return { valid: true, publicKey: this.accountPublicKeys.get(apiKey) ?? null };
  }

  async findNumberInAccount(apiKey: string, phoneNumber: string): Promise<TelnyxNumberInfo | null> {
    return this.getAcctNumbers(apiKey).get(phoneNumber) ?? null;
  }

  async orderLocalNumber(
    apiKey: string,
    opts: { country: string; areaCode: string | null },
  ): Promise<{ id: string; phoneNumber: string }> {
    this.numberSeq += 1;
    const area = opts.areaCode ?? '512';
    const suffix = String(1000 + this.numberSeq).slice(-4);
    const phoneNumber = `+1${area}555${suffix}`;
    const id = `mock-num-${this.numberSeq}`;
    this.getAcctNumbers(apiKey).set(phoneNumber, {
      id,
      phoneNumber,
      status: 'active',
      connectionId: null,
      messagingProfileId: null,
    });
    return { id, phoneNumber };
  }

  async createAssistant(input: CreateAssistantInput): Promise<{ assistantId: string; recordingOff: boolean }> {
    this.assistantSeq += 1;
    const assistantId = `mock-asst-${this.assistantSeq}`;
    this.assistants.set(assistantId, input);
    return { assistantId, recordingOff: input.template.recording === 'off' };
  }

  async deleteAssistant(_apiKey: string, assistantId: string): Promise<void> {
    this.deletedAssistants.add(assistantId);
    this.assistants.delete(assistantId);
  }

  async assignPhoneNumberToAssistant(input: AssignNumberInput): Promise<void> {
    this.phoneAssignments.push(input);
    const info = this.getAcctNumbers(input.apiKey).get(input.phoneNumber);
    if (info) {
      info.connectionId = `mock-app-${input.webhookUrl}`;
    }
  }

  async assignPhoneNumberMessaging(input: {
    apiKey: string;
    phoneNumber: string;
    messagingWebhookUrl: string;
  }): Promise<{ messagingProfileId: string }> {
    const profileId = `mock-mp-${input.messagingWebhookUrl}`;
    const info = this.getAcctNumbers(input.apiKey).get(input.phoneNumber);
    if (info) {
      info.messagingProfileId = profileId;
    }
    return { messagingProfileId: profileId };
  }

  async unassignPhoneNumber(apiKey: string, phoneNumber: string): Promise<void> {
    const info = this.getAcctNumbers(apiKey).get(phoneNumber);
    if (info) {
      info.connectionId = null;
      info.messagingProfileId = null;
    }
    this.whatsappWebhookLinked.delete(phoneNumber);
  }

  setWhatsAppConnected(apiKey: string, phoneNumber: string, connected = true): void {
    let set = this.whatsappConnectedNumbers.get(apiKey);
    if (!set) {
      set = new Set();
      this.whatsappConnectedNumbers.set(apiKey, set);
    }
    if (connected) set.add(phoneNumber);
    else set.delete(phoneNumber);
  }

  async getWhatsAppPhoneStatus(
    apiKey: string,
    phoneNumber: string,
  ): Promise<{ connected: boolean; messagingProfileId: string | null }> {
    const connected = this.whatsappConnectedNumbers.get(apiKey)?.has(phoneNumber) ?? false;
    const info = this.getAcctNumbers(apiKey).get(phoneNumber);
    return {
      connected,
      messagingProfileId: info?.messagingProfileId ?? null,
    };
  }

  async enableWhatsAppChatterWebhook(input: {
    apiKey: string;
    phoneNumber: string;
    messagingProfileId: string | null;
    messagingWebhookUrl: string;
  }): Promise<{ messagingProfileId: string }> {
    const profileId = input.messagingProfileId ?? `mock-mp-${input.messagingWebhookUrl}`;
    const info = this.getAcctNumbers(input.apiKey).get(input.phoneNumber);
    if (info) {
      info.messagingProfileId = profileId;
    }
    this.whatsappWebhookLinked.add(input.phoneNumber);
    return { messagingProfileId: profileId };
  }

  async inspectPhoneState(
    apiKey: string,
    opts: {
      phoneNumber: string | null;
      assistantId: string | null;
      expectedCallWebhookUrl: string;
      expectedMessageWebhookUrl: string;
    },
  ): Promise<TelnyxLiveInspection> {
    const info = opts.phoneNumber ? this.getAcctNumbers(apiKey).get(opts.phoneNumber) : undefined;
    const asst = opts.assistantId ? this.assistants.get(opts.assistantId) : undefined;
    const waConnected = opts.phoneNumber ? this.whatsappConnectedNumbers.get(apiKey)?.has(opts.phoneNumber) ?? false : false;
    const msgLinked = Boolean(
      opts.phoneNumber &&
        (this.whatsappWebhookLinked.has(opts.phoneNumber) ||
          info?.messagingProfileId === `mock-mp-${opts.expectedMessageWebhookUrl}`),
    );
    return {
      numberInAccount: Boolean(info && info.status === 'active'),
      numberOnReceptionist: Boolean(info && info.connectionId === `mock-app-${opts.expectedCallWebhookUrl}`),
      assistantInAccount: Boolean(asst),
      recordingOff: asst ? asst.template.recording === 'off' : true,
      whatsappConnected: waConnected,
      messagesReachService: waConnected && msgLinked,
    };
  }

  async askAssistantText(input: {
    apiKey: string;
    assistantId: string;
    conversationId?: string | null;
    message: string;
  }): Promise<{ conversationId: string; reply: string }> {
    const asst = this.assistants.get(input.assistantId);
    if (!asst) {
      throw new Error(`Mock assistant ${input.assistantId} not found.`);
    }
    const conversationId = input.conversationId || crypto.randomUUID();
    const history = this.conversations.get(conversationId) ?? [];
    history.push({ role: 'user', text: input.message });

    // Extract customer question if wrapped with channel prefix
    const lower = input.message.toLowerCase();
    let reply: string;
    if (/\b(book|appointment|fitting|meeting|schedule|transfer|speak to)\b/i.test(lower)) {
      reply = 'I cannot make bookings or transfer calls in chat. Please call our telephone number directly.';
    } else {
      const matched = asst.template.knowledge.find((k) => {
        const words = k.title.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
        return words.some((w) => lower.includes(w));
      }) ?? asst.template.knowledge[0];
      reply = `${matched.text} (Turn ${history.length})`;
    }
    history.push({ role: 'assistant', text: reply });
    this.conversations.set(conversationId, history);
    return { conversationId, reply };
  }

  async sendWhatsAppReply(input: {
    apiKey: string;
    fromNumber: string;
    toNumber: string;
    text: string;
  }): Promise<{ messageId: string }> {
    this.msgSeq += 1;
    this.sentWhatsAppMessages.push({
      apiKey: input.apiKey,
      from: input.fromNumber,
      to: input.toNumber,
      text: input.text,
      at: new Date().toISOString(),
    });
    return { messageId: `mock-wamid-${this.msgSeq}` };
  }

  async placeOutboundCall(input: PlaceOutboundCallInput): Promise<{ callControlId: string }> {
    this.outboundCalls.push(input);
    const callControlId = `mock-ccid-out-${this.outboundCalls.length}`;
    this.actions.push({ type: 'outbound', callControlId, detail: input.assistantId });
    return { callControlId };
  }

  async answerCall(_apiKey: string, callControlId: string): Promise<void> {
    this.actions.push({ type: 'answer', callControlId });
  }

  async startAssistantOnCall(_apiKey: string, callControlId: string, assistantId: string): Promise<void> {
    this.actions.push({ type: 'ai_assistant_start', callControlId, detail: assistantId });
  }

  async speakAndHangup(_apiKey: string, callControlId: string, sentence: string): Promise<void> {
    this.actions.push({ type: 'speak_and_hangup', callControlId, detail: sentence });
  }

  async speakOnActiveCall(_apiKey: string, callControlId: string, sentence: string): Promise<void> {
    this.actions.push({ type: 'speak_on_active', callControlId, detail: sentence });
  }

  async hangupCall(_apiKey: string, callControlId: string): Promise<void> {
    this.actions.push({ type: 'hangup', callControlId });
  }

  async fetchRecentDetailCosts(): Promise<TelnyxDetailCostRecord[]> {
    return this.detailCostRecords;
  }

  async transferCall(
    _apiKey: string,
    callControlId: string,
    targetPhoneNumber: string,
    _clientState?: string,
  ): Promise<void> {
    this.actions.push({ type: 'transfer', callControlId, detail: targetPhoneNumber });
  }
}
