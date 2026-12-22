// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { runWorkshopChat, type ChatMessage } from './chat.js';
import type { AppConfig } from './config.js';
import type { GatewayClient } from './gateway-client.js';
import { extractOwnerGuidFromBearer } from './gateway-app.js';
import { receptionistTemplateSchema, validateReceptionistTemplate } from './schemas.js';
import { AppProblemError, assertNoSecrets } from './security.js';
import type { CallerContext, CommunicationAssistantService } from './service.js';
import type { KnowledgeItem, ReceptionistTemplate } from './types.js';

export interface AuthIdentity extends CallerContext {
  email?: string;
}

export type AuthResolver = (authHeader: string | undefined) => Promise<AuthIdentity>;

function hasOperatorClaim(jwtToken: string): boolean {
  const parts = jwtToken.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      role?: string;
      email?: string;
      app_metadata?: { role?: string };
      user_metadata?: { role?: string };
    };
    return (
      payload.app_metadata?.role === 'operator' ||
      payload.user_metadata?.role === 'operator' ||
      payload.role === 'operator'
    );
  } catch {
    return false;
  }
}

export function createSupabaseAuthResolver(config: AppConfig): AuthResolver {
  const supabase =
    config.supabaseUrl && config.supabaseAnonKey
      ? createClient(config.supabaseUrl, config.supabaseAnonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        })
      : null;

  return async (authHeader: string | undefined) => {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppProblemError('not-signed-in', 'The sign-in token is missing or invalid.', 401);
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new AppProblemError('not-signed-in', 'The sign-in token is missing or invalid.', 401);
    }

    if (supabase) {
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data.user) {
        throw new AppProblemError('not-signed-in', 'The sign-in token is invalid or expired.', 401);
      }
      const userGuid = data.user.id.toLowerCase();
      const email = (data.user.email ?? '').toLowerCase();
      const isOperator =
        config.operatorUserIds.includes(userGuid) ||
        (Boolean(email) && config.operatorEmails.includes(email)) ||
        data.user.app_metadata?.role === 'operator' ||
        data.user.user_metadata?.role === 'operator';
      return { userGuid, bearerToken: token, isOperator, email };
    }

    const userGuid = extractOwnerGuidFromBearer(authHeader);
    const isOperator = config.operatorUserIds.includes(userGuid) || hasOperatorClaim(token);
    return { userGuid, bearerToken: token, isOperator };
  };
}

interface RequestWithRaw extends Request {
  rawBody?: Buffer;
}

export function createApp(deps: {
  config: AppConfig;
  service: CommunicationAssistantService;
  gateway: GatewayClient;
  authResolver?: AuthResolver;
}) {
  const app = express();
  const resolveAuth = deps.authResolver ?? createSupabaseAuthResolver(deps.config);

  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as RequestWithRaw).rawBody = buf;
      },
    }),
  );

  const requireCaller = async (req: Request): Promise<AuthIdentity> => {
    return resolveAuth(req.header('authorization'));
  };

  const requireToolAuth = (req: Request): void => {
    const auth = req.header('authorization');
    const expected = `Bearer ${deps.config.receptionistToolSecret}`;
    if (!auth || auth !== expected) {
      throw new AppProblemError('not-signed-in', 'Invalid receptionist tool token.', 401);
    }
  };

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'communication-assistant' });
  });

  app.get('/v1/config/public', (_req, res) => {
    res.json({
      supabase_url: deps.config.supabaseUrl,
      supabase_anon_key: deps.config.supabaseAnonKey,
    });
  });

  app.get('/v1/me', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      res.json({
        user_guid: caller.userGuid,
        email: caller.email ?? null,
        is_operator: caller.isOperator,
      });
    } catch (err) {
      next(err);
    }
  });

  // ===========================================================================
  // SOW 00/14/01: The Phone and Chatter (/tools/phone/*)
  // ===========================================================================

  // 1. connect_account + safe non-secret summary & independent test-caller append
  app.get('/tools/phone/account', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const summary = await deps.service.getCustomerAccountSummary(caller.userGuid);
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  app.post('/tools/phone/account/test-callers', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const summary = await deps.service.addAccountTestCallers(caller.userGuid, req.body);
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/tools/phone/account', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const summary = await deps.service.updateConnectedAccountSettings(caller.userGuid, req.body);
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  app.put('/tools/phone/account', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const record = await deps.service.connectAccount(caller.userGuid, req.body);
      res.json(record);
    } catch (err) {
      next(err);
    }
  });

  // 2. list_accounts
  app.get('/tools/phone/accounts', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const result = await deps.service.listAccounts(caller);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // 3. set_up_phone
  app.post('/tools/phone/phones', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const result = await deps.service.setUpPhone({
        caller,
        idempotencyKey: req.header('idempotency-key'),
        body: req.body,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  // 4. list_phones
  app.get('/tools/phone/phones', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const result = await deps.service.listPhones(caller);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // 5. get_phone
  app.get('/tools/phone/phones/:phone_guid', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const phone = await deps.service.getPhone(caller, String(req.params.phone_guid ?? ''));
      res.json(phone);
    } catch (err) {
      next(err);
    }
  });

  // 6. get_phone_report
  app.get('/tools/phone/phones/:phone_guid/report', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const report = await deps.service.getPhoneReport(caller, String(req.params.phone_guid ?? ''));
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  // 7. remove_phone
  app.post('/tools/phone/phones/:phone_guid/removal', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const phone = await deps.service.removePhone(caller, String(req.params.phone_guid ?? ''));
      res.json(phone);
    } catch (err) {
      next(err);
    }
  });

  // 8. read_whatsapp_code
  app.get('/tools/phone/phones/:phone_guid/whatsapp-code', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const code = await deps.service.readWhatsAppCode(caller, String(req.params.phone_guid ?? ''));
      res.json(code);
    } catch (err) {
      next(err);
    }
  });

  // 9. switch_chatter_on
  app.post('/tools/phone/phones/:phone_guid/chatter', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const phone = await deps.service.switchChatterOn(caller, String(req.params.phone_guid ?? ''));
      res.json(phone);
    } catch (err) {
      next(err);
    }
  });

  // 10. switch_chatter_off
  app.post('/tools/phone/phones/:phone_guid/chatter/off', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const caller = await requireCaller(req);
      const phone = await deps.service.switchChatterOff(caller, String(req.params.phone_guid ?? ''));
      res.json(phone);
    } catch (err) {
      next(err);
    }
  });

  // 11. receive_message_event (Telnyx webhook, verified by Ed25519 signature)
  app.post('/tools/phone/message-events', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawBody = (req as RequestWithRaw).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
      const ack = await deps.service.receiveMessageEvent({
        rawBody,
        signature: req.header('telnyx-signature-ed25519'),
        timestamp: req.header('telnyx-timestamp'),
        body: req.body,
      });
      res.json(ack);
    } catch (err) {
      next(err);
    }
  });

  // ===========================================================================
  // SOW 00-04 Operations (/v1/*)
  // ===========================================================================

  // Legacy connect_telnyx (preserved for SOW 00-04 Lotus AI Works front desk compatibility)
  app.post('/v1/telnyx/connect', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const body = req.body as { telnyx_api_key?: string; telnyx_public_key?: string; phone_number?: string };
      const status = await deps.service.connectTelnyx(ownerGuid, {
        telnyx_api_key: String(body?.telnyx_api_key ?? ''),
        telnyx_public_key: typeof body?.telnyx_public_key === 'string' ? body.telnyx_public_key : undefined,
        phone_number: typeof body?.phone_number === 'string' ? body.phone_number : undefined,
      });
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/test-callers', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const callers = await deps.service.listTestCallers(ownerGuid);
      res.json({ test_callers: callers });
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/test-callers', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const body = req.body as { label?: string; phone_number?: string; agreed_in_writing?: boolean };
      const created = await deps.service.addTestCaller(ownerGuid, {
        label: String(body?.label ?? ''),
        phone_number: String(body?.phone_number ?? ''),
        agreed_in_writing: Boolean(body?.agreed_in_writing),
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/templates/register', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { bearerToken } = await requireCaller(req);
      const idempotencyKey = req.header('idempotency-key') || uuidv7();
      const body = req.body as { template?: unknown; name?: string; source_uri?: string | null };
      const tplInput = body?.template ?? req.body;
      const valid = validateReceptionistTemplate(tplInput) as ReceptionistTemplate;
      const record = await deps.gateway.registerTemplate({
        bearerToken,
        idempotencyKey,
        name: typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : valid.name,
        parentTemplateGuid: null,
        schema: receptionistTemplateSchema,
        template: valid,
        sourceUri: typeof body?.source_uri === 'string' ? body.source_uri : null,
      });
      res.status(201).json(record);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/receptionists', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid, bearerToken } = await requireCaller(req);
      const idempotencyKey = req.header('idempotency-key');
      if (!idempotencyKey) {
        throw new AppProblemError('invalid-request', 'Idempotency-Key header is required.', 400);
      }
      const body = req.body as { template_guid?: string; name?: string };
      const result = await deps.service.createReceptionist({
        ownerGuid,
        bearerToken,
        idempotencyKey,
        templateGuid: String(body?.template_guid ?? ''),
        name: typeof body?.name === 'string' ? body.name : undefined,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/receptionists', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const receptionists = await deps.service.listReceptionists(ownerGuid);
      res.json({ receptionists });
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/receptionists/:instance_guid', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const rec = await deps.service.getReceptionist(ownerGuid, String(req.params.instance_guid ?? ''));
      res.json(rec);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/receptionists/:instance_guid/changes', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const idempotencyKey = req.header('idempotency-key') || uuidv7();
      const body = req.body as {
        field?: 'greeting' | 'knowledge';
        greeting?: string;
        knowledge?: KnowledgeItem[];
        reason?: string;
      };
      const result = await deps.service.proposeChange({
        ownerGuid,
        idempotencyKey,
        instanceGuid: String(req.params.instance_guid ?? ''),
        field: body?.field as 'greeting' | 'knowledge',
        greeting: body?.greeting,
        knowledge: body?.knowledge,
        reason: body?.reason,
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/changes', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const instanceGuid = typeof req.query.instance_guid === 'string' ? req.query.instance_guid : undefined;
      const changes = await deps.service.listChanges(ownerGuid, instanceGuid);
      res.json({ changes });
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/changes/:change_guid/approve', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid, bearerToken } = await requireCaller(req);
      const idempotencyKey = req.header('idempotency-key') || uuidv7();
      const result = await deps.service.approveChange({
        ownerGuid,
        bearerToken,
        idempotencyKey,
        changeGuid: String(req.params.change_guid ?? ''),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/changes/:change_guid/reject', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const result = await deps.service.rejectChange(ownerGuid, String(req.params.change_guid ?? ''));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/receptionists/:instance_guid/outbound-calls', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const idempotencyKey = req.header('idempotency-key') || uuidv7();
      const body = req.body as { test_caller_id?: string; reason?: string };
      const result = await deps.service.requestOutboundCall({
        ownerGuid,
        idempotencyKey,
        instanceGuid: String(req.params.instance_guid ?? ''),
        testCallerId: String(body?.test_caller_id ?? ''),
        reason: String(body?.reason ?? ''),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/outbound-calls', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const instanceGuid = typeof req.query.instance_guid === 'string' ? req.query.instance_guid : undefined;
      const requests = await deps.service.listOutboundRequests(ownerGuid, instanceGuid);
      res.json({ requests });
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/outbound-calls/:request_guid/approve', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const idempotencyKey = req.header('idempotency-key') || uuidv7();
      const result = await deps.service.approveOutboundCall({
        ownerGuid,
        idempotencyKey,
        requestGuid: String(req.params.request_guid ?? ''),
      });
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/calls', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const instanceGuid = typeof req.query.instance_guid === 'string' ? req.query.instance_guid : undefined;
      const limit = req.query.limit ? Math.min(100, Math.max(1, Number(req.query.limit))) : 50;
      const offset = req.query.offset ? Math.max(0, Number(req.query.offset)) : 0;
      const data = await deps.service.listCalls(ownerGuid, instanceGuid, limit, offset);
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/calls/:call_guid', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid } = await requireCaller(req);
      const call = await deps.service.getCall(ownerGuid, String(req.params.call_guid ?? ''));
      res.json(call);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/webhooks/telnyx/calls', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawBody = (req as RequestWithRaw).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
      const ack = await deps.service.receiveCallEvent({
        rawBody,
        signature: req.header('telnyx-signature-ed25519'),
        timestamp: req.header('telnyx-timestamp'),
        body: req.body,
      });
      res.json(ack);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/tools/book-consultation', async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireToolAuth(req);
      const body = req.body as {
        instance_guid?: string;
        call_guid?: string;
        call_control_id?: string;
        caller_name?: string;
        caller_email?: string;
        start_time?: string;
        notes?: string;
      };
      const callControlId =
        req.header('x-telnyx-call-control-id') ??
        req.header('telnyx-call-control-id') ??
        (typeof body?.call_control_id === 'string' ? body.call_control_id : undefined);
      const result = await deps.service.bookConsultation({
        instanceGuid: String(body?.instance_guid ?? req.query.instance_guid ?? ''),
        callGuid: String(body?.call_guid ?? req.query.call_guid ?? ''),
        callControlId,
        idempotencyKey: req.header('idempotency-key') || uuidv7(),
        callerName: String(body?.caller_name ?? ''),
        callerEmail: String(body?.caller_email ?? ''),
        startTime: String(body?.start_time ?? ''),
        notes: typeof body?.notes === 'string' ? body.notes : undefined,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/tools/transfer-call', async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireToolAuth(req);
      const body = req.body as {
        instance_guid?: string;
        call_guid?: string;
        call_control_id?: string;
        target_id?: string;
      };
      const callControlId =
        req.header('x-telnyx-call-control-id') ??
        req.header('telnyx-call-control-id') ??
        (typeof body?.call_control_id === 'string' ? body.call_control_id : undefined);
      const result = await deps.service.transferCall({
        instanceGuid: String(body?.instance_guid ?? req.query.instance_guid ?? ''),
        callGuid: String(body?.call_guid ?? req.query.call_guid ?? ''),
        callControlId,
        targetId: String(body?.target_id ?? ''),
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/chat', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userGuid: ownerGuid, bearerToken } = await requireCaller(req);
      const body = req.body as { messages?: ChatMessage[] };
      if (!Array.isArray(body?.messages)) {
        throw new AppProblemError('invalid-request', 'messages array is required.', 400);
      }
      assertNoSecrets(body.messages, '/messages');
      const result = await runWorkshopChat({
        config: deps.config,
        service: deps.service,
        gateway: deps.gateway,
        ownerGuid,
        bearerToken,
        messages: body.messages,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  const webDist = path.resolve(process.cwd(), 'web', 'dist');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/v1/') || req.path.startsWith('/api/') || req.path.startsWith('/tools/')) {
        next();
        return;
      }
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppProblemError) {
      res.status(err.problem.status).type('application/problem+json').json(err.problem);
      return;
    }
    const errObj = err as Error & { cause?: unknown };
    const message = errObj?.message ?? 'Internal server error.';
    const causeMsg = errObj?.cause instanceof Error ? ` (${errObj.cause.message})` : '';
    console.error('Unhandled error:', `${message}${causeMsg}`.replace(/\bKEY[0-9A-Za-z_-]{16,}\b/g, '<REDACTED>'));
    res.status(500).type('application/problem+json').json({
      type: 'internal',
      title: 'An unexpected error occurred.',
      status: 500,
    });
  });

  return app;
}
