// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import 'dotenv/config';
import { v7 as uuidv7 } from 'uuid';

function getBaseUrl(): string {
  const raw =
    process.env.PHONE_BASE_URL ||
    process.env.SERVICE_BASE_URL ||
    process.env.PUBLIC_BASE_URL ||
    `http://127.0.0.1:${process.env.PORT ?? 3000}`;
  return raw.replace(/\/$/, '');
}

async function resolveOperatorToken(): Promise<string> {
  const direct =
    process.env.PHONE_OPERATOR_TOKEN ||
    process.env.OPERATOR_TOKEN ||
    process.env.OPERATOR_BEARER_TOKEN ||
    process.env.PHONE_TOKEN;
  if (direct && direct.trim()) {
    return direct.trim();
  }

  const email = process.env.OPERATOR_EMAIL;
  const password = process.env.OPERATOR_PASSWORD;
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  if (email && password && supabaseUrl && supabaseAnonKey) {
    const client = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.session?.access_token) {
      throw new Error(`Operator sign-in failed: ${error?.message ?? 'no session'}`);
    }
    return data.session.access_token;
  }

  throw new Error(
    'Missing operator token. Set PHONE_OPERATOR_TOKEN (or OPERATOR_EMAIL + OPERATOR_PASSWORD) in environment.',
  );
}

async function apiJson<T>(url: string, token: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { title: text };
  }
  return { status: res.status, data: parsed as T };
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function printFailureAndExit(data: unknown): never {
  console.error(JSON.stringify(data, null, 2));
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd) {
    console.error(
      'Usage: npm run phone -- <customers | set-up | report | remove | chatter-on | chatter-off> ...',
    );
    process.exit(2);
  }

  const baseUrl = getBaseUrl();
  const token = await resolveOperatorToken();

  if (cmd === 'customers') {
    const res = await apiJson<{ accounts?: Array<{ customer_guid: string; connected_at: string; phone_guid: string | null }> }>(
      `${baseUrl}/tools/phone/accounts`,
      token,
    );
    if (res.status !== 200) printFailureAndExit(res.data);
    for (const acct of res.data.accounts ?? []) {
      console.log(acct.customer_guid);
    }
    return;
  }

  if (cmd === 'set-up') {
    const customerGuid = getFlag(args, '--customer');
    const businessPath = getFlag(args, '--business');
    const templatePath = getFlag(args, '--template');
    const idempotencyKey = getFlag(args, '--key') || uuidv7();

    if (!customerGuid || !businessPath || !templatePath) {
      console.error(
        'Usage: npm run phone -- set-up --customer <guid> --business <file> --template <file> [--key <key>]',
      );
      process.exit(2);
    }

    const business = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), businessPath), 'utf8'));
    const template = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), templatePath), 'utf8'));

    const startRes = await apiJson<{ phone_guid?: string; status?: string }>(
      `${baseUrl}/tools/phone/phones`,
      token,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({
          customer_guid: customerGuid,
          business,
          template,
        }),
      },
    );

    if (startRes.status !== 202 && startRes.status !== 200) {
      printFailureAndExit(startRes.data);
    }

    let current = startRes.data;
    const phoneGuid = current.phone_guid;
    if (!phoneGuid) {
      printFailureAndExit(current);
    }

    const deadline = Date.now() + 90_000;
    while (current.status === 'making' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      const poll = await apiJson<{ phone_guid?: string; status?: string }>(
        `${baseUrl}/tools/phone/phones/${encodeURIComponent(phoneGuid)}`,
        token,
      );
      if (poll.status !== 200) {
        printFailureAndExit(poll.data);
      }
      current = poll.data;
    }

    console.log(JSON.stringify({ idempotency_key: idempotencyKey, phone: current }, null, 2));
    if (current.status !== 'running') {
      process.exit(1);
    }
    return;
  }

  if (cmd === 'report') {
    const phoneGuid = args[1];
    if (!phoneGuid) {
      console.error('Usage: npm run phone -- report <phone>');
      process.exit(2);
    }
    const res = await apiJson(`${baseUrl}/tools/phone/phones/${encodeURIComponent(phoneGuid)}/report`, token);
    if (res.status !== 200) printFailureAndExit(res.data);
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'remove') {
    const phoneGuid = args[1];
    if (!phoneGuid) {
      console.error('Usage: npm run phone -- remove <phone>');
      process.exit(2);
    }
    const res = await apiJson<{ status?: string }>(
      `${baseUrl}/tools/phone/phones/${encodeURIComponent(phoneGuid)}/removal`,
      token,
      { method: 'POST' },
    );
    if (res.status !== 200) printFailureAndExit(res.data);
    console.log(JSON.stringify(res.data, null, 2));
    if (res.data.status !== 'removed') process.exit(1);
    return;
  }

  if (cmd === 'chatter-on') {
    const phoneGuid = args[1];
    if (!phoneGuid) {
      console.error('Usage: npm run phone -- chatter-on <phone>');
      process.exit(2);
    }
    const res = await apiJson<{ chatter?: string }>(
      `${baseUrl}/tools/phone/phones/${encodeURIComponent(phoneGuid)}/chatter`,
      token,
      { method: 'POST' },
    );
    if (res.status !== 200) printFailureAndExit(res.data);
    console.log(JSON.stringify(res.data, null, 2));
    if (res.data.chatter !== 'on') process.exit(1);
    return;
  }

  if (cmd === 'chatter-off') {
    const phoneGuid = args[1];
    if (!phoneGuid) {
      console.error('Usage: npm run phone -- chatter-off <phone>');
      process.exit(2);
    }
    const res = await apiJson<{ chatter?: string }>(
      `${baseUrl}/tools/phone/phones/${encodeURIComponent(phoneGuid)}/chatter/off`,
      token,
      { method: 'POST' },
    );
    if (res.status !== 200) printFailureAndExit(res.data);
    console.log(JSON.stringify(res.data, null, 2));
    if (res.data.chatter !== 'off') process.exit(1);
    return;
  }

  console.error(`Unknown phone command: ${cmd}`);
  process.exit(2);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
