// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import fs from 'node:fs';
import path from 'node:path';
import Ajv2020Import, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import { AppProblemError, assertNoPhoneNumbers, assertNoSecrets, findPhoneNumberPaths } from './security.js';
import type {
  BusinessDescription,
  ConnectAccountRequest,
  PhoneReport,
  PhoneTemplate,
  ProblemErrorItem,
  ReceptionistTemplate,
  ServiceEvent,
} from './types.js';

const Ajv2020 = Ajv2020Import as unknown as new (opts: Record<string, unknown>) => {
  compile: <T>(schema: Record<string, unknown>) => ValidateFunction<T>;
  validateSchema: (schema: Record<string, unknown>) => boolean;
  errors?: ErrorObject[] | null;
};
const addFormats = addFormatsImport as unknown as (ajv: unknown) => void;

function resolveSpecsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'specs'),
    path.resolve(import.meta.dirname, '..', 'specs'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'receptionist-template.schema.json'))) {
      return dir;
    }
  }
  throw new Error('Could not locate specs directory.');
}

const specsDir = resolveSpecsDir();

export const receptionistTemplateSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'receptionist-template.schema.json'), 'utf8'),
) as Record<string, unknown>;

export const phoneTemplateSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'phone-template.schema.json'), 'utf8'),
) as Record<string, unknown>;

export const phoneReportSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'phone-report.schema.json'), 'utf8'),
) as Record<string, unknown>;

export const businessSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'business.schema.json'), 'utf8'),
) as Record<string, unknown>;

export const lotusBusiness = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'lotus-ai-works.business.json'), 'utf8'),
) as { contact?: { phone?: string } };

export const eventSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'event.schema.json'), 'utf8'),
) as Record<string, unknown>;

const connectAccountRequestSchema: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['api_key', 'agrees_to_charges', 'people', 'test_callers'],
  properties: {
    api_key: { type: 'string', minLength: 10, maxLength: 500 },
    agrees_to_charges: { const: true },
    people: {
      type: 'array',
      minItems: 0,
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'telephone'],
        properties: {
          id: { type: 'string', pattern: '^[a-z][a-z0-9]*(-[a-z0-9]+)*$', maxLength: 63 },
          telephone: { type: 'string', pattern: '^\\+[1-9][0-9]{6,14}$' },
        },
      },
    },
    test_callers: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      uniqueItems: true,
      items: { type: 'string', pattern: '^\\+[1-9][0-9]{6,14}$' },
    },
  },
};

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

export const validateReceptionistTemplateSchema = ajv.compile<ReceptionistTemplate>(receptionistTemplateSchema);
export const validatePhoneTemplateSchema = ajv.compile<PhoneTemplate>(phoneTemplateSchema);
export const validatePhoneReportSchema = ajv.compile<PhoneReport>(phoneReportSchema);
export const validateBusinessSchema = ajv.compile<BusinessDescription>(businessSchema);
export const validateEventSchema = ajv.compile<ServiceEvent>(eventSchema);
export const validateConnectAccountSchema = ajv.compile<ConnectAccountRequest>(connectAccountRequestSchema);

export function formatAjvErrors(errors: ErrorObject[] | null | undefined, prefix = ''): ProblemErrorItem[] {
  if (!errors || errors.length === 0) return [];
  return errors.map((err) => ({
    path: `${prefix}${err.instancePath || '/'}`,
    message: err.message ?? 'Schema validation failed.',
  }));
}

export function greetingDisclosesAi(greeting: string): boolean {
  return /\b(?:i\s+am|i'm|this\s+is|you(?:'re|\s+are)\s+speaking\s+(?:with|to))\s+(?:an?\s+)?(?:ai|a\.i\.|artificial\s+intelligence)\b|\b(?:ai|a\.i\.|artificial\s+intelligence)\s+(?:receptionist|assistant|agent)\b/i.test(
    greeting,
  );
}

export function validateReceptionistTemplate(template: unknown): ReceptionistTemplate {
  assertNoSecrets(template, '/template');

  if (template && typeof template === 'object') {
    const record = template as Record<string, unknown>;
    const { knowledge, ...nonKnowledge } = record;
    assertNoPhoneNumbers(nonKnowledge, '/template');

    const publicBusinessPhone = lotusBusiness.contact?.phone;
    if (Array.isArray(knowledge)) {
      const sanitizedKnowledge = knowledge.map((item) => {
        if (item && typeof item === 'object' && publicBusinessPhone) {
          const obj = item as Record<string, unknown>;
          return {
            ...obj,
            text: typeof obj.text === 'string' ? obj.text.split(publicBusinessPhone).join('') : obj.text,
          };
        }
        return item;
      });
      assertNoPhoneNumbers(sanitizedKnowledge, '/template/knowledge');
    }
  }

  const ok = validateReceptionistTemplateSchema(template);
  if (!ok) {
    throw new AppProblemError(
      'template-fails-schema',
      'The Receptionist Template does not pass receptionist-template.schema.json.',
      400,
      formatAjvErrors(validateReceptionistTemplateSchema.errors, '/template'),
    );
  }

  const parsed = template as ReceptionistTemplate;
  if (!greetingDisclosesAi(parsed.greeting)) {
    throw new AppProblemError(
      'rule-violation',
      'The greeting must say that the receptionist is an AI.',
      400,
      [{ path: '/template/greeting', message: 'Greeting must state it is an AI.' }],
    );
  }

  return parsed;
}

export function validateBusinessDescriptionFile(business: unknown): BusinessDescription {
  assertNoSecrets(business, '/business');
  const ok = validateBusinessSchema(business);
  if (!ok) {
    throw new AppProblemError(
      'file-fails-schema',
      'The business description does not pass business.schema.json.',
      400,
      formatAjvErrors(validateBusinessSchema.errors, '/business'),
    );
  }
  return business as BusinessDescription;
}

export function validatePhoneTemplateFile(
  template: unknown,
  business?: BusinessDescription,
): PhoneTemplate {
  assertNoSecrets(template, '/template');

  if (template && typeof template === 'object') {
    const record = template as Record<string, unknown>;
    const { knowledge, ...nonKnowledge } = record;
    const phoneHits = findPhoneNumberPaths(nonKnowledge, '/template');
    if (phoneHits.length > 0) {
      throw new AppProblemError(
        'file-fails-schema',
        'A Phone Template must never contain a telephone number.',
        400,
        phoneHits,
      );
    }

    const publicPhone = business?.contact?.phone;
    if (Array.isArray(knowledge)) {
      const sanitizedKnowledge = knowledge.map((item) => {
        if (item && typeof item === 'object' && publicPhone) {
          const obj = item as Record<string, unknown>;
          return {
            ...obj,
            text: typeof obj.text === 'string' ? obj.text.split(publicPhone).join('') : obj.text,
          };
        }
        return item;
      });
      const knowledgePhoneHits = findPhoneNumberPaths(sanitizedKnowledge, '/template/knowledge');
      if (knowledgePhoneHits.length > 0) {
        throw new AppProblemError(
          'file-fails-schema',
          'A Phone Template must never contain a telephone number.',
          400,
          knowledgePhoneHits,
        );
      }
    }
  }

  const ok = validatePhoneTemplateSchema(template);
  if (!ok) {
    throw new AppProblemError(
      'file-fails-schema',
      'The Phone Template does not pass phone-template.schema.json.',
      400,
      formatAjvErrors(validatePhoneTemplateSchema.errors, '/template'),
    );
  }

  const parsed = template as PhoneTemplate;
  if (!greetingDisclosesAi(parsed.greeting)) {
    throw new AppProblemError(
      'file-fails-schema',
      'The Phone Template greeting must say that it is an AI.',
      400,
      [{ path: '/template/greeting', message: 'Greeting must state it is an AI.' }],
    );
  }
  if (!greetingDisclosesAi(parsed.chatter.opening)) {
    throw new AppProblemError(
      'file-fails-schema',
      'The Phone Template chatter opening must say that it is an AI.',
      400,
      [{ path: '/template/chatter/opening', message: 'Chatter opening must state it is an AI.' }],
    );
  }
  if (business && parsed.business !== business.id) {
    throw new AppProblemError(
      'file-fails-schema',
      'The Phone Template business field must equal id in the business description.',
      400,
      [{ path: '/template/business', message: `Expected "${business.id}", got "${parsed.business}".` }],
    );
  }

  return parsed;
}

export function deriveReceptionistTemplate(phoneTemplate: PhoneTemplate): ReceptionistTemplate {
  const derived: ReceptionistTemplate = {
    schema_version: phoneTemplate.schema_version,
    name: phoneTemplate.name,
    business: phoneTemplate.business,
    greeting: phoneTemplate.greeting,
    says_it_is_ai: phoneTemplate.says_it_is_ai,
    voice: phoneTemplate.voice,
    language: phoneTemplate.language,
    knowledge: structuredClone(phoneTemplate.knowledge),
    calendar: {
      provider: phoneTemplate.calendar.provider,
      event: phoneTemplate.calendar.event,
      timezone: phoneTemplate.calendar.timezone,
    },
    transfer_to: [...phoneTemplate.transfer_to],
    outbound: {
      allowed: phoneTemplate.outbound.allowed,
      needs_owner_approval: phoneTemplate.outbound.needs_owner_approval,
    },
    limits: {
      calls_per_day: phoneTemplate.limits.calls_per_day,
      minutes_per_call: phoneTemplate.limits.minutes_per_call,
      cost_per_day_usd: phoneTemplate.limits.cost_per_day_usd,
    },
    recording: phoneTemplate.recording,
  };

  if (!validateReceptionistTemplateSchema(derived)) {
    throw new AppProblemError(
      'file-fails-schema',
      'Derived Receptionist Template failed schema validation.',
      400,
      formatAjvErrors(validateReceptionistTemplateSchema.errors, '/template'),
    );
  }

  return derived;
}

export function validateConnectAccountBody(body: unknown): ConnectAccountRequest {
  if (!validateConnectAccountSchema(body)) {
    throw new AppProblemError(
      'invalid-request',
      'The connect_account request does not match its schema.',
      400,
      formatAjvErrors(validateConnectAccountSchema.errors),
    );
  }
  const parsed = body as ConnectAccountRequest;
  const seenIds = new Set<string>();
  for (const person of parsed.people) {
    if (seenIds.has(person.id)) {
      throw new AppProblemError('invalid-request', `Duplicate person id "${person.id}" in people.`, 400, [
        { path: '/people', message: `Duplicate person id "${person.id}".` },
      ]);
    }
    seenIds.add(person.id);
  }
  return parsed;
}

export function validateDynamicDraft202012(schemaObj: Record<string, unknown>, data: unknown): void {
  const localAjv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(localAjv);
  let validator: ValidateFunction<unknown>;
  try {
    validator = localAjv.compile(schemaObj);
  } catch (err) {
    throw new AppProblemError('invalid-request', `Invalid JSON Schema: ${(err as Error).message}`, 400);
  }
  if (!validator(data)) {
    throw new AppProblemError(
      'template-fails-schema',
      'The Template does not pass the schema sent with it.',
      400,
      formatAjvErrors(validator.errors, '/template'),
    );
  }
}

export function validateEventShape(event: ServiceEvent): void {
  assertNoSecrets(event, '');
  assertNoPhoneNumbers(event, '');
  if (!validateEventSchema(event)) {
    throw new AppProblemError(
      'invalid-request',
      'Event does not match event.schema.json.',
      500,
      formatAjvErrors(validateEventSchema.errors),
    );
  }
}
