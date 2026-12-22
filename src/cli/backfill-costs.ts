// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import 'dotenv/config';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { PostgresStore } from '../db.js';
import { ClickHouseEventSink } from '../events.js';
import { HttpGatewayClient } from '../gateway-client.js';
import { CommunicationAssistantService } from '../service.js';
import { HttpTelnyxClient } from '../telnyx.js';

async function main() {
  const config = loadConfig();
  if (!config.supabaseDbUrl) {
    console.error('Missing SUPABASE_DB_URL in environment.');
    process.exit(1);
  }

  const pool = new pg.Pool({
    connectionString: config.supabaseDbUrl,
    ssl: { rejectUnauthorized: false },
  });

  const { rows } = await pool.query<{ owner_guid: string }>(
    `SELECT DISTINCT owner_guid FROM calls WHERE cost_usd = 0 AND duration_seconds > 0 AND ended_at IS NOT NULL`,
  );
  await pool.end();

  if (rows.length === 0) {
    console.log('No zero-cost completed calls found.');
    return;
  }

  const store = new PostgresStore(config.supabaseDbUrl);
  const gateway = new HttpGatewayClient(config.gatewayBaseUrl);
  const telnyx = new HttpTelnyxClient();
  const events = new ClickHouseEventSink(
    config.clickhouseUrl,
    config.clickhouseDatabase,
    config.clickhouseUser,
    config.clickhousePassword,
  );
  const service = new CommunicationAssistantService(config, store, gateway, telnyx, events);

  let totalUpdated = 0;
  for (const row of rows) {
    const count = await service.backfillZeroCostsForOwner(row.owner_guid);
    console.log(`Owner ${row.owner_guid}: updated ${count} call(s)`);
    totalUpdated += count;
  }
  console.log(`Done. Total calls updated: ${totalUpdated}`);
  process.exit(0);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
