// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type ChatModelAdapter,
} from '@assistant-ui/react';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Info,
  KeyRound,
  LogOut,
  MessageSquare,
  Phone,
  PhoneIncoming,
  PhoneOutgoing,
  Plus,
  Power,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface Receptionist {
  instance_guid: string;
  template_guid: string;
  name: string;
  telnyx_assistant_id: string;
  status: string;
  active: boolean;
}

interface ChangeItem {
  change_guid: string;
  instance_guid: string;
  field: string;
  greeting: string | null;
  knowledge?: Array<{ title: string; text: string }> | null;
  reason?: string | null;
  status: string;
}

interface OutboundItem {
  request_guid: string;
  instance_guid: string;
  test_caller_id: string;
  reason: string;
  status: string;
  call_guid: string | null;
}

interface CallItem {
  call_guid: string;
  instance_guid: string;
  started_at: string;
  duration_seconds: number;
  direction: string;
  outcome: string;
  cost_usd: number;
}

interface TestCallerItem {
  test_caller_id: string;
  label: string;
  phone_number: string;
}

interface MeInfo {
  user_guid: string;
  email: string | null;
  is_operator: boolean;
}

interface AccountRecordItem {
  customer_guid: string;
  connected: boolean;
  connected_at: string;
  people: string[];
  test_callers: number;
}

interface AccountClientSummary {
  customer_guid: string;
  connected: boolean;
  key_held: boolean;
  connected_at: string | null;
  people: string[];
  masked_people: Array<{ id: string; masked: string }>;
  test_callers_count: number;
  masked_test_callers: string[];
}

interface AccountSummaryItem {
  customer_guid: string;
  connected_at: string;
  phone_guid: string | null;
}

interface PhoneRecordItem {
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
}

interface WhatsAppCodeItem {
  code: string;
  received_at: string;
  expires_at: string;
}

interface PhoneReportStep {
  at: string | null;
  step: string;
  outcome: string;
}

interface PhoneReportItem {
  schema_version: string;
  phone_guid: string;
  customer_guid: string;
  name: string;
  status: string;
  time: string;
  template_guid?: string | null;
  receptionist_template_guid?: string | null;
  receptionist_guid?: string | null;
  instance_guid?: string | null;
  account: { key_held: boolean };
  number: { country: string; area_code: string | null; in_account: boolean; on_receptionist: boolean };
  assistant: { in_account: boolean; recording_off: boolean };
  calendar: { provider: string; event: string; exists: boolean };
  chatter: { status: 'off' | 'on'; whatsapp_connected: boolean; messages_reach_service: boolean; switched_at: string | null };
  steps?: PhoneReportStep[];
  failure: { step: string; reason: string } | null;
}

const SESSION_IDLE_TIMEOUT_MS = 8 * 60 * 60 * 1000;
const ACTIVITY_STORAGE_KEY = 'sow4_last_activity_at';

const SETUP_STEP_LABELS: Record<string, string> = {
  check: 'Checking Telnyx account & template',
  'store-business': 'Saving business knowledge',
  'register-template': 'Registering receptionist template',
  'order-number': 'Ordering your phone number',
  'create-receptionist': 'Creating AI receptionist',
  'assign-number': 'Connecting number to AI receptionist',
  'make-event': 'Creating calendar booking event',
  'register-phone': 'Registering phone line',
  finish: 'Finalizing activation',
};

const QUICK_PROMPTS = [
  'List my recent calls',
  'Check receptionist (paste Instance ID)',
  'Propose a greeting update (paste Instance ID)',
];

class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly errorType?: string,
  ) {
    super(message);
  }
}

async function apiJson<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { title?: string; type?: string };
  if (!res.ok) {
    throw new ApiHttpError(
      res.status,
      data?.title ? `${data.type}: ${data.title}` : `HTTP ${res.status}`,
      data?.type,
    );
  }
  return data;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `k-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function formatPhoneDisplay(raw: string | null | undefined): string {
  if (!raw) return 'Pending assignment';
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+1') && digits.length === 11) {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  return raw;
}

function formatOtpDisplay(code: string): string {
  const clean = code.replace(/\s+/g, '');
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  return clean;
}

function formatDurationHuman(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs}s`;
}

function formatDateTimeHuman(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function shortId(id: string | null | undefined): string {
  if (!id) return '—';
  if (id.length <= 14) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function parseCallersText(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatRemainingCountdown(expiresAt: string, nowMs: number): string {
  const diffSec = Math.floor((new Date(expiresAt).getTime() - nowMs) / 1000);
  if (Number.isNaN(diffSec)) return '';
  if (diffSec <= 0) return 'Expired';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')} remaining`;
}

function friendlyErrorText(err: unknown, fallback: string): string {
  if (err instanceof ApiHttpError) {
    switch (err.errorType) {
      case 'no-code':
        return 'No verification code has arrived yet. Make sure you entered your phone number in Meta and selected SMS verification, then click Check Again.';
      case 'code-expired':
        return 'Your verification code expired. Request a new SMS code in Meta, then click Get Verification Code again.';
      case 'whatsapp-not-connected':
        return 'WhatsApp is not linked to this phone number yet. Ask the customer to complete Meta Embedded Signup first.';
      case 'account-not-connected':
        return 'No connected Telnyx account found. Save your Telnyx API key and consent first.';
      case 'customer-has-phone':
        return 'This customer already has an active phone line.';
      default:
        return err.message || fallback;
    }
  }
  return (err as Error)?.message || fallback;
}

function CopyButton({
  text,
  label = 'Copy',
  copiedLabel = 'Copied',
  className = '',
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in insecure contexts; silently ignore.
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className={`copy-chip ${copied ? 'copied' : ''} ${className}`}
      title={`Copy ${text}`}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

function extractBubbleText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  if (el.tagName === 'BR') return '\n';
  const inner = Array.from(el.childNodes).map(extractBubbleText).join('');
  const isBlock = el.tagName === 'P' || el.tagName === 'DIV' || el.tagName === 'LI';
  return isBlock ? `${inner}\n` : inner;
}

function renderInlineChat(text: string): ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      return (
        <code key={i} className="chat-code">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    return tok;
  });
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim();
  return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
}

function splitTableRow(line: string): string[] {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return t.split('|').map((c) => c.trim());
}

function renderFormattedChatText(raw: string): ReactNode {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Markdown pipe table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !isTableSeparatorLine(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={`tbl-${i}`} className="chat-table-wrap">
          <table className="chat-table">
            <thead>
              <tr>
                {headers.map((h, idx) => (
                  <th key={idx}>{renderInlineChat(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx}>{renderInlineChat(r[cIdx] ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Bullet list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="chat-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineChat(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Paragraph (collapse consecutive non-table/non-bullet text lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !(lines[i].trim().includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) &&
      !/^[-*]\s+/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`p-${i}`} className="chat-para">
        {renderInlineChat(paraLines.join('\n'))}
      </p>,
    );
  }

  return <div className="chat-formatted">{blocks}</div>;
}

function UserBubble() {
  return (
    <div className="aui-msg-user">
      <MessagePrimitive.Content />
    </div>
  );
}

function AssistantBubble() {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [rawText, setRawText] = useState<string>('');
  const [isDotOnly, setIsDotOnly] = useState<boolean>(true);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const sync = () => {
      const extracted = extractBubbleText(el).trim();
      const dotOnly = extracted === '' || extracted === '•' || extracted === '●';
      setIsDotOnly(dotOnly);
      if (!dotOnly) {
        setRawText(extracted);
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, []);

  return (
    <div className="aui-msg-assistant">
      {isDotOnly ? (
        <div className="aui-thinking-inline" aria-live="polite">
          <span className="typing-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span>Workshop AI is thinking...</span>
        </div>
      ) : (
        renderFormattedChatText(rawText)
      )}
      <div ref={contentRef} className="aui-hidden-dot">
        <MessagePrimitive.Content />
      </div>
    </div>
  );
}

const CHAT_MESSAGE_COMPONENTS = {
  UserMessage: UserBubble,
  AssistantMessage: AssistantBubble,
};

function WorkshopChat(props: {
  token: string;
  onAfterTurn: () => void;
  onError: (msg: string) => void;
  onUnauthorized: () => void;
  onCopyPromptNotice: (msg: string) => void;
}) {
  const [chatPending, setChatPending] = useState<boolean>(false);

  const adapter: ChatModelAdapter = useMemo(
    () => ({
      async run({ messages }) {
        const mapped = messages.map((m) => ({
          role: m.role,
          content: m.content
            .filter((part) => part.type === 'text')
            .map((part) => ('text' in part ? part.text : ''))
            .join('\n'),
        }));

        setChatPending(true);
        try {
          const data = await apiJson<{ reply: string }>('/api/chat', props.token, {
            method: 'POST',
            body: JSON.stringify({ messages: mapped }),
          });

          props.onAfterTurn();
          return {
            content: [{ type: 'text', text: data.reply || '(empty response)' }],
          };
        } catch (err) {
          if (err instanceof ApiHttpError && err.status === 401) {
            props.onUnauthorized();
          }
          const message = (err as Error).message || 'Chat request failed.';
          props.onError(message);
          return {
            content: [{ type: 'text', text: `Error: ${message}` }],
          };
        } finally {
          setChatPending(false);
        }
      },
    }),
    [props.token, props.onAfterTurn, props.onError, props.onUnauthorized],
  );

  const runtime = useLocalRuntime(adapter);

  const handleCopyPrompt = async (prompt: string) => {
    try {
      await navigator.clipboard.writeText(prompt);
      props.onCopyPromptNotice(`Copied prompt: "${prompt}" — paste below and press Send.`);
    } catch {
      props.onCopyPromptNotice(`Try typing: "${prompt}"`);
    }
  };

  return (
    <div className="chat-card">
      <div className="chat-header">
        <div className="card-title-row">
          <div className="card-icon">
            <Bot size={18} />
          </div>
          <div>
            <h2 className="card-title" style={{ fontSize: 15 }}>
              Workshop AI Assistant
            </h2>
            <p className="card-desc" style={{ fontSize: 12 }}>
              Propose greeting or knowledge edits, check calls, or create receptionists — changes wait for your approval.
            </p>
          </div>
        </div>
        <span className="badge badge-slate">Human Approval Required</span>
      </div>

      <div className="prompt-chips">
        <span style={{ fontSize: 11.5, color: 'var(--text-muted)', fontWeight: 600, flexShrink: 0 }}>
          Quick Ideas:
        </span>
        {QUICK_PROMPTS.map((q) => (
          <button key={q} type="button" className="prompt-chip" onClick={() => void handleCopyPrompt(q)}>
            {q}
          </button>
        ))}
      </div>

      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root className="aui-thread">
          <ThreadPrimitive.Viewport className="aui-viewport">
            <ThreadPrimitive.Empty>
              <div className="aui-msg-assistant">
                Hi! I&apos;m your Communication Assistant Workshop AI. Ask me to view your active receptionists, propose a greeting or business-knowledge update, request a test outbound call, or review recent calls. Any change I propose stays in Pending Approvals until you click Approve.
              </div>
            </ThreadPrimitive.Empty>
            <ThreadPrimitive.Messages components={CHAT_MESSAGE_COMPONENTS} />
          </ThreadPrimitive.Viewport>
          <ComposerPrimitive.Root className="aui-composer">
            <ComposerPrimitive.Input
              placeholder="Ask the Workshop AI (never enter API keys here)..."
              className="aui-input"
            />
            <ComposerPrimitive.Send className="aui-send" disabled={chatPending}>
              {chatPending ? 'Thinking...' : 'Send'}
            </ComposerPrimitive.Send>
          </ComposerPrimitive.Root>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </div>
  );
}

export default function App() {
  const [supabase, setSupabase] = useState<SupabaseClient | null>(null);
  const [token, setToken] = useState<string>('');
  const [ownerEmail, setOwnerEmail] = useState<string>('');
  const [emailInput, setEmailInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [authLoading, setAuthLoading] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>('');

  // Legacy SOW 4 setup controls (kept in collapsible Advanced drawer)
  const [telnyxKey, setTelnyxKey] = useState<string>('');
  const [telnyxPubKey, setTelnyxPubKey] = useState<string>('');
  const [telnyxNumber, setTelnyxNumber] = useState<string>('');
  const [telnyxMsg, setTelnyxMsg] = useState<string>('');

  const [callerLabel, setCallerLabel] = useState<string>('');
  const [callerPhone, setCallerPhone] = useState<string>('');
  const [testCallers, setTestCallers] = useState<TestCallerItem[]>([]);

  const [templateJsonText, setTemplateJsonText] = useState<string>('');
  const [registeredTemplateGuid, setRegisteredTemplateGuid] = useState<string>('');

  // Workshop / Receptionists / Approvals / Calls
  const [receptionists, setReceptionists] = useState<Receptionist[]>([]);
  const [changes, setChanges] = useState<ChangeItem[]>([]);
  const [outboundRequests, setOutboundRequests] = useState<OutboundItem[]>([]);
  const [calls, setCalls] = useState<CallItem[]>([]);

  // Global notifications & busy states
  const [actionMsg, setActionMsg] = useState<string>('');
  const [actionIsError, setActionIsError] = useState<boolean>(false);
  const [busyGuid, setBusyGuid] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [lastUpdatedLabel, setLastUpdatedLabel] = useState<string>('');

  // Main navigation & role
  const [activeTab, setActiveTab] = useState<'phone' | 'workshop' | 'calls'>('phone');
  const [meInfo, setMeInfo] = useState<MeInfo | null>(null);

  // SOW 5 Customer Account state
  const [accountApiKey, setAccountApiKey] = useState<string>('');
  const [showAccountApiKey, setShowAccountApiKey] = useState<boolean>(false);
  const [showKeyEditor, setShowKeyEditor] = useState<boolean>(false);
  const [showTransferEditor, setShowTransferEditor] = useState<boolean>(false);
  const [replaceApiKeyInput, setReplaceApiKeyInput] = useState<string>('');
  const [showReplaceApiKey, setShowReplaceApiKey] = useState<boolean>(false);
  const [replaceKeyMsg, setReplaceKeyMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [transferSaveMsg, setTransferSaveMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [agreesToCharges, setAgreesToCharges] = useState<boolean>(false);
  const [accountPeopleRows, setAccountPeopleRows] = useState<Array<{ id: string; telephone: string }>>([]);
  const [accountTestCallersList, setAccountTestCallersList] = useState<string[]>([]);
  const [quickCallerInput, setQuickCallerInput] = useState<string>('');
  const [accountRecord, setAccountRecord] = useState<AccountRecordItem | null>(null);
  const [accountSummary, setAccountSummary] = useState<AccountClientSummary | null>(null);
  const [independentCallerInput, setIndependentCallerInput] = useState<string>('');
  const [independentCallerMsg, setIndependentCallerMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [accountSaveMsg, setAccountSaveMsg] = useState<string>('');
  const [accountSaveIsError, setAccountSaveIsError] = useState<boolean>(false);

  // SOW 5 Operator & Phone state
  const [operatorAccounts, setOperatorAccounts] = useState<AccountSummaryItem[]>([]);
  const [operatorSearch, setOperatorSearch] = useState<string>('');
  const [receptionistSearch, setReceptionistSearch] = useState<string>('');
  const [operatorFilter, setOperatorFilter] = useState<'active' | 'ready' | 'whatsapp' | 'live' | 'removed'>('active');
  const [phones, setPhones] = useState<PhoneRecordItem[]>([]);
  const [phoneReports, setPhoneReports] = useState<Record<string, PhoneReportItem>>({});
  const [whatsappCodes, setWhatsappCodes] = useState<Record<string, WhatsAppCodeItem | null>>({});
  const [whatsappCodeStatus, setWhatsappCodeStatus] = useState<Record<string, { text: string; isError: boolean }>>({});
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  // Custom modal for phone removal
  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState<PhoneRecordItem | null>(null);

  const expireSession = useCallback(
    async (reason = 'Session expired. Please sign in again.') => {
      sessionStorage.removeItem(ACTIVITY_STORAGE_KEY);
      if (supabase) {
        await supabase.auth.signOut().catch(() => {});
      }
      setToken('');
      setOwnerEmail('');
      setInitialLoading(true);
      setAuthError(reason);
    },
    [supabase],
  );

  useEffect(() => {
    let active = true;
    let subscription: { unsubscribe: () => void } | null = null;

    void fetch('/v1/config/public')
      .then((r) => r.json())
      .then((cfg: { supabase_url?: string; supabase_anon_key?: string }) => {
        if (!active || !cfg.supabase_url || !cfg.supabase_anon_key) return;
        const client = createClient(cfg.supabase_url, cfg.supabase_anon_key, {
          auth: {
            storage: window.sessionStorage,
            persistSession: true,
            autoRefreshToken: true,
          },
        });
        setSupabase(client);

        const lastActivity = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
        const isTimedOut = lastActivity > 0 && Date.now() - lastActivity > SESSION_IDLE_TIMEOUT_MS;

        void client.auth.getSession().then(async ({ data }) => {
          if (!active) return;
          if (data.session && !isTimedOut) {
            sessionStorage.setItem(ACTIVITY_STORAGE_KEY, String(Date.now()));
            setToken(data.session.access_token);
            setOwnerEmail(data.session.user.email ?? '');
          } else if (data.session && isTimedOut) {
            await client.auth.signOut().catch(() => {});
            sessionStorage.removeItem(ACTIVITY_STORAGE_KEY);
            setAuthError('Session timed out after inactivity. Please sign in again.');
          }
        });

        const { data: listener } = client.auth.onAuthStateChange((_event, session) => {
          if (!active) return;
          if (session) {
            setToken(session.access_token);
            setOwnerEmail(session.user.email ?? '');
          } else {
            setToken('');
            setOwnerEmail('');
          }
        });
        subscription = listener.subscription;
      })
      .catch(() => {});

    return () => {
      active = false;
      subscription?.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!token) return;
    const touchActivity = () => {
      const last = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
      if (last > 0 && Date.now() - last > SESSION_IDLE_TIMEOUT_MS) {
        void expireSession('Session timed out after 8 hours of inactivity. Please sign in again.');
        return;
      }
      sessionStorage.setItem(ACTIVITY_STORAGE_KEY, String(Date.now()));
    };

    touchActivity();
    const interval = window.setInterval(() => {
      const last = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
      if (last > 0 && Date.now() - last > SESSION_IDLE_TIMEOUT_MS) {
        void expireSession('Session timed out after 8 hours of inactivity. Please sign in again.');
      }
    }, 30_000);

    window.addEventListener('click', touchActivity);
    window.addEventListener('keydown', touchActivity);
    window.addEventListener('focus', touchActivity);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('click', touchActivity);
      window.removeEventListener('keydown', touchActivity);
      window.removeEventListener('focus', touchActivity);
    };
  }, [token, expireSession]);

  // 1-second ticker when any WhatsApp OTP code is displayed
  useEffect(() => {
    const hasCode = Object.values(whatsappCodes).some(Boolean);
    if (!hasCode) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [whatsappCodes]);

  const refreshAll = useCallback(
    async (manual = false) => {
      if (!token) return;
      const last = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
      if (last > 0 && Date.now() - last > SESSION_IDLE_TIMEOUT_MS) {
        await expireSession('Session timed out after 8 hours of inactivity. Please sign in again.');
        return;
      }
      if (manual) setIsRefreshing(true);
      try {
        const [meRes, phonesRes, recRes, chgRes, outRes, callRes, tcRes] = await Promise.all([
          apiJson<MeInfo>('/v1/me', token),
          apiJson<{ phones: PhoneRecordItem[] }>('/tools/phone/phones', token).catch(() => ({
            phones: [] as PhoneRecordItem[],
          })),
          apiJson<{ receptionists: Receptionist[] }>('/v1/receptionists', token),
          apiJson<{ changes: ChangeItem[] }>('/v1/changes', token),
          apiJson<{ requests: OutboundItem[] }>('/v1/outbound-calls', token),
          apiJson<{ calls: CallItem[] }>('/v1/calls', token),
          apiJson<{ test_callers: TestCallerItem[] }>('/v1/test-callers', token),
        ]);
        setMeInfo(meRes);
        const loadedPhones = phonesRes.phones ?? [];
        setPhones(loadedPhones);
        setReceptionists(recRes.receptionists ?? []);
        setChanges(chgRes.changes ?? []);
        setOutboundRequests(outRes.requests ?? []);
        setCalls(callRes.calls ?? []);
        setTestCallers(tcRes.test_callers ?? []);
        if (meRes.is_operator) {
          setAccountSummary(null);
          const acctsRes = await apiJson<{ accounts: AccountSummaryItem[] }>('/tools/phone/accounts', token).catch(
            () => ({ accounts: [] as AccountSummaryItem[] }),
          );
          setOperatorAccounts(acctsRes.accounts ?? []);
        } else {
          setOperatorAccounts([]);
          const [acctSummaryRes, ...reportEntries] = await Promise.all([
            apiJson<AccountClientSummary>('/tools/phone/account', token).catch(() => null),
            ...loadedPhones
              .filter((p) => p.status === 'running' || p.status === 'making')
              .map(async (p) => {
                const rep = await apiJson<PhoneReportItem>(
                  `/tools/phone/phones/${p.phone_guid}/report`,
                  token,
                ).catch(() => null);
                return rep ? ([p.phone_guid, rep] as const) : null;
              }),
          ]);
          setAccountSummary(acctSummaryRes);
          if (reportEntries.length > 0) {
            setPhoneReports((prev) => {
              const next = { ...prev };
              for (const entry of reportEntries) {
                if (entry) next[entry[0]] = entry[1];
              }
              return next;
            });
          }
        }
        setLastUpdatedLabel(new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 401) {
          await expireSession('Session expired. Please sign in again.');
          return;
        }
        if (manual) {
          setActionIsError(true);
          setActionMsg((err as Error).message);
        }
      } finally {
        setInitialLoading(false);
        if (manual) setIsRefreshing(false);
      }
    },
    [token, expireSession],
  );

  useEffect(() => {
    void refreshAll(false);
  }, [refreshAll]);

  // Auto-poll while any phone is in the middle of setup ('making')
  const hasMakingPhone = useMemo(() => phones.some((p) => p.status === 'making'), [phones]);
  useEffect(() => {
    if (!token || !hasMakingPhone) return;
    const id = window.setInterval(() => {
      void refreshAll(false);
    }, 2500);
    return () => window.clearInterval(id);
  }, [token, hasMakingPhone, refreshAll]);

  const signIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setAuthError('');
    setAuthLoading(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: emailInput.trim(),
        password: passwordInput,
      });
      if (error || !data.session) {
        setAuthError(error?.message || 'Sign-in failed. Please check your email and password.');
        return;
      }
      sessionStorage.setItem(ACTIVITY_STORAGE_KEY, String(Date.now()));
      setToken(data.session.access_token);
      setOwnerEmail(data.session.user.email ?? emailInput.trim());
      setPasswordInput('');
    } finally {
      setAuthLoading(false);
    }
  };

  const signOut = async () => {
    if (supabase) {
      await supabase.auth.signOut();
    }
    sessionStorage.removeItem(ACTIVITY_STORAGE_KEY);
    setToken('');
    setOwnerEmail('');
    setInitialLoading(true);
    setMeInfo(null);
    setPhones([]);
    setPhoneReports({});
    setWhatsappCodes({});
    setWhatsappCodeStatus({});
    setOperatorAccounts([]);
    setAccountRecord(null);
    setAccountSummary(null);
    setIndependentCallerInput('');
    setIndependentCallerMsg(null);
    setAccountApiKey('');
    setShowKeyEditor(false);
    setShowTransferEditor(false);
    setReplaceApiKeyInput('');
    setReplaceKeyMsg(null);
    setTransferSaveMsg(null);
    setAccountTestCallersList([]);
    setQuickCallerInput('');
    setAccountPeopleRows([]);
    setAccountSaveMsg('');
    setTelnyxKey('');
    setTelnyxPubKey('');
  };

  const addQuickCaller = () => {
    const raw = quickCallerInput.trim();
    if (!raw) return;
    const additions = parseCallersText(raw);
    setAccountTestCallersList((prev) => Array.from(new Set([...prev, ...additions])));
    setQuickCallerInput('');
  };

  const removeQuickCaller = (num: string) => {
    setAccountTestCallersList((prev) => prev.filter((c) => c !== num));
  };

  const appendAccountTestCallers = async (e: React.FormEvent) => {
    e.preventDefault();
    setIndependentCallerMsg(null);
    const additions = parseCallersText(independentCallerInput);
    if (additions.length === 0) {
      setIndependentCallerMsg({
        text: 'Enter at least 1 phone number in +E.164 format (for example +919876543210).',
        isError: true,
      });
      return;
    }
    setBusyGuid('append-test-callers');
    try {
      const updated = await apiJson<AccountClientSummary>('/tools/phone/account/test-callers', token, {
        method: 'POST',
        body: JSON.stringify({ test_callers: additions }),
      });
      setAccountSummary(updated);
      setIndependentCallerInput('');
      setIndependentCallerMsg({
        text: `Saved! You now have ${updated.test_callers_count} approved test caller(s) for Voice & WhatsApp.`,
        isError: false,
      });
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setIndependentCallerMsg({
        text: friendlyErrorText(err, 'Could not add test caller.'),
        isError: true,
      });
    } finally {
      setBusyGuid(null);
    }
  };

  const replaceAccountApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setReplaceKeyMsg(null);
    if (!replaceApiKeyInput.trim()) {
      setReplaceKeyMsg({ text: 'Paste your new Telnyx API v2 key.', isError: true });
      return;
    }
    setBusyGuid('replace-api-key');
    try {
      const updated = await apiJson<AccountClientSummary>('/tools/phone/account', token, {
        method: 'PATCH',
        body: JSON.stringify({ api_key: replaceApiKeyInput.trim() }),
      });
      setReplaceApiKeyInput('');
      setAccountSummary(updated);
      setShowKeyEditor(false);
      setReplaceKeyMsg({ text: 'Telnyx API key updated securely.', isError: false });
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setReplaceKeyMsg({ text: friendlyErrorText(err, 'Could not replace Telnyx API key.'), isError: true });
    } finally {
      setBusyGuid(null);
    }
  };

  const saveTransferPeopleOnly = async (e: React.FormEvent) => {
    e.preventDefault();
    setTransferSaveMsg(null);
    const peoplePayload = accountPeopleRows
      .map((r) => ({ id: r.id.trim(), telephone: r.telephone.trim() }))
      .filter((r) => r.id.length > 0 || r.telephone.length > 0);
    if (peoplePayload.some((p) => !p.id || !p.telephone)) {
      setTransferSaveMsg({
        text: 'Each transfer person needs both a short ID (like owner) and a +E.164 phone number.',
        isError: true,
      });
      return;
    }
    setBusyGuid('save-transfers');
    try {
      const updated = await apiJson<AccountClientSummary>('/tools/phone/account', token, {
        method: 'PATCH',
        body: JSON.stringify({ people: peoplePayload }),
      });
      setAccountSummary(updated);
      setShowTransferEditor(false);
      setTransferSaveMsg({
        text: `Saved ${updated.people.length} transfer person(s). Existing test callers & API key were kept.`,
        isError: false,
      });
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setTransferSaveMsg({ text: friendlyErrorText(err, 'Could not update transfer people.'), isError: true });
    } finally {
      setBusyGuid(null);
    }
  };

  const saveConnectedAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccountSaveMsg('');
    setAccountSaveIsError(false);

    if (!accountApiKey.trim()) {
      setAccountSaveIsError(true);
      setAccountSaveMsg('Please paste your Telnyx API v2 key.');
      return;
    }
    if (!agreesToCharges) {
      setAccountSaveIsError(true);
      setAccountSaveMsg('Please tick the billing agreement checkbox before saving.');
      return;
    }
    const pendingInput = parseCallersText(quickCallerInput);
    const testCallerList = Array.from(new Set([...accountTestCallersList, ...pendingInput]));
    if (testCallerList.length < 1 || testCallerList.length > 20) {
      setAccountSaveIsError(true);
      setAccountSaveMsg('Please add between 1 and 20 Agreed Test Callers in +E.164 format (for example +14155550100).');
      return;
    }
    if (pendingInput.length > 0) {
      setAccountTestCallersList(testCallerList);
      setQuickCallerInput('');
    }
    const peoplePayload = accountPeopleRows
      .map((r) => ({ id: r.id.trim(), telephone: r.telephone.trim() }))
      .filter((r) => r.id.length > 0 || r.telephone.length > 0);
    if (peoplePayload.some((p) => !p.id || !p.telephone)) {
      setAccountSaveIsError(true);
      setAccountSaveMsg('Each transfer person needs both a short ID (like owner) and a +E.164 phone number.');
      return;
    }
    setBusyGuid('save-account');
    try {
      const saved = await apiJson<AccountRecordItem>('/tools/phone/account', token, {
        method: 'PUT',
        body: JSON.stringify({
          api_key: accountApiKey.trim(),
          agrees_to_charges: true,
          people: peoplePayload,
          test_callers: testCallerList,
        }),
      });
      setAccountApiKey('');
      setShowKeyEditor(false);
      setAccountRecord(saved);
      setAccountSaveIsError(false);
      setAccountSaveMsg(
        `Connected securely! Saved ${saved.test_callers} test caller(s) and ${saved.people.length} transfer person(s).`,
      );
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setAccountSaveIsError(true);
      setAccountSaveMsg(friendlyErrorText(err, 'Could not save account details.'));
    } finally {
      setBusyGuid(null);
    }
  };

  const loadPhoneReport = useCallback(
    async (phoneGuid: string, showToast = false) => {
      setBusyGuid(`report-${phoneGuid}`);
      try {
        const rep = await apiJson<PhoneReportItem>(`/tools/phone/phones/${phoneGuid}/report`, token);
        setPhoneReports((prev) => ({ ...prev, [phoneGuid]: rep }));
        if (showToast) {
          setActionIsError(false);
          setActionMsg(`Health check refreshed for "${rep.name}".`);
        }
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 401) {
          await expireSession();
          return;
        }
        setActionIsError(true);
        setActionMsg(friendlyErrorText(err, 'Could not load phone health report.'));
      } finally {
        setBusyGuid(null);
      }
    },
    [token, expireSession],
  );

  const readWhatsAppCode = async (phoneGuid: string) => {
    setBusyGuid(`wa-code-${phoneGuid}`);
    setWhatsappCodeStatus((prev) => ({ ...prev, [phoneGuid]: { text: '', isError: false } }));
    try {
      const res = await apiJson<WhatsAppCodeItem>(`/tools/phone/phones/${phoneGuid}/whatsapp-code`, token);
      setWhatsappCodes((prev) => ({ ...prev, [phoneGuid]: res }));
      setWhatsappCodeStatus((prev) => ({
        ...prev,
        [phoneGuid]: { text: 'Verification code received! Enter this in Meta now.', isError: false },
      }));
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setWhatsappCodes((prev) => ({ ...prev, [phoneGuid]: null }));
      setWhatsappCodeStatus((prev) => ({
        ...prev,
        [phoneGuid]: { text: friendlyErrorText(err, 'Could not fetch WhatsApp code.'), isError: true },
      }));
    } finally {
      setBusyGuid(null);
    }
  };

  const switchChatterOn = async (phoneGuid: string) => {
    setBusyGuid(`chatter-on-${phoneGuid}`);
    setActionMsg('');
    try {
      const updated = await apiJson<PhoneRecordItem>(`/tools/phone/phones/${phoneGuid}/chatter`, token, {
        method: 'POST',
      });
      setPhones((prev) => prev.map((p) => (p.phone_guid === phoneGuid ? updated : p)));
      setActionIsError(false);
      setActionMsg(`WhatsApp replies are now ON for ${updated.name}.`);
      await Promise.all([refreshAll(false), loadPhoneReport(phoneGuid, false)]);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg(friendlyErrorText(err, 'Could not switch WhatsApp replies on.'));
    } finally {
      setBusyGuid(null);
    }
  };

  const switchChatterOff = async (phoneGuid: string) => {
    setBusyGuid(`chatter-off-${phoneGuid}`);
    setActionMsg('');
    try {
      const updated = await apiJson<PhoneRecordItem>(`/tools/phone/phones/${phoneGuid}/chatter/off`, token, {
        method: 'POST',
      });
      setPhones((prev) => prev.map((p) => (p.phone_guid === phoneGuid ? updated : p)));
      setActionIsError(false);
      setActionMsg(`WhatsApp replies paused for ${updated.name}.`);
      await Promise.all([refreshAll(false), loadPhoneReport(phoneGuid, false)]);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg(friendlyErrorText(err, 'Could not pause WhatsApp replies.'));
    } finally {
      setBusyGuid(null);
    }
  };

  const confirmAndRemovePhone = async () => {
    if (!confirmRemoveTarget) return;
    const target = confirmRemoveTarget;
    setConfirmRemoveTarget(null);
    setBusyGuid(`remove-${target.phone_guid}`);
    setActionMsg('');
    try {
      const updated = await apiJson<PhoneRecordItem>(`/tools/phone/phones/${target.phone_guid}/removal`, token, {
        method: 'POST',
      });
      setPhones((prev) => prev.map((p) => (p.phone_guid === target.phone_guid ? updated : p)));
      setActionIsError(false);
      setActionMsg(`${updated.name} has been removed and its number released.`);
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg(friendlyErrorText(err, 'Could not remove phone.'));
    } finally {
      setBusyGuid(null);
    }
  };

  const saveTelnyx = async (e: React.FormEvent) => {
    e.preventDefault();
    setTelnyxMsg('');
    if (!telnyxKey.trim()) {
      setTelnyxMsg('Enter your Telnyx API key.');
      return;
    }
    try {
      await apiJson('/v1/telnyx/connect', token, {
        method: 'POST',
        body: JSON.stringify({
          telnyx_api_key: telnyxKey.trim(),
          telnyx_public_key: telnyxPubKey.trim() || undefined,
          phone_number: telnyxNumber.trim() || undefined,
        }),
      });
      setTelnyxKey('');
      setTelnyxPubKey('');
      setTelnyxMsg('Telnyx credentials saved.');
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setTelnyxMsg((err as Error).message);
    }
  };

  const addTestCaller = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionMsg('');
    try {
      await apiJson('/v1/test-callers', token, {
        method: 'POST',
        body: JSON.stringify({
          label: callerLabel.trim(),
          phone_number: callerPhone.trim(),
          agreed_in_writing: true,
        }),
      });
      setCallerLabel('');
      setCallerPhone('');
      setActionIsError(false);
      setActionMsg('Test caller added.');
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg((err as Error).message);
    }
  };

  const onTemplateFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setTemplateJsonText(await file.text());
  };

  const registerTemplate = async () => {
    setActionMsg('');
    try {
      const parsed = JSON.parse(templateJsonText) as unknown;
      const res = await apiJson<{ guid: string }>('/v1/templates/register', token, {
        method: 'POST',
        body: JSON.stringify({ template: parsed }),
      });
      setRegisteredTemplateGuid(res.guid);
      setActionIsError(false);
      setActionMsg(`Template registered: ${res.guid}`);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg((err as Error).message);
    }
  };

  const approveChange = async (changeGuid: string) => {
    setBusyGuid(changeGuid);
    setActionMsg('');
    try {
      await apiJson(`/v1/changes/${changeGuid}/approve`, token, {
        method: 'POST',
        headers: { 'Idempotency-Key': makeIdempotencyKey() },
      });
      setActionIsError(false);
      setActionMsg('Update approved and published to your live AI receptionist.');
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg((err as Error).message);
    } finally {
      setBusyGuid(null);
    }
  };

  const rejectChange = async (changeGuid: string) => {
    setBusyGuid(changeGuid);
    setActionMsg('');
    try {
      await apiJson(`/v1/changes/${changeGuid}/reject`, token, { method: 'POST' });
      setActionIsError(false);
      setActionMsg('Proposed update discarded.');
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg((err as Error).message);
    } finally {
      setBusyGuid(null);
    }
  };

  const approveOutbound = async (requestGuid: string) => {
    setBusyGuid(requestGuid);
    setActionMsg('');
    try {
      const res = await apiJson<{ call_guid: string }>(`/v1/outbound-calls/${requestGuid}/approve`, token, {
        method: 'POST',
        headers: { 'Idempotency-Key': makeIdempotencyKey() },
      });
      setActionIsError(false);
      setActionMsg(`Outbound call started (Call ID: ${shortId(res.call_guid)}).`);
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession();
        return;
      }
      setActionIsError(true);
      setActionMsg((err as Error).message);
    } finally {
      setBusyGuid(null);
    }
  };

  // Derived data
  const pendingChanges = useMemo(() => changes.filter((c) => c.status === 'pending'), [changes]);
  const pendingOutbound = useMemo(() => outboundRequests.filter((o) => o.status === 'pending'), [outboundRequests]);
  const totalPendingApprovals = pendingChanges.length + pendingOutbound.length;

  const activeReceptionists = useMemo(() => receptionists.filter((r) => r.active), [receptionists]);
  const filteredActiveReceptionists = useMemo(() => {
    const q = receptionistSearch.trim().toLowerCase();
    if (!q) return activeReceptionists;
    return activeReceptionists.filter(
      (r) => r.name.toLowerCase().includes(q) || r.instance_guid.toLowerCase().includes(q),
    );
  }, [activeReceptionists, receptionistSearch]);
  const archivedReceptionists = useMemo(() => receptionists.filter((r) => !r.active), [receptionists]);

  const isOperator = Boolean(meInfo?.is_operator);
  const customerActivePhones = useMemo(() => phones.filter((p) => p.status !== 'removed'), [phones]);
  const customerRemovedPhones = useMemo(() => phones.filter((p) => p.status === 'removed'), [phones]);
  const myActivePhone = useMemo(
    () =>
      customerActivePhones.find((p) => p.status === 'running' || p.status === 'making') ??
      customerActivePhones[0] ??
      null,
    [customerActivePhones],
  );
  const myActiveReport = myActivePhone ? phoneReports[myActivePhone.phone_guid] : undefined;
  const activePhoneKeyHeld = useMemo(
    () => customerActivePhones.some((p) => phoneReports[p.phone_guid]?.account.key_held === true),
    [customerActivePhones, phoneReports],
  );
  const activePhoneKeyMissing = useMemo(
    () =>
      customerActivePhones.some(
        (p) => phoneReports[p.phone_guid] && phoneReports[p.phone_guid].account.key_held === false,
      ),
    [customerActivePhones, phoneReports],
  );

  const step1Done = Boolean(accountRecord?.connected || accountSummary?.key_held || activePhoneKeyHeld);
  const step2Done = Boolean(myActivePhone && myActivePhone.status === 'running');
  const step2Active = Boolean(myActivePhone && myActivePhone.status === 'making') || (step1Done && !myActivePhone);
  const step3Done = Boolean(myActivePhone && myActivePhone.chatter === 'on');
  const step3Active = step2Done && !step3Done;

  // Operator filtered data & stats
  const opStats = useMemo(() => {
    const readyForSetup = operatorAccounts.filter((a) => !a.phone_guid).length;
    const whatsappPending = phones.filter((p) => p.status === 'running' && p.chatter === 'off').length;
    const liveChatter = phones.filter((p) => p.status === 'running' && p.chatter === 'on').length;
    const removedCount = phones.filter((p) => p.status === 'removed').length;
    return {
      totalAccounts: operatorAccounts.length,
      readyForSetup,
      whatsappPending,
      liveChatter,
      removedCount,
    };
  }, [operatorAccounts, phones]);

  const filteredPhones = useMemo(() => {
    const q = operatorSearch.trim().toLowerCase();
    return phones.filter((p) => {
      if (operatorFilter === 'active' && p.status === 'removed') return false;
      if (operatorFilter === 'whatsapp' && !(p.status === 'running' && p.chatter === 'off')) return false;
      if (operatorFilter === 'live' && !(p.status === 'running' && p.chatter === 'on')) return false;
      if (operatorFilter === 'removed' && p.status !== 'removed') return false;
      if (operatorFilter === 'ready') return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.customer_guid.toLowerCase().includes(q) ||
        (p.number ?? '').toLowerCase().includes(q)
      );
    });
  }, [phones, operatorFilter, operatorSearch]);

  const filteredAccounts = useMemo(() => {
    const q = operatorSearch.trim().toLowerCase();
    return operatorAccounts.filter((a) => {
      if (operatorFilter === 'ready' && a.phone_guid) return false;
      if (operatorFilter === 'live' || operatorFilter === 'whatsapp' || operatorFilter === 'removed') return false;
      if (!q) return true;
      return a.customer_guid.toLowerCase().includes(q);
    });
  }, [operatorAccounts, operatorFilter, operatorSearch]);

  const receptionistNameByGuid = useMemo(() => {
    const map: Record<string, string> = {};
    for (const r of receptionists) {
      map[r.instance_guid] = r.name;
    }
    return map;
  }, [receptionists]);

  const testCallerById = useMemo(() => {
    const map: Record<string, TestCallerItem> = {};
    for (const t of testCallers) {
      map[t.test_caller_id] = t;
    }
    return map;
  }, [testCallers]);

  // ---------- Unauthenticated View ----------
  if (!token) {
    return (
      <div className="auth-shell">
        <div className="login-card">
          <div className="row-gap" style={{ marginBottom: 18 }}>
            <div className="brand-mark">
              <Sparkles size={21} />
            </div>
            <div>
              <h1 style={{ margin: 0, fontSize: 19, fontWeight: 800, letterSpacing: '-0.02em' }}>
                Lotus AI Works
              </h1>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Communication Assistant Workshop</div>
            </div>
          </div>

          <p style={{ margin: '0 0 18px', fontSize: 13.5, color: 'var(--text-secondary)' }}>
            Sign in with your account to set up your AI receptionist, connect WhatsApp, and approve updates.
          </p>

          <form onSubmit={(e) => void signIn(e)}>
            <div className="field">
              <label className="section-label" htmlFor="login-email">
                Email address
              </label>
              <input
                id="login-email"
                type="email"
                className="input"
                placeholder="you@yourbusiness.com"
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                required
                autoComplete="email"
              />
            </div>

            <div className="field">
              <label className="section-label" htmlFor="login-password">
                Password
              </label>
              <div className="input-wrap">
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  className="input"
                  placeholder="Enter your password"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  required
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className="input-eye-btn"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            {authError && (
              <div className="alert alert-error" style={{ marginBottom: 14 }}>
                <div className="alert-body">
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{authError}</span>
                </div>
              </div>
            )}

            <button type="submit" disabled={authLoading} className="btn btn-primary btn-lg" style={{ width: '100%' }}>
              {authLoading ? (
                <>
                  <RefreshCw size={16} className="spin" />
                  Signing in...
                </>
              ) : (
                'Sign In to Workshop'
              )}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // ---------- Render Phone Health Checklist ----------
  const renderHealthChecklist = (report: PhoneReportItem) => {
    const checks = [
      {
        ok: report.account.key_held,
        label: report.account.key_held ? 'Telnyx API key saved securely' : 'Telnyx API key missing / disconnected',
      },
      {
        ok: report.number.in_account,
        label: report.number.in_account ? 'Phone number active in Telnyx' : 'Phone number not in Telnyx account',
      },
      {
        ok: report.number.on_receptionist,
        label: report.number.on_receptionist
          ? 'Number linked to AI receptionist'
          : 'Number not linked to AI receptionist',
      },
      {
        ok: report.assistant.in_account && report.assistant.recording_off,
        label:
          report.assistant.in_account && report.assistant.recording_off
            ? 'AI ready (recording off)'
            : 'AI receptionist inactive or missing',
      },
      {
        ok: report.calendar.exists,
        label: report.calendar.exists
          ? `Calendar ready (${report.calendar.event} on ${report.calendar.provider})`
          : `Calendar event missing (${report.calendar.event})`,
      },
      {
        ok: report.chatter.whatsapp_connected,
        label: report.chatter.whatsapp_connected ? 'WhatsApp Business linked' : 'WhatsApp not linked yet',
      },
      {
        ok: report.chatter.status === 'on',
        label: report.chatter.status === 'on' ? 'WhatsApp replies ON' : 'WhatsApp replies OFF (paused)',
      },
      {
        ok: report.chatter.messages_reach_service,
        label: report.chatter.messages_reach_service
          ? 'Message webhook connected'
          : 'Message webhook not connected',
      },
    ];

    return (
      <div style={{ marginTop: 14 }}>
        <div className="row-between" style={{ marginBottom: 4 }}>
          <span className="section-label" style={{ margin: 0 }}>
            System Health Check
          </span>
          <span className="helper-text" style={{ margin: 0 }}>
            Checked {formatDateTimeHuman(report.time)}
          </span>
        </div>
        <div className="health-grid">
          {checks.map((c) => (
            <div key={c.label} className={`health-item ${c.ok ? 'ok' : 'warn'}`}>
              {c.ok ? (
                <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
              ) : (
                <AlertCircle size={15} style={{ flexShrink: 0 }} />
              )}
              <span>{c.label}</span>
            </div>
          ))}
        </div>

        <details className="disclosure">
          <summary>
            <span>Technical Details &amp; IDs</span>
            <ChevronDown size={14} />
          </summary>
          <div className="stack-sm" style={{ marginTop: 10, fontSize: 12, color: 'var(--text-secondary)' }}>
            <div className="row-between">
              <span>Phone GUID:</span>
              <span className="mono">{report.phone_guid}</span>
            </div>
            {report.instance_guid && (
              <div className="row-between">
                <span>Receptionist Instance:</span>
                <span className="mono">{report.instance_guid}</span>
              </div>
            )}
            {report.template_guid && (
              <div className="row-between">
                <span>Phone Template:</span>
                <span className="mono">{report.template_guid}</span>
              </div>
            )}
            {report.failure && (
              <div className="alert alert-error" style={{ margin: '6px 0 0' }}>
                <div className="alert-body">
                  <AlertTriangle size={15} />
                  <span>
                    Failed at step <strong>{report.failure.step}</strong>: {report.failure.reason}
                  </span>
                </div>
              </div>
            )}
          </div>
        </details>
      </div>
    );
  };

  return (
    <div className="app-shell">
      {/* ---------- Sticky Top Navigation ---------- */}
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-lockup">
            <div className="brand-mark brand-mark-sm">
              <Sparkles size={18} />
            </div>
            <div>
              <div className="brand-title">Lotus AI Works</div>
              <div className="brand-subtitle">Communication Assistant</div>
            </div>
          </div>

          <nav className="nav-tabs" aria-label="Workspace sections">
            <button
              type="button"
              onClick={() => {
                setActiveTab('phone');
                setActionMsg('');
              }}
              className={`nav-tab ${activeTab === 'phone' ? 'active' : ''}`}
            >
              <Phone size={15} />
              <span>{isOperator ? 'Customers & Phones' : 'Phone & WhatsApp'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveTab('workshop');
                setActionMsg('');
              }}
              className={`nav-tab ${activeTab === 'workshop' ? 'active' : ''}`}
            >
              <Wrench size={15} />
              <span>Workshop &amp; Approvals</span>
              {totalPendingApprovals > 0 && <span className="nav-badge">{totalPendingApprovals}</span>}
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveTab('calls');
                setActionMsg('');
              }}
              className={`nav-tab ${activeTab === 'calls' ? 'active' : ''}`}
            >
              <Activity size={15} />
              <span>Calls ({calls.length})</span>
            </button>
          </nav>

          <div className="topbar-right">
            <div className="user-pill">
              <span className={`role-chip ${isOperator ? 'role-chip-operator' : 'role-chip-customer'}`}>
                {isOperator ? 'Operator' : 'Customer'}
              </span>
              <span style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {ownerEmail || meInfo?.email || 'Signed in'}
              </span>
            </div>

            <button
              type="button"
              onClick={() => void refreshAll(true)}
              className="btn btn-secondary btn-sm"
              title={lastUpdatedLabel ? `Last refreshed at ${lastUpdatedLabel}` : 'Refresh workspace data'}
            >
              <RefreshCw size={14} className={isRefreshing ? 'spin' : ''} />
              <span>Refresh</span>
            </button>

            <button type="button" onClick={() => void signOut()} className="btn btn-ghost btn-sm">
              <LogOut size={14} />
              <span>Sign out</span>
            </button>
          </div>
        </div>
      </header>

      {/* ---------- Main Workspace Body ---------- */}
      <main className="page-container">
        {actionMsg && (
          <div className={`alert ${actionIsError ? 'alert-error' : 'alert-success'}`}>
            <div className="alert-body">
              {actionIsError ? (
                <AlertCircle size={17} style={{ flexShrink: 0, marginTop: 1 }} />
              ) : (
                <CheckCircle2 size={17} style={{ flexShrink: 0, marginTop: 1 }} />
              )}
              <span>{actionMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionMsg('')}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', padding: 2 }}
              aria-label="Dismiss notification"
            >
              <X size={16} />
            </button>
          </div>
        )}

        {/* ==================== INITIAL LOADING STATE ==================== */}
        {initialLoading ? (
          <div className="card" style={{ maxWidth: 460, margin: '64px auto', textAlign: 'center', padding: '40px 24px' }}>
            <RefreshCw size={28} className="spin" style={{ color: 'var(--primary)', marginBottom: 12 }} />
            <h2 className="card-title" style={{ marginBottom: 6 }}>
              Loading your workspace...
            </h2>
            <p className="card-desc">Checking your Telnyx account, AI phone lines, and WhatsApp status.</p>
          </div>
        ) : null}

        {/* ==================== TAB 1: PHONE & WHATSAPP ==================== */}
        {!initialLoading && activeTab === 'phone' && !isOperator && (
          <>
            {/* Guided 3-Step Onboarding Tracker */}
            <section className="stepper-card">
              <div className="stepper-top">
                <div>
                  <h1 style={{ margin: 0, fontSize: 18, fontWeight: 800, letterSpacing: '-0.015em' }}>
                    Your AI Phone &amp; WhatsApp Setup
                  </h1>
                  <p style={{ margin: '2px 0 0', fontSize: 13, color: 'var(--text-secondary)' }}>
                    Follow these three simple steps to launch your business receptionist on voice calls and WhatsApp.
                  </p>
                </div>

                {meInfo && (
                  <div className="row-gap">
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      Customer ID: <span className="mono">{shortId(meInfo.user_guid)}</span>
                    </span>
                    <CopyButton text={meInfo.user_guid} label="Copy Customer ID" copiedLabel="Copied ID" />
                  </div>
                )}
              </div>

              <div className="stepper-grid">
                <div className={`step-box ${step1Done ? 'step-done' : 'step-active'}`}>
                  <div className="step-num">{step1Done ? <Check size={14} /> : '1'}</div>
                  <div>
                    <div className="step-title">Connect Telnyx Account</div>
                    <div className="step-sub">
                      {step1Done
                        ? 'Account key, test callers & transfer numbers saved.'
                        : 'Save your Telnyx API key and approved phone numbers.'}
                    </div>
                  </div>
                </div>

                <div className={`step-box ${step2Done ? 'step-done' : step2Active ? 'step-active' : ''}`}>
                  <div className="step-num">{step2Done ? <Check size={14} /> : '2'}</div>
                  <div>
                    <div className="step-title">AI Phone Number</div>
                    <div className="step-sub">
                      {step2Done
                        ? `Active on ${formatPhoneDisplay(myActivePhone?.number)}`
                        : myActivePhone?.status === 'making'
                          ? 'Setting up your number & receptionist now...'
                          : step1Done
                            ? 'Share your Customer ID with your operator to launch.'
                            : 'Complete Step 1 first.'}
                    </div>
                  </div>
                </div>

                <div className={`step-box ${step3Done ? 'step-done' : step3Active ? 'step-active' : ''}`}>
                  <div className="step-num">{step3Done ? <Check size={14} /> : '3'}</div>
                  <div>
                    <div className="step-title">Connect WhatsApp Chat</div>
                    <div className="step-sub">
                      {step3Done
                        ? 'WhatsApp replies are ON and answering customers.'
                        : myActiveReport?.chatter.whatsapp_connected
                          ? 'Linked! Ask your operator to switch WhatsApp ON.'
                          : step2Done
                            ? 'Link your number in Meta and read your SMS code below.'
                            : 'Unlocks once your AI phone number is active.'}
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* Two-Column Customer Workspace */}
            <div className="grid-2">
              {/* Left Column: Step 1 Connect Telnyx Account */}
              <section className="card">
                <div className="card-header">
                  <div className="card-title-row">
                    <div className={`card-icon ${step1Done ? 'card-icon-emerald' : ''}`}>
                      <KeyRound size={17} />
                    </div>
                    <div>
                      <h2 className="card-title">1. Connect Your Telnyx Account</h2>
                      <p className="card-desc">
                        Your API key is stored encrypted on the server and never shown or sent to chat.
                      </p>
                    </div>
                  </div>
                  {step1Done && (
                    <span className="badge badge-emerald">
                      <CheckCircle2 size={12} /> Connected
                    </span>
                  )}
                </div>

                {activePhoneKeyMissing && (
                  <div className="alert alert-warning" style={{ marginBottom: 16 }}>
                    <div className="alert-body">
                      <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 1 }} />
                      <div>
                        <div style={{ fontWeight: 700 }}>Telnyx API Key Expired or Missing</div>
                        <div style={{ fontSize: 12.5, marginTop: 2 }}>
                          Your active phone no longer holds a valid Telnyx API key. Paste a valid key below to restore it.
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {step1Done && !activePhoneKeyMissing ? (
                  <div className="stack-md">
                    {/* Block A: Telnyx API Key Status + Independent Replace Key */}
                    <div className="card-subtle" style={{ padding: '14px' }}>
                      <div className="row-between">
                        <div className="row-gap">
                          <ShieldCheck size={18} style={{ color: 'var(--emerald)' }} />
                          <div>
                            <div style={{ fontWeight: 700, fontSize: 13.5 }}>Telnyx API Key Valid &amp; Connected</div>
                            <div className="helper-text" style={{ marginTop: 2 }}>
                              Connected{' '}
                              {formatDateTimeHuman(accountSummary?.connected_at ?? accountRecord?.connected_at)}
                            </div>
                          </div>
                        </div>
                        {!showKeyEditor && (
                          <button
                            type="button"
                            onClick={() => {
                              setReplaceKeyMsg(null);
                              setShowKeyEditor(true);
                            }}
                            className="btn btn-secondary btn-sm"
                          >
                            <KeyRound size={14} />
                            Replace API Key
                          </button>
                        )}
                      </div>

                      {replaceKeyMsg && !showKeyEditor && (
                        <div
                          className={`alert ${replaceKeyMsg.isError ? 'alert-error' : 'alert-success'}`}
                          style={{ marginTop: 10, marginBottom: 0 }}
                        >
                          <div className="alert-body">
                            {replaceKeyMsg.isError ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
                            <span>{replaceKeyMsg.text}</span>
                          </div>
                        </div>
                      )}

                      {showKeyEditor && (
                        <form onSubmit={(e) => void replaceAccountApiKey(e)} style={{ marginTop: 12 }}>
                          <label className="section-label" htmlFor="replace-api-key">
                            New Telnyx API v2 Key
                          </label>
                          <div className="input-wrap" style={{ marginBottom: 8 }}>
                            <input
                              id="replace-api-key"
                              type={showReplaceApiKey ? 'text' : 'password'}
                              className="input mono"
                              placeholder="KEY019..."
                              value={replaceApiKeyInput}
                              onChange={(e) => setReplaceApiKeyInput(e.target.value)}
                              autoComplete="off"
                            />
                            <button
                              type="button"
                              className="input-eye-btn"
                              onClick={() => setShowReplaceApiKey((v) => !v)}
                              aria-label={showReplaceApiKey ? 'Hide key' : 'Show key'}
                            >
                              {showReplaceApiKey ? <EyeOff size={16} /> : <Eye size={16} />}
                            </button>
                          </div>
                          {replaceKeyMsg && (
                            <div
                              className={`alert ${replaceKeyMsg.isError ? 'alert-error' : 'alert-success'}`}
                              style={{ marginBottom: 8 }}
                            >
                              <div className="alert-body">
                                <AlertCircle size={15} />
                                <span>{replaceKeyMsg.text}</span>
                              </div>
                            </div>
                          )}
                          <div className="row-gap">
                            <button
                              type="submit"
                              disabled={busyGuid === 'replace-api-key'}
                              className="btn btn-primary btn-sm"
                            >
                              {busyGuid === 'replace-api-key' ? 'Verifying...' : 'Save New API Key'}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setShowKeyEditor(false);
                                setReplaceApiKeyInput('');
                                setReplaceKeyMsg(null);
                              }}
                              className="btn btn-ghost btn-sm"
                            >
                              Cancel
                            </button>
                          </div>
                          <p className="helper-text">Your saved test callers and transfer people stay untouched.</p>
                        </form>
                      )}
                    </div>

                    {/* Block B: Independent Approved Voice & WhatsApp Test Callers */}
                    <div className="card-subtle" style={{ padding: '14px' }}>
                      <div className="row-between" style={{ marginBottom: 8 }}>
                        <span className="section-label" style={{ margin: 0 }}>
                          Approved Voice &amp; WhatsApp Test Callers (
                          {accountSummary?.test_callers_count ?? accountRecord?.test_callers ?? 0}/20)
                        </span>
                        <span className="badge badge-slate">Saved permanently</span>
                      </div>

                      {accountSummary && accountSummary.masked_test_callers.length > 0 && (
                        <div className="caller-tags" style={{ marginTop: 0, marginBottom: 10 }}>
                          {accountSummary.masked_test_callers.map((masked, idx) => (
                            <span key={`${masked}-${idx}`} className="caller-tag mono">
                              {masked}
                            </span>
                          ))}
                        </div>
                      )}

                      <form onSubmit={(e) => void appendAccountTestCallers(e)}>
                        <div className="row-gap">
                          <input
                            type="tel"
                            className="input mono"
                            style={{ flex: 1 }}
                            placeholder="Add new number, e.g. +919876543210"
                            value={independentCallerInput}
                            onChange={(e) => setIndependentCallerInput(e.target.value)}
                          />
                          <button
                            type="submit"
                            disabled={busyGuid === 'append-test-callers'}
                            className="btn btn-primary"
                          >
                            <Plus size={15} />
                            {busyGuid === 'append-test-callers' ? 'Adding...' : 'Add Test Caller'}
                          </button>
                        </div>
                        <p className="helper-text">
                          Adds directly to your saved list without needing your Telnyx API key again.
                        </p>
                      </form>

                      {independentCallerMsg && (
                        <div
                          className={`alert ${independentCallerMsg.isError ? 'alert-error' : 'alert-success'}`}
                          style={{ marginTop: 10, marginBottom: 0 }}
                        >
                          <div className="alert-body">
                            {independentCallerMsg.isError ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
                            <span>{independentCallerMsg.text}</span>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Block C: Independent Transfer People */}
                    <div className="card-subtle" style={{ padding: '14px' }}>
                      <div className="row-between">
                        <div>
                          <div className="section-label" style={{ margin: 0 }}>
                            Transfer People ({(accountSummary?.people ?? accountRecord?.people ?? []).length}/5)
                          </div>
                          {(accountSummary?.masked_people?.length ?? 0) === 0 && (
                            <div className="helper-text" style={{ marginTop: 2 }}>
                              {(accountSummary?.people ?? accountRecord?.people ?? []).length > 0
                                ? `Active IDs: ${(accountSummary?.people ?? accountRecord?.people ?? []).join(', ')}`
                                : 'No transfer numbers configured yet.'}
                            </div>
                          )}
                        </div>
                        {!showTransferEditor && (
                          <button
                            type="button"
                            onClick={() => {
                              setTransferSaveMsg(null);
                              if (accountPeopleRows.length === 0) {
                                const existingIds = accountSummary?.people ?? accountRecord?.people ?? [];
                                setAccountPeopleRows(
                                  existingIds.length > 0
                                    ? existingIds.map((id) => ({ id, telephone: '' }))
                                    : [{ id: 'owner', telephone: '' }],
                                );
                              }
                              setShowTransferEditor(true);
                            }}
                            className="btn btn-secondary btn-sm"
                          >
                            <Users size={14} />
                            Edit Transfer People
                          </button>
                        )}
                      </div>

                      {accountSummary && accountSummary.masked_people.length > 0 && (
                        <div className="caller-tags" style={{ marginTop: 8, marginBottom: 4 }}>
                          {accountSummary.masked_people.map((mp) => (
                            <span key={mp.id} className="caller-tag mono">
                              <strong>{mp.id}:</strong> {mp.masked}
                            </span>
                          ))}
                        </div>
                      )}

                      {transferSaveMsg && !showTransferEditor && (
                        <div
                          className={`alert ${transferSaveMsg.isError ? 'alert-error' : 'alert-success'}`}
                          style={{ marginTop: 10, marginBottom: 0 }}
                        >
                          <div className="alert-body">
                            {transferSaveMsg.isError ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
                            <span>{transferSaveMsg.text}</span>
                          </div>
                        </div>
                      )}

                      {showTransferEditor && (
                        <form onSubmit={(e) => void saveTransferPeopleOnly(e)} style={{ marginTop: 12 }}>
                          <div className="row-between" style={{ marginBottom: 8 }}>
                            <span className="helper-text" style={{ margin: 0 }}>
                              Enter the full list of transfer targets (leave empty to clear).
                            </span>
                            {accountPeopleRows.length < 5 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setAccountPeopleRows((prev) => [...prev, { id: '', telephone: '' }])
                                }
                                className="btn btn-secondary btn-sm"
                              >
                                <Plus size={13} />
                                Add Person
                              </button>
                            )}
                          </div>
                          <div className="stack-sm" style={{ marginBottom: 10 }}>
                            {accountPeopleRows.map((row, idx) => (
                              <div key={idx} className="person-row">
                                <input
                                  type="text"
                                  className="input"
                                  placeholder="ID (e.g. owner)"
                                  value={row.id}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setAccountPeopleRows((prev) =>
                                      prev.map((r, i) => (i === idx ? { ...r, id: val } : r)),
                                    );
                                  }}
                                />
                                <input
                                  type="tel"
                                  className="input mono"
                                  placeholder="+14155550199"
                                  value={row.telephone}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setAccountPeopleRows((prev) =>
                                      prev.map((r, i) => (i === idx ? { ...r, telephone: val } : r)),
                                    );
                                  }}
                                />
                                <button
                                  type="button"
                                  className="btn btn-danger-outline btn-sm"
                                  aria-label="Remove transfer person"
                                  onClick={() =>
                                    setAccountPeopleRows((prev) => prev.filter((_, i) => i !== idx))
                                  }
                                >
                                  <Trash2 size={14} />
                                </button>
                              </div>
                            ))}
                          </div>
                          {transferSaveMsg && (
                            <div
                              className={`alert ${transferSaveMsg.isError ? 'alert-error' : 'alert-success'}`}
                              style={{ marginBottom: 8 }}
                            >
                              <div className="alert-body">
                                <AlertCircle size={15} />
                                <span>{transferSaveMsg.text}</span>
                              </div>
                            </div>
                          )}
                          <div className="row-gap">
                            <button
                              type="submit"
                              disabled={busyGuid === 'save-transfers'}
                              className="btn btn-primary btn-sm"
                            >
                              {busyGuid === 'save-transfers' ? 'Saving...' : 'Save Transfer People'}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setShowTransferEditor(false);
                                setTransferSaveMsg(null);
                              }}
                              className="btn btn-ghost btn-sm"
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  </div>
                ) : (
                  <form onSubmit={(e) => void saveConnectedAccount(e)}>

                    <div className="field">
                      <label className="section-label" htmlFor="cust-api-key">
                        Telnyx API v2 Key
                      </label>
                      <div className="input-wrap">
                        <input
                          id="cust-api-key"
                          type={showAccountApiKey ? 'text' : 'password'}
                          className="input mono"
                          placeholder={
                            step1Done ? 'Paste your Telnyx API v2 key to verify or replace' : 'KEY019...'
                          }
                          value={accountApiKey}
                          onChange={(e) => setAccountApiKey(e.target.value)}
                          autoComplete="off"
                        />
                        <button
                          type="button"
                          className="input-eye-btn"
                          onClick={() => setShowAccountApiKey((v) => !v)}
                          aria-label={showAccountApiKey ? 'Hide key' : 'Show key'}
                        >
                          {showAccountApiKey ? <EyeOff size={16} /> : <Eye size={16} />}
                        </button>
                      </div>
                      <p className="helper-text">Find this in Telnyx Portal &rarr; Account Settings &rarr; Keys &amp; Credentials.</p>
                    </div>

                    <div className="field">
                      <label className="section-label" htmlFor="cust-quick-caller">
                        Agreed Test Callers (1 to 20 phone numbers)
                      </label>
                      <div className="row-gap" style={{ marginBottom: 6 }}>
                        <input
                          id="cust-quick-caller"
                          type="tel"
                          className="input mono"
                          style={{ flex: 1 }}
                          placeholder="Type +14155550100 (or paste comma-separated) and press Add"
                          value={quickCallerInput}
                          onChange={(e) => setQuickCallerInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addQuickCaller();
                            }
                          }}
                        />
                        <button type="button" onClick={addQuickCaller} className="btn btn-secondary">
                          <Plus size={15} />
                          Add
                        </button>
                      </div>

                      {accountTestCallersList.length > 0 && (
                        <div className="caller-tags" style={{ marginBottom: 6 }}>
                          {accountTestCallersList.map((num) => (
                            <span key={num} className="caller-tag mono">
                              <span>{num}</span>
                              <button
                                type="button"
                                onClick={() => removeQuickCaller(num)}
                                aria-label={`Remove ${num}`}
                              >
                                <X size={13} />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}

                      <p className="helper-text">
                        Only these numbers can receive outbound test calls or WhatsApp AI replies.
                        {step1Done && accountTestCallersList.length === 0
                          ? ' Previously saved numbers stay encrypted on the server; enter the full list you want active when updating.'
                          : ''}
                      </p>
                    </div>

                    <div className="field">
                      <div className="row-between" style={{ marginBottom: 6 }}>
                        <label className="section-label" style={{ margin: 0 }}>
                          Transfer People (optional, up to 5)
                        </label>
                        {accountPeopleRows.length < 5 && (
                          <button
                            type="button"
                            onClick={() =>
                              setAccountPeopleRows((prev) => [...prev, { id: '', telephone: '' }])
                            }
                            className="btn btn-secondary btn-sm"
                          >
                            <Plus size={13} />
                            Add Person
                          </button>
                        )}
                      </div>
                      <p className="helper-text" style={{ marginBottom: 8 }}>
                        Add real team members callers can be transferred to (for example, ID: <code>owner</code>).
                      </p>

                      <div className="stack-sm">
                        {accountPeopleRows.map((row, idx) => (
                          <div key={idx} className="person-row">
                            <input
                              type="text"
                              className="input"
                              placeholder="ID (e.g. owner)"
                              value={row.id}
                              onChange={(e) => {
                                const val = e.target.value;
                                setAccountPeopleRows((prev) =>
                                  prev.map((r, i) => (i === idx ? { ...r, id: val } : r)),
                                );
                              }}
                            />
                            <input
                              type="tel"
                              className="input mono"
                              placeholder="+14155550199"
                              value={row.telephone}
                              onChange={(e) => {
                                const val = e.target.value;
                                setAccountPeopleRows((prev) =>
                                  prev.map((r, i) => (i === idx ? { ...r, telephone: val } : r)),
                                );
                              }}
                            />
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-sm"
                              aria-label="Remove transfer person"
                              onClick={() =>
                                setAccountPeopleRows((prev) => prev.filter((_, i) => i !== idx))
                              }
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    <label className="consent-box">
                      <input
                        type="checkbox"
                        checked={agreesToCharges}
                        onChange={(e) => setAgreesToCharges(e.target.checked)}
                      />
                      <span>
                        I agree that setting up a Phone orders a telephone number in my Telnyx account, and Telnyx bills
                        me directly for the number, calls, and WhatsApp messages.
                      </span>
                    </label>

                    {accountSaveMsg && (
                      <div
                        className={`alert ${accountSaveIsError ? 'alert-error' : 'alert-success'}`}
                        style={{ marginBottom: 14 }}
                      >
                        <div className="alert-body">
                          {accountSaveIsError ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
                          <span>{accountSaveMsg}</span>
                        </div>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={busyGuid === 'save-account'}
                      className="btn btn-primary btn-lg"
                      style={{ width: '100%' }}
                    >
                      {busyGuid === 'save-account' ? (
                        <>
                          <RefreshCw size={16} className="spin" />
                          Saving Account...
                        </>
                      ) : step1Done ? (
                        'Save Updated Account Settings'
                      ) : (
                        'Save & Connect Account'
                      )}
                    </button>
                  </form>
                )}
              </section>

              {/* Right Column: Step 2 & 3 Active Phone Line + Collapsed Removed Phones */}
              <section className="stack-md">
                {customerActivePhones.length === 0 ? (
                  <div className="card">
                    <div className="card-header">
                      <div className="card-title-row">
                        <div className="card-icon">
                          <Phone size={17} />
                        </div>
                        <div>
                          <h2 className="card-title">2. Your AI Phone &amp; WhatsApp</h2>
                          <p className="card-desc">Waiting for your operator to provision your number.</p>
                        </div>
                      </div>
                    </div>

                    <div className="card-subtle" style={{ textAlign: 'center', padding: '26px 18px' }}>
                      <Phone size={28} style={{ color: 'var(--primary)', marginBottom: 8 }} />
                      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>
                        {step1Done ? 'Ready for Phone Setup!' : 'Connect Telnyx First'}
                      </div>
                      <p style={{ margin: '0 auto 14px', maxWidth: 380, fontSize: 13, color: 'var(--text-secondary)' }}>
                        {step1Done
                          ? 'Your account is connected. Share your Customer ID below with your Lotus AI Works operator so they can create your AI phone number and receptionist.'
                          : 'Once you save your Telnyx account on the left, your operator will set up your AI phone line.'}
                      </p>
                      {meInfo && (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                          <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {meInfo.user_guid}
                          </span>
                          <CopyButton text={meInfo.user_guid} label="Copy Customer ID" />
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  customerActivePhones.map((ph) => {
                    const rep = phoneReports[ph.phone_guid];
                    const waCode = whatsappCodes[ph.phone_guid];
                    const waStatus = whatsappCodeStatus[ph.phone_guid];
                    const countdown = waCode ? formatRemainingCountdown(waCode.expires_at, nowTick) : '';

                    return (
                      <div key={ph.phone_guid} className="card">
                        <div className="card-header">
                          <div>
                            <h2 className="card-title">{ph.name}</h2>
                            <div className="row-gap" style={{ marginTop: 6 }}>
                              <span
                                className={`badge ${
                                  ph.status === 'running'
                                    ? 'badge-emerald'
                                    : ph.status === 'making'
                                      ? 'badge-blue'
                                      : ph.status === 'failed'
                                        ? 'badge-danger'
                                        : 'badge-slate'
                                }`}
                              >
                                {ph.status === 'running'
                                  ? 'Phone Active'
                                  : ph.status === 'making'
                                    ? 'Setting Up...'
                                    : ph.status === 'failed'
                                      ? 'Setup Failed'
                                      : 'Removed'}
                              </span>

                              {ph.status !== 'removed' && (
                                <span className={`badge ${ph.chatter === 'on' ? 'badge-emerald' : 'badge-amber'}`}>
                                  <MessageSquare size={12} />
                                  {ph.chatter === 'on' ? 'WhatsApp Replies ON' : 'WhatsApp Replies OFF'}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="row-gap">
                            <button
                              type="button"
                              onClick={() => void loadPhoneReport(ph.phone_guid, true)}
                              disabled={busyGuid === `report-${ph.phone_guid}`}
                              className="btn btn-secondary btn-sm"
                            >
                              <Activity size={14} />
                              Check Health
                            </button>
                            {ph.status !== 'removed' && (
                              <button
                                type="button"
                                onClick={() => setConfirmRemoveTarget(ph)}
                                disabled={busyGuid === `remove-${ph.phone_guid}`}
                                className="btn btn-danger-outline btn-sm"
                              >
                                <Trash2 size={14} />
                                Remove
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Big Number Card */}
                        {ph.number && (
                          <div className="phone-hero">
                            <div className="row-between">
                              <div>
                                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                                  Your AI Business Number
                                </div>
                                <div className="phone-number-display tabular">{formatPhoneDisplay(ph.number)}</div>
                              </div>
                              <CopyButton text={ph.number} label="Copy Number" copiedLabel="Copied!" />
                            </div>
                          </div>
                        )}

                        {/* Live Making Step Progress */}
                        {ph.status === 'making' && (
                          <div className="alert alert-info">
                            <div className="alert-body">
                              <RefreshCw size={17} className="spin" style={{ flexShrink: 0, marginTop: 2 }} />
                              <div>
                                <div style={{ fontWeight: 700 }}>Building your AI Phone Line...</div>
                                <div style={{ fontSize: 12.5, marginTop: 2 }}>
                                  Current step: {SETUP_STEP_LABELS[ph.step ?? 'check'] ?? ph.step ?? 'Working'} (auto-updating)
                                </div>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Failure Info */}
                        {ph.status === 'failed' && ph.failure && (
                          <div className="alert alert-error">
                            <div className="alert-body">
                              <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                              <div>
                                <div style={{ fontWeight: 700 }}>Setup paused at: {SETUP_STEP_LABELS[ph.failure.step] ?? ph.failure.step}</div>
                                <div style={{ fontSize: 12.5, marginTop: 2 }}>{ph.failure.reason}</div>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* WhatsApp Connection & Big OTP Card (Customer Only) */}
                        {ph.status === 'running' && ph.chatter === 'off' && (
                          <div className="card-subtle" style={{ marginTop: 8 }}>
                            <div className="row-between">
                              <div className="row-gap">
                                <MessageSquare size={17} style={{ color: 'var(--primary)' }} />
                                <strong style={{ fontSize: 14 }}>3. Connect WhatsApp Business Account</strong>
                              </div>
                              {rep?.chatter.whatsapp_connected && (
                                <span className="badge badge-emerald">Linked in Meta</span>
                              )}
                            </div>

                            <ol className="numbered-guide">
                              <li>
                                <span className="guide-dot">1</span>
                                <span>
                                  Open <strong>Telnyx Portal &rarr; Messaging &rarr; WhatsApp &rarr; Embedded Signup</strong>.
                                </span>
                              </li>
                              <li>
                                <span className="guide-dot">2</span>
                                <span>Sign in with Facebook/Meta and pick or create your WhatsApp Business Account.</span>
                              </li>
                              <li>
                                <span className="guide-dot">3</span>
                                <span>
                                  Enter your number <strong className="mono">{ph.number}</strong> and choose{' '}
                                  <strong>Text message (SMS) verification</strong>.
                                </span>
                              </li>
                              <li>
                                <span className="guide-dot">4</span>
                                <span>Click <strong>Get Verification Code</strong> below, then enter the 6-digit code in Meta.</span>
                              </li>
                            </ol>

                            <div className="row-gap">
                              <button
                                type="button"
                                onClick={() => void readWhatsAppCode(ph.phone_guid)}
                                disabled={busyGuid === `wa-code-${ph.phone_guid}`}
                                className="btn btn-primary"
                              >
                                {busyGuid === `wa-code-${ph.phone_guid}` ? (
                                  <>
                                    <RefreshCw size={15} className="spin" />
                                    Checking SMS Inbox...
                                  </>
                                ) : waCode ? (
                                  'Check Again'
                                ) : (
                                  'Get Verification Code'
                                )}
                              </button>

                              <button
                                type="button"
                                onClick={() => void loadPhoneReport(ph.phone_guid, true)}
                                disabled={busyGuid === `report-${ph.phone_guid}`}
                                className="btn btn-secondary"
                              >
                                Check WhatsApp Status
                              </button>
                            </div>

                            {waCode && (
                              <div className="otp-showcase">
                                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase' }}>
                                  Your WhatsApp Verification Code
                                </div>
                                <div className="otp-digits mono tabular">{formatOtpDisplay(waCode.code)}</div>
                                <div className="row-gap" style={{ justifyContent: 'center', marginTop: 8 }}>
                                  <CopyButton text={waCode.code} label="Copy 6-Digit Code" copiedLabel="Copied Code!" />
                                  <span className={`badge ${countdown === 'Expired' ? 'badge-danger' : 'badge-blue'} tabular`}>
                                    <Clock size={12} />
                                    {countdown}
                                  </span>
                                </div>
                              </div>
                            )}

                            {waStatus?.text && (
                              <div
                                className={`alert ${waStatus.isError ? 'alert-warning' : 'alert-success'}`}
                                style={{ marginTop: 12, marginBottom: 0 }}
                              >
                                <div className="alert-body">
                                  <Info size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                                  <span>{waStatus.text}</span>
                                </div>
                              </div>
                            )}

                            {rep?.chatter.whatsapp_connected && (
                              <div className="alert alert-info" style={{ marginTop: 12, marginBottom: 0 }}>
                                <div className="alert-body">
                                  <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                                  <span>
                                    WhatsApp is linked! Ask your Lotus AI Works operator to turn <strong>WhatsApp Replies ON</strong>.
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {ph.status === 'running' && ph.chatter === 'on' && (
                          <div className="alert alert-success" style={{ marginTop: 8, marginBottom: 0 }}>
                            <div className="alert-body">
                              <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 1 }} />
                              <div>
                                <div style={{ fontWeight: 700 }}>Voice &amp; WhatsApp AI are Live!</div>
                                <div style={{ fontSize: 12.5, marginTop: 2 }}>
                                  Customers can call or message <span className="mono">{ph.number}</span> on WhatsApp anytime.
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => void switchChatterOff(ph.phone_guid)}
                              disabled={busyGuid === `chatter-off-${ph.phone_guid}`}
                              className="btn btn-secondary btn-sm"
                            >
                              Pause WhatsApp
                            </button>
                          </div>
                        )}

                        {rep && renderHealthChecklist(rep)}
                      </div>
                    );
                  })
                )}

                {customerRemovedPhones.length > 0 && (
                  <details className="card" style={{ padding: '14px 18px' }}>
                    <summary
                      style={{
                        cursor: 'pointer',
                        fontWeight: 700,
                        fontSize: 13.5,
                        color: 'var(--text-secondary)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        listStyle: 'none',
                      }}
                    >
                      <span>Removed / Past Numbers ({customerRemovedPhones.length})</span>
                      <ChevronDown size={15} />
                    </summary>
                    <div className="stack-sm" style={{ marginTop: 12 }}>
                      {customerRemovedPhones.map((ph) => {
                        const rep = phoneReports[ph.phone_guid];
                        return (
                          <div key={ph.phone_guid} className="card-subtle">
                            <div className="row-between">
                              <div>
                                <div className="row-gap">
                                  <strong style={{ fontSize: 13.5 }}>{ph.name}</strong>
                                  <span className="badge badge-slate">Removed (Inactive)</span>
                                </div>
                                <div className="helper-text mono" style={{ marginTop: 4 }}>
                                  {formatPhoneDisplay(ph.number)}
                                  {ph.removed_at ? ` • Removed ${formatDateTimeHuman(ph.removed_at)}` : ''}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => void loadPhoneReport(ph.phone_guid, true)}
                                disabled={busyGuid === `report-${ph.phone_guid}`}
                                className="btn btn-secondary btn-sm"
                              >
                                <Activity size={13} />
                                Snapshot Report
                              </button>
                            </div>
                            {rep && renderHealthChecklist(rep)}
                          </div>
                        );
                      })}
                    </div>
                  </details>
                )}
              </section>
            </div>
          </>
        )}

        {/* ==================== TAB 1 (OPERATOR): CUSTOMERS & PHONES ==================== */}
        {!initialLoading && activeTab === 'phone' && isOperator && (
          <>
            {/* Summary Stats Row */}
            <section className="stats-grid">
              <div className="stat-card">
                <div className="stat-label">Connected Accounts</div>
                <div className="stat-value tabular">{opStats.totalAccounts}</div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Ready for Phone Setup</div>
                <div className="stat-value tabular" style={{ color: 'var(--primary)' }}>
                  {opStats.readyForSetup}
                </div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Waiting for WhatsApp ON</div>
                <div className="stat-value tabular" style={{ color: 'var(--amber)' }}>
                  {opStats.whatsappPending}
                </div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Live &amp; Answering</div>
                <div className="stat-value tabular" style={{ color: 'var(--emerald)' }}>
                  {opStats.liveChatter}
                </div>
              </div>
            </section>

            {/* Filter & Search Bar */}
            <section className="card" style={{ marginBottom: 20, padding: '14px 18px' }}>
              <div className="row-between">
                <div className="filter-pills">
                  {[
                    { id: 'active', label: 'Active Customers & Phones' },
                    { id: 'ready', label: `Ready for Setup (${opStats.readyForSetup})` },
                    { id: 'whatsapp', label: `WhatsApp Off (${opStats.whatsappPending})` },
                    { id: 'live', label: `Live (${opStats.liveChatter})` },
                    { id: 'removed', label: `Removed (${opStats.removedCount})` },
                  ].map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setOperatorFilter(f.id as typeof operatorFilter)}
                      className={`filter-pill ${operatorFilter === f.id ? 'active' : ''}`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                <div style={{ position: 'relative', minWidth: 260, flex: '0 1 320px' }}>
                  <Search
                    size={15}
                    style={{
                      position: 'absolute',
                      left: 11,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--text-muted)',
                    }}
                  />
                  <input
                    type="text"
                    className="input"
                    style={{ paddingLeft: 34 }}
                    placeholder="Search Customer ID, name, or number..."
                    value={operatorSearch}
                    onChange={(e) => setOperatorSearch(e.target.value)}
                  />
                </div>
              </div>
            </section>

            <div className="grid-2">
              {/* Operator Left: Connected Accounts */}
              <section className="card">
                <div className="card-header">
                  <div className="card-title-row">
                    <div className="card-icon">
                      <Users size={17} />
                    </div>
                    <div>
                      <h2 className="card-title">Connected Customer Accounts ({filteredAccounts.length})</h2>
                      <p className="card-desc">Copy a Customer ID to provision their phone via the operator CLI.</p>
                    </div>
                  </div>
                </div>

                {filteredAccounts.length === 0 ? (
                  <div className="card-subtle" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 24 }}>
                    No matching customer accounts in this filter.
                  </div>
                ) : (
                  <div className="stack-sm">
                    {filteredAccounts.map((a) => (
                      <div key={a.customer_guid} className="card-subtle">
                        <div className="row-between">
                          <div>
                            <div className="row-gap">
                              <span className="mono" style={{ fontWeight: 700, fontSize: 13 }}>
                                {a.customer_guid}
                              </span>
                              <span className={`badge ${a.phone_guid ? 'badge-emerald' : 'badge-blue'}`}>
                                {a.phone_guid ? 'Phone Assigned' : 'Ready for Setup'}
                              </span>
                            </div>
                            <div className="helper-text">
                              Connected {formatDateTimeHuman(a.connected_at)}
                              {a.phone_guid ? ` • Phone ${shortId(a.phone_guid)}` : ''}
                            </div>
                          </div>
                          <CopyButton text={a.customer_guid} label="Copy GUID" />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Operator Right: All Customer Phones */}
              <section className="stack-md">
                <div className="card">
                  <div className="card-header" style={{ marginBottom: 4 }}>
                    <div className="card-title-row">
                      <div className="card-icon card-icon-emerald">
                        <Phone size={17} />
                      </div>
                      <div>
                        <h2 className="card-title">Customer Phone Lines ({filteredPhones.length})</h2>
                        <p className="card-desc">
                          Check health, switch WhatsApp replies ON/OFF, or remove test phones.
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                {filteredPhones.length === 0 ? (
                  <div className="card" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                    No matching phones in this view.
                  </div>
                ) : (
                  filteredPhones.map((ph) => {
                    const rep = phoneReports[ph.phone_guid];
                    return (
                      <div key={ph.phone_guid} className="card">
                        <div className="card-header">
                          <div>
                            <div className="row-gap">
                              <h3 className="card-title">{ph.name}</h3>
                              <span
                                className={`badge ${
                                  ph.status === 'running'
                                    ? 'badge-emerald'
                                    : ph.status === 'making'
                                      ? 'badge-blue'
                                      : ph.status === 'failed'
                                        ? 'badge-danger'
                                        : 'badge-slate'
                                }`}
                              >
                                {ph.status === 'removed' ? 'Removed (Inactive)' : ph.status}
                              </span>
                              {ph.status !== 'removed' && (
                                <span className={`badge ${ph.chatter === 'on' ? 'badge-emerald' : 'badge-amber'}`}>
                                  Chatter {ph.chatter.toUpperCase()}
                                </span>
                              )}
                            </div>

                            <div className="row-gap" style={{ marginTop: 6, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                              {ph.number && <strong className="mono">{formatPhoneDisplay(ph.number)}</strong>}
                              <span>Customer: <span className="mono">{shortId(ph.customer_guid)}</span></span>
                              <CopyButton text={ph.phone_guid} label="Copy Phone GUID" />
                            </div>
                          </div>
                        </div>

                        {ph.status === 'making' && (
                          <div className="alert alert-info">
                            <div className="alert-body">
                              <RefreshCw size={16} className="spin" />
                              <span>
                                Step: {SETUP_STEP_LABELS[ph.step ?? 'check'] ?? ph.step} (auto-refreshing)
                              </span>
                            </div>
                          </div>
                        )}

                        {ph.status === 'failed' && ph.failure && (
                          <div className="alert alert-error">
                            <div className="alert-body">
                              <AlertTriangle size={16} />
                              <span>
                                Failed at <strong>{ph.failure.step}</strong>: {ph.failure.reason}
                              </span>
                            </div>
                          </div>
                        )}

                        <div className="row-gap" style={{ marginTop: 6 }}>
                          {ph.status === 'running' && ph.chatter === 'off' && (
                            <button
                              type="button"
                              onClick={() => void switchChatterOn(ph.phone_guid)}
                              disabled={busyGuid === `chatter-on-${ph.phone_guid}`}
                              className="btn btn-emerald btn-sm"
                            >
                              <Power size={14} />
                              Switch WhatsApp ON
                            </button>
                          )}

                          {ph.status === 'running' && ph.chatter === 'on' && (
                            <button
                              type="button"
                              onClick={() => void switchChatterOff(ph.phone_guid)}
                              disabled={busyGuid === `chatter-off-${ph.phone_guid}`}
                              className="btn btn-secondary btn-sm"
                            >
                              <Power size={14} />
                              Switch WhatsApp OFF
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => void loadPhoneReport(ph.phone_guid, true)}
                            disabled={busyGuid === `report-${ph.phone_guid}`}
                            className="btn btn-secondary btn-sm"
                          >
                            <Activity size={14} />
                            Health Report
                          </button>

                          {ph.status !== 'removed' && (
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveTarget(ph)}
                              disabled={busyGuid === `remove-${ph.phone_guid}`}
                              className="btn btn-danger-outline btn-sm"
                            >
                              <Trash2 size={14} />
                              Remove Phone
                            </button>
                          )}
                        </div>

                        {rep && renderHealthChecklist(rep)}
                      </div>
                    );
                  })
                )}
              </section>
            </div>
          </>
        )}

        {/* ==================== TAB 2: WORKSHOP & APPROVALS ==================== */}
        {!initialLoading && activeTab === 'workshop' && (
          <>
            {/* Prominent Human-Only Owner Approvals Banner */}
            {totalPendingApprovals > 0 && (
              <section className="approval-banner">
                <div className="row-between" style={{ marginBottom: 12 }}>
                  <div className="row-gap">
                    <ShieldCheck size={20} style={{ color: 'var(--amber)' }} />
                    <div>
                      <h2 style={{ margin: 0, fontSize: 16, fontWeight: 800 }}>
                        Pending Owner Approvals ({totalPendingApprovals})
                      </h2>
                      <p style={{ margin: 0, fontSize: 12.5, color: 'var(--amber-text)' }}>
                        Review and approve these changes before your live AI receptionist starts using them.
                      </p>
                    </div>
                  </div>
                </div>

                <div className="stack-sm">
                  {pendingChanges.map((c) => (
                    <div key={c.change_guid} className="approval-card">
                      <div className="row-between">
                        <div>
                          <div className="row-gap">
                            <span className="badge badge-amber">
                              {c.field === 'greeting' ? 'Greeting Update' : `${c.field} Update`}
                            </span>
                            <strong style={{ fontSize: 13.5 }}>
                              {receptionistNameByGuid[c.instance_guid] ?? shortId(c.instance_guid)}
                            </strong>
                          </div>
                          {c.greeting && (
                            <div className="preview-quote">
                              &ldquo;{c.greeting}&rdquo;
                            </div>
                          )}
                          {c.field === 'knowledge' && c.knowledge && c.knowledge.length > 0 && (
                            <div className="preview-quote">
                              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
                                Proposed Knowledge ({c.knowledge.length} items):
                              </div>
                              <div className="stack-sm" style={{ gap: 4 }}>
                                {c.knowledge.map((item, idx) => (
                                  <div key={idx} style={{ fontSize: 12.5 }}>
                                    <strong>{item.title}:</strong> {item.text}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {c.reason && (
                            <div className="helper-text" style={{ marginTop: 6 }}>
                              Note: {c.reason}
                            </div>
                          )}
                          <div className="helper-text mono" style={{ marginTop: 4 }}>
                            Change ID: {c.change_guid}
                          </div>
                        </div>

                        <div className="row-gap">
                          <button
                            type="button"
                            disabled={busyGuid === c.change_guid}
                            onClick={() => void approveChange(c.change_guid)}
                            className="btn btn-emerald"
                          >
                            <CheckCircle2 size={15} />
                            {busyGuid === c.change_guid ? 'Publishing...' : 'Approve & Go Live'}
                          </button>
                          <button
                            type="button"
                            disabled={busyGuid === c.change_guid}
                            onClick={() => void rejectChange(c.change_guid)}
                            className="btn btn-danger-outline"
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}

                  {pendingOutbound.map((o) => {
                    const caller = testCallerById[o.test_caller_id];
                    return (
                      <div key={o.request_guid} className="approval-card">
                        <div className="row-between">
                          <div>
                            <div className="row-gap">
                              <span className="badge badge-blue">Outbound Test Call</span>
                              <strong style={{ fontSize: 13.5 }}>
                                {caller ? `${caller.label} (${caller.phone_number})` : o.test_caller_id}
                              </strong>
                            </div>
                            <div style={{ fontSize: 13, marginTop: 6, color: 'var(--text)' }}>
                              Reason: {o.reason}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busyGuid === o.request_guid}
                            onClick={() => void approveOutbound(o.request_guid)}
                            className="btn btn-primary"
                          >
                            <PhoneOutgoing size={15} />
                            Approve &amp; Place Call
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            <div className="grid-workshop">
              {/* Left: Workshop Chat */}
              <WorkshopChat
                token={token}
                onAfterTurn={() => void refreshAll(false)}
                onError={(msg) => {
                  setActionIsError(true);
                  setActionMsg(msg);
                }}
                onUnauthorized={() => void expireSession()}
                onCopyPromptNotice={(msg) => {
                  setActionIsError(false);
                  setActionMsg(msg);
                }}
              />

              {/* Right: Active Receptionists, Test Callers & Collapsible Legacy Tools */}
              <aside className="workshop-sidebar">
                {/* Active Receptionists */}
                <div className="card">
                  <div className="card-header">
                    <div className="card-title-row">
                      <div className="card-icon card-icon-emerald">
                        <Phone size={16} />
                      </div>
                      <div>
                        <h2 className="card-title">Active Receptionists ({activeReceptionists.length})</h2>
                        <p className="card-desc">Copy an Instance ID to ask the Workshop AI for changes.</p>
                      </div>
                    </div>
                  </div>

                  {activeReceptionists.length > 4 && (
                    <div style={{ position: 'relative', marginBottom: 10 }}>
                      <Search
                        size={14}
                        style={{
                          position: 'absolute',
                          left: 10,
                          top: '50%',
                          transform: 'translateY(-50%)',
                          color: 'var(--text-muted)',
                        }}
                      />
                      <input
                        type="text"
                        className="input"
                        style={{ paddingLeft: 30, paddingTop: 7, paddingBottom: 7, fontSize: 12.5 }}
                        placeholder="Filter receptionists by name or ID..."
                        value={receptionistSearch}
                        onChange={(e) => setReceptionistSearch(e.target.value)}
                      />
                    </div>
                  )}

                  {filteredActiveReceptionists.length === 0 ? (
                    <div className="card-subtle" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                      {activeReceptionists.length === 0
                        ? 'No active receptionists yet.'
                        : 'No matching active receptionists.'}
                    </div>
                  ) : (
                    <div className="stack-sm scroll-list-receptionists">
                      {filteredActiveReceptionists.map((r) => (
                        <div key={r.instance_guid} className="card-subtle" style={{ padding: '10px 12px' }}>
                          <div className="row-between">
                            <div>
                              <div className="row-gap">
                                <strong style={{ fontSize: 13 }}>{r.name}</strong>
                                <span className="badge badge-emerald">Active</span>
                              </div>
                              <div className="helper-text mono" style={{ marginTop: 3 }}>
                                Instance: {shortId(r.instance_guid)}
                              </div>
                            </div>
                            <CopyButton text={r.instance_guid} label="Copy Instance ID" />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {archivedReceptionists.length > 0 && (
                    <details className="disclosure">
                      <summary>
                        <span>Previous Versions ({archivedReceptionists.length} superseded)</span>
                        <ChevronDown size={14} />
                      </summary>
                      <div className="stack-sm" style={{ marginTop: 10 }}>
                        {archivedReceptionists.map((r) => (
                          <div
                            key={r.instance_guid}
                            style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0', borderBottom: '1px solid var(--border)' }}
                          >
                            <div>
                              <strong>{r.name}</strong> &bull; {r.status}
                            </div>
                            <div className="mono">{r.instance_guid}</div>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>

                {/* Outbound Test Callers (Workshop / SOW 4) */}
                <div className="card">
                  <div className="card-header">
                    <div className="card-title-row">
                      <div className="card-icon">
                        <Users size={16} />
                      </div>
                      <div>
                        <h2 className="card-title">Outbound Test Callers — Workshop ({testCallers.length})</h2>
                        <p className="card-desc">
                          Used for Workshop outbound test calls &amp; SOW 4 front desk. (For Voice &amp; WhatsApp on your SOW 5 Phone, edit callers under Phone &amp; WhatsApp.)
                        </p>
                      </div>
                    </div>
                  </div>

                  {testCallers.length > 0 && (
                    <div className="stack-sm scroll-list-callers" style={{ marginBottom: 12 }}>
                      {testCallers.map((t) => (
                        <div key={t.test_caller_id} className="row-between card-subtle" style={{ padding: '8px 12px' }}>
                          <div>
                            <strong style={{ fontSize: 13 }}>{t.label}</strong>
                            <div className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              {t.phone_number}
                            </div>
                          </div>
                          <CopyButton text={t.phone_number} label="Copy" />
                        </div>
                      ))}
                    </div>
                  )}

                  <form onSubmit={(e) => void addTestCaller(e)} className="row-gap">
                    <input
                      type="text"
                      className="input"
                      style={{ flex: 1, minWidth: 110 }}
                      placeholder="Label (e.g. Owner)"
                      value={callerLabel}
                      onChange={(e) => setCallerLabel(e.target.value)}
                      required
                    />
                    <input
                      type="tel"
                      className="input mono"
                      style={{ flex: 1.2, minWidth: 130 }}
                      placeholder="+14155550100"
                      value={callerPhone}
                      onChange={(e) => setCallerPhone(e.target.value)}
                      required
                    />
                    <button type="submit" className="btn btn-secondary">
                      <Plus size={14} />
                      Add
                    </button>
                  </form>
                </div>

                {/* Collapsible Advanced / SOW 4 Manual Tools */}
                <details className="card" style={{ padding: '14px 18px' }}>
                  <summary
                    style={{
                      cursor: 'pointer',
                      fontWeight: 700,
                      fontSize: 13.5,
                      color: 'var(--text-secondary)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      listStyle: 'none',
                    }}
                  >
                    <span className="row-gap">
                      <FileText size={15} />
                      Advanced Setup (Templates &amp; Direct Telnyx)
                    </span>
                    <ChevronDown size={15} />
                  </summary>

                  <div className="stack-md" style={{ marginTop: 16 }}>
                    <div>
                      <div className="section-label">Register Receptionist Template JSON</div>
                      <input type="file" accept=".json,application/json" onChange={(e) => void onTemplateFile(e)} />
                      <textarea
                        className="textarea mono"
                        rows={4}
                        style={{ marginTop: 8, fontSize: 11.5 }}
                        placeholder="Paste receptionist-template.json here..."
                        value={templateJsonText}
                        onChange={(e) => setTemplateJsonText(e.target.value)}
                      />
                      <button
                        type="button"
                        onClick={() => void registerTemplate()}
                        className="btn btn-secondary btn-sm"
                        style={{ marginTop: 8 }}
                      >
                        Register Template
                      </button>
                      {registeredTemplateGuid && (
                        <div className="helper-text mono">Template GUID: {registeredTemplateGuid}</div>
                      )}
                    </div>

                    <form onSubmit={(e) => void saveTelnyx(e)} style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                      <div className="section-label">Direct Telnyx Credentials (SOW 4)</div>
                      <div className="stack-sm">
                        <input
                          type="password"
                          className="input mono"
                          placeholder="Telnyx API Key"
                          value={telnyxKey}
                          onChange={(e) => setTelnyxKey(e.target.value)}
                          autoComplete="off"
                        />
                        <input
                          type="text"
                          className="input mono"
                          placeholder="Telnyx Public Key (Base64 Ed25519)"
                          value={telnyxPubKey}
                          onChange={(e) => setTelnyxPubKey(e.target.value)}
                        />
                        <input
                          type="text"
                          className="input mono"
                          placeholder="Phone Number (+1...)"
                          value={telnyxNumber}
                          onChange={(e) => setTelnyxNumber(e.target.value)}
                        />
                        <button type="submit" className="btn btn-secondary btn-sm">
                          Save Direct Telnyx Settings
                        </button>
                        {telnyxMsg && <div className="helper-text">{telnyxMsg}</div>}
                      </div>
                    </form>
                  </div>
                </details>
              </aside>
            </div>
          </>
        )}

        {/* ==================== TAB 3: CALL HISTORY ==================== */}
        {!initialLoading && activeTab === 'calls' && (
          <section className="card">
            <div className="card-header">
              <div className="card-title-row">
                <div className="card-icon">
                  <Activity size={17} />
                </div>
                <div>
                  <h2 className="card-title">Recent Calls ({calls.length})</h2>
                  <p className="card-desc">Voice calls handled by your AI receptionists, including transfers and duration.</p>
                </div>
              </div>
            </div>

            {calls.length === 0 ? (
              <div className="card-subtle" style={{ textAlign: 'center', padding: 36, color: 'var(--text-muted)' }}>
                No calls recorded yet. Once callers dial your AI number, calls will appear here automatically.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="calls-table">
                  <thead>
                    <tr>
                      <th>Direction</th>
                      <th>Receptionist</th>
                      <th>Outcome</th>
                      <th>Duration</th>
                      <th>Date &amp; Time</th>
                      <th>Cost</th>
                      <th>Call ID</th>
                    </tr>
                  </thead>
                  <tbody>
                    {calls.map((c) => {
                      const isInbound = c.direction.toLowerCase() === 'inbound';
                      const outcomeLower = c.outcome.toLowerCase();
                      const outcomeBadge =
                        outcomeLower === 'completed'
                          ? 'badge-emerald'
                          : outcomeLower === 'transferred'
                            ? 'badge-blue'
                            : 'badge-amber';

                      return (
                        <tr key={c.call_guid}>
                          <td>
                            <span className="row-gap" style={{ fontWeight: 600 }}>
                              {isInbound ? (
                                <PhoneIncoming size={14} style={{ color: 'var(--emerald)' }} />
                              ) : (
                                <PhoneOutgoing size={14} style={{ color: 'var(--primary)' }} />
                              )}
                              <span style={{ textTransform: 'capitalize' }}>{c.direction}</span>
                            </span>
                          </td>
                          <td style={{ fontWeight: 600 }}>
                            {receptionistNameByGuid[c.instance_guid] ?? shortId(c.instance_guid)}
                          </td>
                          <td>
                            <span className={`badge ${outcomeBadge}`} style={{ textTransform: 'capitalize' }}>
                              {c.outcome}
                            </span>
                          </td>
                          <td className="tabular">{formatDurationHuman(c.duration_seconds)}</td>
                          <td style={{ color: 'var(--text-secondary)' }}>{formatDateTimeHuman(c.started_at)}</td>
                          <td className="tabular mono">${Number(c.cost_usd ?? 0).toFixed(4)}</td>
                          <td>
                            <CopyButton text={c.call_guid} label={shortId(c.call_guid)} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </main>

      {/* ---------- Custom Confirmation Modal (Remove Phone) ---------- */}
      {confirmRemoveTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="remove-phone-title">
          <div className="modal-card">
            <div className="row-gap" style={{ marginBottom: 12 }}>
              <div
                className="card-icon"
                style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
              >
                <AlertTriangle size={18} />
              </div>
              <h2 id="remove-phone-title" className="card-title">
                Remove {confirmRemoveTarget.name}?
              </h2>
            </div>

            <p style={{ fontSize: 13.5, color: 'var(--text-secondary)', margin: '0 0 18px' }}>
              This will release the phone number{' '}
              <strong className="mono">{confirmRemoveTarget.number ?? '(pending)'}</strong> from Telnyx, delete the AI
              receptionist, stop WhatsApp replies, and disconnect the stored Telnyx API key. This action cannot be
              undone.
            </p>

            <div className="row-gap" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => setConfirmRemoveTarget(null)}
                className="btn btn-secondary"
              >
                Keep Phone
              </button>
              <button
                type="button"
                onClick={() => void confirmAndRemovePhone()}
                className="btn btn-danger"
              >
                <Trash2 size={14} />
                Yes, Remove Phone
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
