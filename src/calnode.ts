// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

export interface CalnodeClient {
  ensureEvent(params: { slug: string; title: string; minutes: number }): Promise<void>;
  eventExists(slug: string): Promise<boolean>;
  deleteEvent(slug: string): Promise<void>;
}

export class HttpCalnodeClient implements CalnodeClient {
  constructor(
    private readonly calnodeUrl: string,
    private readonly calnodeApiKey: string,
    private readonly n8nCalendarWebhookUrl = '',
    private readonly n8nWebhookSecret = '',
  ) {}

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.calnodeApiKey ? { Authorization: `Bearer ${this.calnodeApiKey}` } : {}),
    };
  }

  async ensureEvent(params: { slug: string; title: string; minutes: number }): Promise<void> {
    if (this.n8nCalendarWebhookUrl) {
      const res = await fetch(this.n8nCalendarWebhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.n8nWebhookSecret ? { 'X-Webhook-Secret': this.n8nWebhookSecret } : {}),
        },
        body: JSON.stringify({
          action: 'ensure',
          slug: params.slug,
          name: params.title,
          duration_minutes: params.minutes,
          slot_interval_minutes: params.minutes,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`n8n/Calnode make-event failed (${res.status}): ${text || 'request failed'}`);
      }
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (data.ok === false) {
        throw new Error(data.error || 'n8n/Calnode failed to create event.');
      }
      return;
    }

    const res = await fetch(`${this.calnodeUrl}/v1/event-types`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        slug: params.slug,
        name: params.title,
        duration_minutes: params.minutes,
        slot_interval_minutes: params.minutes,
        is_active: true,
        is_public: true,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (res.ok) return;

    if (res.status === 409) {
      const exists = await this.eventExists(params.slug);
      if (exists) return;
      const reactivate = await fetch(`${this.calnodeUrl}/v1/event-types/${encodeURIComponent(params.slug)}`, {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify({
          name: params.title,
          duration_minutes: params.minutes,
          slot_interval_minutes: params.minutes,
          is_active: true,
          archived: false,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (reactivate.ok) return;
    }
    const text = await res.text().catch(() => '');
    throw new Error(`Calnode create event failed (${res.status}): ${text || 'unavailable'}`);
  }

  async eventExists(slug: string): Promise<boolean> {
    try {
      const res = await fetch(`${this.calnodeUrl}/v1/event-types/${encodeURIComponent(slug)}`, {
        method: 'GET',
        headers: this.headers(),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return false;
      const body = (await res.json().catch(() => ({}))) as { archived?: boolean; is_active?: boolean };
      return body.archived !== true && body.is_active !== false;
    } catch {
      return false;
    }
  }

  async deleteEvent(slug: string): Promise<void> {
    if (this.n8nCalendarWebhookUrl) {
      const res = await fetch(this.n8nCalendarWebhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.n8nWebhookSecret ? { 'X-Webhook-Secret': this.n8nWebhookSecret } : {}),
        },
        body: JSON.stringify({ action: 'delete', slug }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => '');
        throw new Error(`n8n/Calnode delete-event failed (${res.status}): ${text}`);
      }
      return;
    }

    const res = await fetch(`${this.calnodeUrl}/v1/event-types/${encodeURIComponent(slug)}`, {
      method: 'DELETE',
      headers: this.headers(),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 409) {
      // Calnode forbids deleting event types that have booking history — deactivate instead.
      const patch = await fetch(`${this.calnodeUrl}/v1/event-types/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify({ is_active: false, archived: true }),
        signal: AbortSignal.timeout(5000),
      });
      if (patch.ok || patch.status === 404) return;
      const fallback = await fetch(`${this.calnodeUrl}/v1/event-types/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify({ is_active: false }),
        signal: AbortSignal.timeout(5000),
      });
      if (fallback.ok || fallback.status === 404) return;
    }
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => '');
      throw new Error(`Calnode delete event failed (${res.status}): ${text}`);
    }
  }
}

export class MockCalnodeClient implements CalnodeClient {
  public down = false;
  public readonly events = new Map<string, { slug: string; title: string; minutes: number }>();

  async ensureEvent(params: { slug: string; title: string; minutes: number }): Promise<void> {
    if (this.down) {
      throw new Error('Calnode is unreachable (simulated outage).');
    }
    this.events.set(params.slug, params);
  }

  async eventExists(slug: string): Promise<boolean> {
    if (this.down) return false;
    return this.events.has(slug);
  }

  async deleteEvent(slug: string): Promise<void> {
    if (this.down) {
      throw new Error('Calnode is unreachable (simulated outage).');
    }
    this.events.delete(slug);
  }
}
