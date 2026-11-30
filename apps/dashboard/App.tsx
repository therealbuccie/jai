import { useAgentUnread } from './useAgentUnread';
import { PwaOnboarding } from './PwaOnboarding';
import { useAgentPush } from './useAgentPush';
import { useAgentNotifications } from './useAgentNotifications';
import { useInboxRealtime } from './useInboxRealtime';
import { useAgentPresence, type AgentPresence } from './useAgentPresence';
import { AcceptInvitation } from './AcceptInvitation';
import { useEffect, useRef, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import { supabase, supabaseConfigError } from './supabaseClient';
import { AppsPage } from './AppsPage';
import { TeamPage } from './TeamPage';
import { CustomersPage, type CustomerSummaryItem } from './CustomersPage';
import { SettingsPage } from './SettingsPage';

type Agent = { id: string; auth_user_id: string; organization_id: string; name: string; email: string; role: 'admin' | 'agent'; status: 'online' | 'offline' | 'away' };
type AuthorizedApp = { id: string; organization_id: string; name: string; slug: string; status: 'active' | 'inactive' };
type Organization = { id: string; name: string };
type AgentContext = { user: User; agent: Agent; organization: Organization; apps: AuthorizedApp[]; appAccess: Array<{ app_id: string }> };
type Message = { id: string; conversation_id: string; sender_type: 'customer' | 'automation' | 'human_agent' | 'system'; sender_id: string | null; message_type: 'text' | 'attachment' | 'system' | 'internal_note'; status: 'sent' | 'delivered' | 'read'; content: string | null; attachment_url: string | null; created_at: string };
type Customer = { id: string; display_name: string | null; email: string | null; phone: string | null };
type App = { id: string; name: string; slug: string; status: 'active' | 'inactive' };
type Conversation = { id: string; app_id: string; customer_id: string; status: 'open' | 'pending' | 'resolved'; handler: 'automation' | 'human_queue' | 'human_agent'; assigned_agent_id: string | null; created_at: string; updated_at: string; customer: Customer | null; app: App | null; latestMessage: Message | null; waitingSince?: string; assignedAgent?: { name: string } | null };
type ConversationRow = Omit<Conversation, 'customer' | 'app' | 'latestMessage' | 'assignedAgent'> & { assigned_agent: { name: string }[] | { name: string } | null; customers: Customer[] | Customer | null; apps: App[] | App | null };
type CustomerInboxGroup = { customerId: string; customer: Customer | null; openConversations: Conversation[]; latestConversation: Conversation };
type ConversationFeedback = { id: string; conversation_id: string; rating: number; review_text: string | null; submitted_at: string };

const formatTime = (value: string) => new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const formatDate = (value: string) => new Date(value).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
const initialsFor = (name: string | null | undefined) => (name || 'Customer').split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || 'C';
const toneFor = (id: string) => ['sage', 'sand', 'rose', 'blue', 'lilac', 'peach', 'mint'][Number.parseInt(id.replace(/-/g, '').slice(0, 2), 16) % 7];
const relationOne = <T,>(value: T[] | T | null | undefined): T | null => Array.isArray(value) ? value[0] ?? null : value ?? null;

const isWaiting = (conversation: Conversation) => conversation.handler === 'human_queue' && conversation.status !== 'resolved';
const isAiHandling = (conversation: Conversation) => conversation.handler === 'automation' && conversation.status === 'open' && conversation.assigned_agent_id === null;
const inInbox = (conversation: Conversation) => conversation.status === 'open' || isWaiting(conversation);
const waitingAt = (conversation: Conversation) => Date.parse(conversation.waitingSince || conversation.updated_at);
const inboxPriority = (left: Conversation, right: Conversation) => {
  if (isWaiting(left) !== isWaiting(right)) return isWaiting(left) ? -1 : 1;
  if (isWaiting(left)) return waitingAt(left) - waitingAt(right) || left.id.localeCompare(right.id);
  return Date.parse(right.latestMessage?.created_at || right.updated_at) - Date.parse(left.latestMessage?.created_at || left.updated_at);
};
const conversationLabel = (conversation: Conversation, agent: Agent) => conversation.status === 'resolved' ? 'Closed'
  : isWaiting(conversation) ? 'Waiting for agent'
  : conversation.handler === 'human_agent' ? (conversation.assigned_agent_id === agent.id ? 'Assigned to you' : conversation.assignedAgent?.name?.trim() ? `Assigned to ${conversation.assignedAgent.name}` : 'Assigned to agent')
  : conversation.status;
const waitingTime = (conversation: Conversation, now: number) => {
  const minutes = Math.max(0, Math.floor((now - waitingAt(conversation)) / 60000));
  return minutes < 1 ? 'less than a minute' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h`;
};

const URL_SPLIT_REGEX = /((?:https?:\/\/|www\.)[^\s<>"']+)/gi;
function renderMessageText(text: string) {
  return text.split(URL_SPLIT_REGEX).map((part, index) => {
    if (!part || !/^(?:https?:\/\/|www\.)/i.test(part)) return part;
    const match = part.match(/^(.*?)([.,!?;:)\]]*)$/);
    const rawUrl = match?.[1] ?? part;
    const trailing = match?.[2] ?? '';
    const href = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    return <span key={index}><a href={href} target="_blank" rel="noopener noreferrer" className="message-link">{rawUrl}</a>{trailing}</span>;
  });
}

function buildAgentSuggestions(messages: Message[], selected: Conversation, agentName: string): string[] {
  const activeMessages = messages.filter(
    (item) => item.message_type !== 'internal_note' && item.message_type !== 'system' && item.sender_type !== 'system'
  );
  if (activeMessages.length === 0) {
    return [
      `Hi! I'm ${agentName}, how can I help today?`,
      'Could you share a bit more detail or a screenshot?',
      'Let me check your account right now.',
    ];
  }

  const latest = activeMessages[activeMessages.length - 1];
  const latestCustomer = [...activeMessages].reverse().find((item) => item.sender_type === 'customer');
  const recentText = activeMessages
    .slice(-5)
    .map((item) => item.content || '')
    .join(' ');
  const customerText = latestCustomer?.content || '';
  const hasAgentReplyAfterIntro = activeMessages.some(
    (item) => item.sender_type === 'human_agent' && !/joined the conversation|taking over/i.test(item.content || '')
  );

  let candidates: string[];

  if (latest.sender_type === 'customer' && (latest.attachment_url || latest.message_type === 'attachment')) {
    candidates = [
      'Thanks for sharing that — reviewing it now.',
      'Got the file, let me check this for you.',
      'Could you let me know what happens right before this?',
    ];
  } else if (!hasAgentReplyAfterIntro && selected.handler === 'human_agent') {
    candidates = [
      "I'm reviewing the thread now and will update you shortly.",
      'Could you share a screenshot or exact error message?',
      'Let me check your account details right away.',
    ];
  } else if (/(thank|thanks|worked|fixed|resolved|all good|appreciate)/i.test(customerText)) {
    candidates = [
      "You're very welcome! Anything else I can help with?",
      "Glad that's working! Let me know if you need anything else.",
      "I'll mark this resolved for now — reach out anytime.",
    ];
  } else if (/(bill|payment|card|charge|refund|invoice|plan|subscription|renew|upgrade|cancel|price)/i.test(recentText)) {
    candidates = [
      'Let me check your billing and subscription status now.',
      "I've updated your billing details — please refresh and check.",
      'Could you confirm the last 4 digits or invoice date?',
      'Is there anything else on your billing I can help with?',
    ];
  } else if (/(login|log in|sign in|password|reset|account|locked|verify|2fa|email|access)/i.test(recentText)) {
    candidates = [
      "I've triggered a fresh verification/reset link for you.",
      'Could you check your spam folder and try again?',
      'Let me verify your account email on our side.',
    ];
  } else if (/(error|bug|broken|crash|fail|not working|stuck|loading|issue|problem|still)/i.test(recentText)) {
    candidates = [
      "I'm investigating this issue for you right now.",
      'Could you share a screenshot or steps to reproduce?',
      "I've applied a fix on our end — please retry and let me know.",
      'Let me escalate this to engineering and keep you posted.',
    ];
  } else if (latest.sender_type === 'human_agent') {
    candidates = [
      'Let me know once you have had a chance to try that.',
      'Is there anything else I can assist you with today?',
    ];
  } else {
    candidates = [
      "I'm looking into this for you right now.",
      'Could you share a screenshot or a bit more detail?',
      "I've checked your account and resolved this for you.",
      'Is there anything else I can help you with today?',
    ];
  }

  const lastAgentText = [...activeMessages]
    .reverse()
    .find((item) => item.sender_type === 'human_agent')
    ?.content?.trim()
    .toLowerCase();

  return candidates
    .filter((item) => item.trim().toLowerCase() !== lastAgentText)
    .slice(0, 4);
}

const MAX_ATTACHMENT_BYTES = 52_428_800;
const attachmentExtension = (url: string, label?: string | null) => {
  const source = (label || url).split('?')[0].split('#')[0];
  const dot = source.lastIndexOf('.');
  return dot >= 0 ? source.slice(dot + 1).toLowerCase() : '';
};
const attachmentFileName = (url: string, label?: string | null) => {
  if (label && label.trim() && label.trim() !== 'Attachment') return label.trim();
  const raw = url.split('?')[0].split('/').pop() || 'Attachment';
  return decodeURIComponent(raw.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, ''));
};
function renderDashboardAttachment(url: string, label?: string | null) {
  // Always derive extension from URL path (never from label which may be 'Attachment')
  const urlPath = url.split('?')[0];
  const urlExt = (urlPath.split('.').pop() || '').toLowerCase();
  const ext = attachmentExtension(url, label);
  const name = attachmentFileName(url, label);
  // Voice notes — detect by URL path pattern AND by extension (webm/ogg are always audio here)
  const isVoiceNote =
    /\/(voice-note|agent-voice)-\d+\.(webm|ogg|mp4|m4a)/i.test(urlPath) ||
    /^(voice-note|agent-voice)-\d+\.(webm|ogg|mp4|m4a)$/i.test(name) ||
    ['webm', 'ogg'].includes(urlExt);
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(ext)) {
    return <div className="message-attachment"><a href={url} target="_blank" rel="noopener noreferrer"><img src={url} alt={name} className="message-attachment-image" loading="lazy" /></a><a href={url} target="_blank" rel="noopener noreferrer" download={name} className="message-attachment-caption">{name}</a></div>;
  }
  if (isVoiceNote || ['mp3', 'wav', 'm4a', 'aac', 'flac'].includes(urlExt)) {
    return (
      <div className={`message-attachment message-audio-pill${isVoiceNote ? ' is-voice-note' : ''}`}>
        <svg className="audio-pill-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>
        <audio controls preload="metadata" src={url} className="message-attachment-audio" />
      </div>
    );
  }
  if (['mp4', 'mov', 'mkv', 'm4v'].includes(urlExt)) {
    return <div className="message-attachment"><video controls preload="metadata" src={url} className="message-attachment-video" /><a href={url} target="_blank" rel="noopener noreferrer" download={name} className="message-attachment-caption">{name}</a></div>;
  }
  return <a href={url} target="_blank" rel="noopener noreferrer" download={name} className="message-attachment-file"><span className="message-attachment-badge">{(ext || urlExt || 'FILE').toUpperCase().slice(0, 6)}</span><span className="message-attachment-name">{name}</span><span className="message-attachment-dl" aria-hidden="true">↓</span></a>;
}

async function loadConversations(): Promise<Conversation[]> {
  if (!supabase) throw new Error(supabaseConfigError ?? 'Supabase is not configured.');
  const { data, error } = await supabase.from('conversations')
    .select('id, app_id, customer_id, status, handler, assigned_agent_id, created_at, updated_at, customers (id, display_name, email, phone), apps (id, name, slug, status), assigned_agent:human_agents!conversations_assigned_agent_id_fkey (name)')
    .order('updated_at', { ascending: false });
  if (error) throw new Error('Unable to load authorized conversations.');
  const rows = (data ?? []) as unknown as ConversationRow[];
  if (!rows.length) return [];
  const { data: messages, error: messagesError } = await supabase.from('messages')
    .select('id, conversation_id, sender_type, sender_id, message_type, status, content, attachment_url, created_at')
    .in('conversation_id', rows.map((row) => row.id)).order('created_at', { ascending: false });
  if (messagesError) throw new Error('Unable to load conversation previews.');
  const handoffs = new Map<string, string>();
  for (const message of (messages ?? []) as Message[]) {
    if (message.sender_type === 'automation' && message.message_type === 'text' &&
      message.content === "I couldn't complete that request right now. I'll connect you with a member of our support team. Please hold on for a moment." &&
      !handoffs.has(message.conversation_id)) handoffs.set(message.conversation_id, message.created_at);
  }
  const latest = new Map<string, Message>();
  for (const message of (messages ?? []) as Message[]) if (!latest.has(message.conversation_id)) latest.set(message.conversation_id, message);
  return rows.map(({ customers, apps, assigned_agent, ...row }) => ({ ...row, assignedAgent: relationOne(assigned_agent), customer: relationOne(customers), app: relationOne(apps), latestMessage: latest.get(row.id) ?? null, waitingSince: handoffs.get(row.id) }));
}

async function loadMessages(conversationId: string): Promise<Message[]> {
  if (!supabase) throw new Error(supabaseConfigError ?? 'Supabase is not configured.');
  const { data, error } = await supabase.from('messages').select('id, conversation_id, sender_type, sender_id, message_type, status, content, attachment_url, created_at').eq('conversation_id', conversationId).order('created_at', { ascending: true });
  if (error) throw new Error('Unable to load this conversation.');
  return (data ?? []) as Message[];
}

async function loadFeedback(conversationId: string): Promise<ConversationFeedback | null> {
  if (!supabase) throw new Error(supabaseConfigError ?? 'Supabase is not configured.');
  const { data, error } = await supabase.from('conversation_feedback').select('id, conversation_id, rating, review_text, submitted_at').eq('conversation_id', conversationId).maybeSingle();
  if (error) throw new Error('Unable to load conversation feedback.');
  return data as ConversationFeedback | null;
}

async function loadAgentPoints(agentId: string): Promise<number> {
  if (!supabase) throw new Error(supabaseConfigError ?? 'Supabase is not configured.');
  const { data, error } = await supabase.from('agent_points').select('points').eq('agent_id', agentId);
  if (error) throw new Error('Unable to load agent points.');
  return (data ?? []).reduce((total, row) => total + (typeof row.points === 'number' ? row.points : 0), 0);
}

// Mobile route entries always have an Inbox entry immediately behind the thread.
function mobileConversationRoute(id: string) {
  const hash=`#inbox?conversation=${id}`;
  if (window.location.hash === hash && history.state?.jaiThread) return;
  if (history.state?.jaiThread) history.replaceState({...history.state,jaiThread:true},'',hash);
  else {
    history.replaceState({...history.state,jaiThread:false},'','#inbox');
    history.pushState({...history.state,jaiThread:true},'',hash);
  }
  window.dispatchEvent(new Event('hashchange'));
}
function mobileInboxBack() {
  if (history.state?.jaiThread) history.back();
  else { history.replaceState({...history.state,jaiThread:false},'','#inbox'); window.dispatchEvent(new Event('hashchange')); }
}
function getSection() { const section = window.location.hash.slice(1).split('?')[0]; return ['inbox', 'apps', 'customers', 'team', 'settings'].includes(section) ? section : 'inbox'; }

function TransferControl({ conversation, onTransferred, assign = false }: { conversation: Conversation; onTransferred: (conversation: Conversation) => void; assign?: boolean }) {
  const action = assign ? 'Assign' : 'Transfer';
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<Array<{ id: string; name: string; assignment_id: string | null; presence: AgentPresence }>>([]);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    if (!supabase || busy) return;
    setOpen(true); setBusy(true); setError(''); setAgents([]); setTarget('');
    try {
      const { data, error } = await supabase.rpc('eligible_transfer_agents', { p_conversation_id: conversation.id });
      if (error || !Array.isArray(data)) throw new Error();
      setAgents(data);
    } catch { setError('Unable to load eligible agents.'); }
    finally { setBusy(false); }
  }
  async function transfer() {
    const agent = agents.find(item => item.id === target);
    if (!supabase || !agent || busy) return;
    setBusy(true); setError('');
    try {
      const { data, error } = await supabase.rpc(assign ? 'assign_conversation' : 'transfer_conversation', {
        p_conversation_id: conversation.id, p_target_agent_id: agent.id,
        ...(assign ? {} : { p_assignment_id: agent.assignment_id }),
      });
      if (error || !data || data.id !== conversation.id || data.assigned_agent_id !== agent.id) throw new Error();
      onTransferred({ ...conversation, ...data, assignedAgent: { name: agent.name } });
      setOpen(false);
    } catch { setError(`Unable to ${action.toLowerCase()}. Refresh the conversation before retrying.`); }
    finally { setBusy(false); }
  }
  return <div><button type="button" disabled={busy} className={assign ? 'assign-button' : undefined} onClick={() => void load()}>{action}</button>
    {open && <div className={assign ? "assign-popover" : undefined} role="dialog" aria-label={`${action} conversation`}>
      {busy && <p role="status">Please wait...</p>}
      {!busy && !error && !agents.length && <p>No eligible agents available.</p>}
      {!!agents.length && <><select aria-label="New assigned agent" value={target} disabled={busy} onChange={event => setTarget(event.target.value)}>
        <option value="">Select an agent</option>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} &middot; {agent.presence === 'online' ? 'Online' : agent.presence === 'away' ? 'Away' : 'Offline'}</option>)}
      </select><button type="button" disabled={busy || !target} onClick={() => void transfer()}>Confirm {action.toLowerCase()}</button></>}
      <button type="button" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
    </div>}{error && <p role="alert">{error}</p>}
  </div>;
}

function ApprovedDashboardPresentation({
  unreadCounts,
  section,
  mobileThread,
  setMobileThread,
  agent,
  conversations,
  selected,
  messages,
  selectedConversationId,
  setSelectedConversationId,
  selectedCustomerId,
  setSelectedCustomerId,
  openCount,
  mineCount,
  unassignedCount,
  aiHandlingCount,
  resolvedCount,
  allCount,
  inboxLoading,
  threadLoading,
  dataError,
  customerPanelOpen,
  setCustomerPanelOpen,
  composerText,
  setComposerText,
  sendMessage,
  sendAttachment,
  closeConversation,
  onTransferred,
  claimConversation,
  isClaiming,
  claimError,
  feedback,
  agentPoints,
  onLogout,
  presence,
  push,
  organizationName,
  apps,
  sendError,
  isSending,
}: {
  unreadCounts: Record<string, number>;
  section: string;
  mobileThread: boolean;
  setMobileThread: (open: boolean) => void;
  agent: Agent;
  conversations: Conversation[];
  selected: Conversation | null;
  messages: Message[];
  selectedConversationId: string | null;
  setSelectedConversationId: (id: string) => void;
  selectedCustomerId: string | null;
  setSelectedCustomerId: (id: string) => void;
  openCount: number;
  mineCount: number;
  unassignedCount: number;
  aiHandlingCount: number;
  resolvedCount: number;
  allCount: number;
  inboxLoading: boolean;
  threadLoading: boolean;
  dataError: string | null;
  customerPanelOpen: boolean;
  setCustomerPanelOpen: (open: boolean) => void;
  composerText: string;
  setComposerText: (text: string) => void;
  sendMessage: (internal?: boolean, overrideText?: string) => Promise<void>;
  sendAttachment: (file: File) => Promise<void>;
  closeConversation: () => Promise<void>;
  onTransferred: (conversation: Conversation) => void;
  claimConversation: () => Promise<void>;
  isClaiming: boolean;
  claimError: string | null;
  feedback: ConversationFeedback | null;
  agentPoints: number;
  onLogout: () => Promise<void>;
  presence: AgentPresence;
  push: ReturnType<typeof useAgentPush>;
  organizationName: string;
  apps: AuthorizedApp[];
  sendError: string | null;
  isSending: boolean;
}) {
  const canControl = !!selected && (agent.role === 'admin' || selected.assigned_agent_id === agent.id);
  const canReply = selected?.handler === 'human_agent' && selected.assigned_agent_id === agent.id && selected.status !== 'resolved';
  const [mobileDetails, setMobileDetails] = useState(false);
  useEffect(() => { if (!mobileThread) setMobileDetails(false); }, [mobileThread]);
  const [search, setSearch] = useState('');
  const [mobileMenu, setMobileMenu] = useState(false);
  const activityOrder = (a: Conversation,b: Conversation) => mobile ? Date.parse(b.latestMessage?.created_at || b.updated_at)-Date.parse(a.latestMessage?.created_at || a.updated_at) : inboxPriority(a,b);
  const [filter, setFilter] = useState('open');
  const [mobile, setMobile] = useState(() => matchMedia('(max-width: 760px)').matches);
  useEffect(() => { const query = matchMedia('(max-width: 760px)'); const update = () => setMobile(query.matches); query.addEventListener('change', update); return () => query.removeEventListener('change', update); }, []);
  const [moreOpen, setMoreOpen] = useState(false);
  const [internalNote, setInternalNote] = useState(false);
  const [inboxWidth, setInboxWidth] = useState<number>(() => {
    const saved = Number(window.localStorage.getItem('jai:inbox-width'));
    return Number.isFinite(saved) && saved >= 250 && saved <= 520 ? saved : 340;
  });
  const [customerPanelWidth, setCustomerPanelWidth] = useState<number>(() => {
    const saved = Number(window.localStorage.getItem('jai:customer-panel-width'));
    return Number.isFinite(saved) && saved >= 240 && saved <= 480 ? saved : 304;
  });
  const [resizingColumn, setResizingColumn] = useState<'inbox' | 'customer' | null>(null);
  const startColumnResize = (target: 'inbox' | 'customer', startX: number) => {
    if (mobile) return;
    const initialWidth = target === 'inbox' ? inboxWidth : customerPanelWidth;
    setResizingColumn(target);
    const onMove = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      if (target === 'inbox') {
        const next = Math.min(520, Math.max(250, initialWidth + delta));
        setInboxWidth(next);
        window.localStorage.setItem('jai:inbox-width', String(next));
      } else {
        const next = Math.min(480, Math.max(240, initialWidth - delta));
        setCustomerPanelWidth(next);
        window.localStorage.setItem('jai:customer-panel-width', String(next));
      }
    };
    const onUp = () => {
      setResizingColumn(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30000); return () => window.clearInterval(timer); }, []);
  const threadRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  useEffect(() => () => { mediaStreamRef.current?.getTracks().forEach((t) => t.stop()); }, []);
  const toggleVoiceRecording = async () => {
    if (recordingVoice && mediaRecorderRef.current) {
      mediaRecorderRef.current.stop();
      setRecordingVoice(false);
      return;
    }
    if (isSending || !canReply) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunksRef.current.push(e.data); };
      recorder.onstop = () => {
        mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        mediaRecorderRef.current = null;
        const type = recorder.mimeType || 'audio/webm';
        const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
        const blob = new Blob(audioChunksRef.current, { type });
        if (blob.size > 0) {
          void sendAttachment(new File([blob], `agent-voice-${Date.now()}.${ext}`, { type }));
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecordingVoice(true);
    } catch {
      /* Microphone permission denied or unavailable */
    }
  };
  const customerName = selected?.customer?.display_name || 'Unknown customer';
  const customerInitials = initialsFor(selected?.customer?.display_name);
  const customerGroups = Array.from(
    conversations.filter((item) => {
      const matchesSearch = !search || `${item.customer?.display_name || ''} ${item.app?.name || ''} ${item.latestMessage?.content || ''}`.toLowerCase().includes(search.toLowerCase());
      if (!matchesSearch) return false;
      if (filter === 'all') return true;
      if (filter === 'resolved') return item.status === 'resolved';
      if (!inInbox(item)) return false;
      if (filter === 'open') return true;
      if (filter === 'mine') return item.assigned_agent_id === agent.id;
      if (filter === 'unassigned') return item.assigned_agent_id === null && item.handler !== 'automation';
      return isAiHandling(item);
    }).reduce((groups, conversation) => {
      const existing = groups.get(conversation.customer_id);
      if (existing) existing.openConversations.push(conversation);
      else groups.set(conversation.customer_id, { customerId: conversation.customer_id, customer: conversation.customer, openConversations: [conversation], latestConversation: conversation });
      return groups;
    }, new Map<string, CustomerInboxGroup>()),
  ).map(([, group]) => {
    group.openConversations.sort(activityOrder);
    group.latestConversation = group.openConversations[0];
    return group;
  }).sort((left, right) => activityOrder(left.latestConversation, right.latestConversation));
  const selectedCustomerConversations = selectedCustomerId
    ? conversations.filter((conversation) => conversation.customer_id === selectedCustomerId).sort((left, right) => Date.parse(right.latestMessage?.created_at || right.updated_at) - Date.parse(left.latestMessage?.created_at || left.updated_at))
    : [];
  const selectConversation = (conversation: Conversation) => {
    setSelectedCustomerId(conversation.customer_id);
    setSelectedConversationId(conversation.id);
    if (mobile) mobileConversationRoute(conversation.id);
    setMobileThread(true); setMobileDetails(false);
  };

  useEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [messages, threadLoading]);

  const customerSummaries: CustomerSummaryItem[] = [];
  const customerSummaryMap = new Map<string, CustomerSummaryItem>();
  for (const item of [...conversations].sort((a, b) => Date.parse(b.latestMessage?.created_at || b.updated_at) - Date.parse(a.latestMessage?.created_at || a.updated_at))) {
    const existing = customerSummaryMap.get(item.customer_id);
    const appName = item.app?.name || 'Unknown app';
    const activityAt = item.latestMessage?.created_at || item.updated_at;
    if (!existing) {
      const entry: CustomerSummaryItem = {
        customerId: item.customer_id,
        name: item.customer?.display_name || 'Unknown customer',
        email: item.customer?.email ?? null,
        phone: item.customer?.phone ?? null,
        apps: [appName],
        totalConversations: 1,
        openConversations: inInbox(item) ? 1 : 0,
        latestConversationId: item.id,
        lastActiveAt: activityAt,
      };
      customerSummaryMap.set(item.customer_id, entry);
      customerSummaries.push(entry);
    } else {
      existing.totalConversations += 1;
      if (inInbox(item)) existing.openConversations += 1;
      if (!existing.apps.includes(appName)) existing.apps.push(appName);
    }
  }

  return <div className={`dashboard${mobileThread ? ' mobile-thread-open' : ''}`}>
    <header className="mobile-bar"><strong>JAI</strong><button className="mobile-menu-button" aria-label="Account and navigation" aria-expanded={mobileMenu} onClick={() => setMobileMenu(!mobileMenu)}>&#8943;</button>{mobileMenu && <nav aria-label="Mobile navigation"><a href="#inbox" onClick={() => { setMobileThread(false); setMobileMenu(false); }}>Inbox</a><a href="#customers" onClick={() => setMobileMenu(false)}>Customers</a><a href="#team" onClick={() => setMobileMenu(false)}>Team</a><a href="#settings" onClick={() => setMobileMenu(false)}>Settings</a><a href="#apps" onClick={() => setMobileMenu(false)}>Apps</a><button type="button" onClick={() => void onLogout()}>Log out</button></nav>}</header>
    <aside className="sidebar" aria-label="JAI sidebar">
      <div className="wordmark" aria-label="JAI"><svg viewBox="0 0 76 44" aria-hidden="true"><path d="M20 9v23c0 6-3 9-9 9-4 0-7-2-9-5l4-4c1 2 3 3 5 3 3 0 4-1 4-4V9Z" /><path d="M27 40 44 9l17 31h-7L44 21 34 40Z" /><path d="M66 14h6v26h-6Z" /><circle className="wordmark-dot" cx="69" cy="6" r="4" /></svg></div>
      <nav className="navigation" aria-label="Main navigation">
        <a className="nav-item" href="#inbox" aria-current={section === 'inbox' ? 'page' : undefined}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5 9 9 0 0 1-4-.9L3 21l1.9-5.5a9 9 0 0 1-.9-4A8.5 8.5 0 0 1 12.5 3h.5a8.5 8.5 0 0 1 8 8v.5Z" /></svg><span>Inbox</span></a>
        <a className="nav-item" href="#customers" aria-current={section === 'customers' ? 'page' : undefined}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="7" r="4" /><path d="M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2" /></svg><span>Customers</span></a>
        <a className="nav-item" href="#team" aria-current={section === 'team' ? 'page' : undefined}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="7" r="3.5" /><path d="M2 21v-2a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v2M16 3.5a3.5 3.5 0 0 1 0 7M22 21v-2a6 6 0 0 0-4-5.65" /></svg><span>Team</span></a>
        <a className="nav-item" href="#settings" aria-current={section === 'settings' ? 'page' : undefined}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 3-.6 2.3-1.6.9-2.3-.6-2.5 4.3 1.7 1.7v1.8l-1.7 1.7L5 19.4l2.3-.6 1.6.9.6 2.3h5l.6-2.3 1.6-.9 2.3.6 2.5-4.3-1.7-1.7v-1.8l1.7-1.7L19 5.6l-2.3.6-1.6-.9L14.5 3Z" /><circle cx="12" cy="12.5" r="3.3" /></svg><span>Settings</span></a>
        <a className="nav-item" href="#apps" aria-current={section === 'apps' ? 'page' : undefined}><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></svg><span>Apps</span></a>
      </nav>
      <div className="agent-profile" aria-label="Agent profile"><div className="agent-avatar" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4" /><path d="M4 22v-2a8 8 0 0 1 16 0v2" /></svg><span className="status-dot" style={{ background: presence === 'online' ? '#2dd4bf' : presence === 'away' ? '#fbbf24' : '#6b7280' }} /></div><span className="agent-name">{agent.name}</span><span className="agent-status">{presence === 'online' ? 'Online' : presence === 'away' ? 'Away' : 'Offline'}</span><span className="agent-points">{agentPoints} points</span><button type="button" className="agent-logout-btn" onClick={() => void onLogout()}>Log out</button></div>
    </aside>
    <main className="content" aria-label={section} id={section} tabIndex={-1}>
      {section === 'apps' && <AppsPage organizationId={agent.organization_id} isAdmin={agent.role === 'admin'} />}
      {section === 'team' && <TeamPage organizationId={agent.organization_id} isAdmin={agent.role === 'admin'} />}
      {section === 'customers' && <CustomersPage customers={customerSummaries} loading={inboxLoading} error={dataError} onOpenConversation={(conversationId) => { const target = conversations.find(c => c.id === conversationId); if (target) selectConversation(target); window.location.hash = '#inbox'; }} />}
      {section === 'settings' && <SettingsPage agent={agent} organizationName={organizationName} apps={apps} presence={presence} agentPoints={agentPoints} push={push} onLogout={onLogout} />}
      {section === 'inbox' && <><section className="inbox-panel" aria-labelledby="inbox-title" style={mobile ? undefined : { width: inboxWidth, flex: `0 0 ${inboxWidth}px` }}>
        <header className="inbox-header"><h1 id="inbox-title">Inbox</h1><p>Conversations</p></header>
        <div className="inbox-controls">
          <label className="conversation-search"><span className="sr-only">Search conversations</span><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg><input type="search" placeholder="Search conversations" value={search} onChange={event => setSearch(event.target.value)} /></label>
          <div className="conversation-filter-wrap">
            <select className="conversation-filter-select" aria-label="Filter conversations" value={filter} onChange={(event) => setFilter(event.target.value)}>
              <option value="open">Open ({openCount})</option>
              <option value="mine">Mine ({mineCount})</option>
              <option value="unassigned">Unassigned ({unassignedCount})</option>
              <option value="ai">AI Handling ({aiHandlingCount})</option>
              <option value="resolved">Resolved ({resolvedCount})</option>
              <option value="all">All Conversations ({allCount})</option>
            </select>
          </div>
        </div>
        <div className="conversation-list" aria-label="Authorized conversations">
          {inboxLoading && <p className="data-state">Loading conversations...</p>}{!inboxLoading && dataError && <p className="data-state data-error">{dataError}</p>}{!inboxLoading && !dataError && !customerGroups.length && <p className="data-state">{filter === 'resolved' ? 'No resolved conversations yet.' : filter === 'all' ? 'No conversations yet.' : 'No open conversations yet.'}</p>}
          {customerGroups.map((group) => { const conversation = group.latestConversation; const name = group.customer?.display_name || 'Unknown customer'; const unread = group.openConversations.reduce((sum,item) => sum+(unreadCounts[item.id] || 0),0); return <button className={`conversation${unread ? ' has-unread' : ''}${group.customerId === selectedCustomerId ? ' is-selected' : ''}`} key={group.customerId} onClick={() => selectConversation(conversation)}><div className={`conversation-avatar ${toneFor(group.customerId)}`} aria-hidden="true">{initialsFor(name)}</div><div className="conversation-copy"><div className="conversation-meta"><h2>{name}</h2><time>{formatTime(conversation.latestMessage?.created_at || conversation.updated_at)}</time></div><p>{mobile ? conversation.latestMessage?.content || 'No messages yet.' : isWaiting(conversation) ? `Waiting for agent \u00b7 ${waitingTime(conversation, now)}` : conversation.handler === 'human_agent' ? conversationLabel(conversation, agent) : conversation.latestMessage?.content || 'No messages yet.'}</p><small>{conversation.app?.name || 'Unknown app'}{mobile ? ` \u00b7 ${conversationLabel(conversation, agent)}` : ''}{group.openConversations.length > 1 ? ` · ${group.openConversations.length} open` : ''}</small></div>{unread > 0 && <span className="unread-count" aria-label={`${unread} unread customer messages`}>{unread}</span>}</button>; })}
        </div>
      </section><div className={`column-resizer${resizingColumn === 'inbox' ? ' is-resizing' : ''}`} role="separator" aria-orientation="vertical" aria-label="Resize inbox panel" onPointerDown={(event) => { event.preventDefault(); startColumnResize('inbox', event.clientX); }} /></>}
      {section === 'inbox' && selected && <section className="workspace" aria-label={`${customerName} conversation`}>
        <header className="workspace-header"><button className="mobile-back" type="button" onClick={() => { setMobileDetails(false); mobileInboxBack(); }} aria-label="Back to Inbox"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg><span>Inbox</span></button><div className="workspace-person"><div className="workspace-avatar">{customerInitials}<span /></div><div><h1>{customerName}</h1><p>Customer <span>&bull;</span> {selected.app?.name || 'Unknown app'}{mobile && <> &middot; {conversationLabel(selected, agent)}</>}</p></div></div><div className="workspace-actions">{(selected.handler === 'human_queue' || selected.handler === 'automation') && selected.status !== 'resolved' && selected.assigned_agent_id === null && <button className="assign-button is-claim" type="button" disabled={isClaiming} onClick={() => void claimConversation()}>{isClaiming ? 'Claiming...' : 'Claim'}</button>}<span className="status-control">{conversationLabel(selected, agent)}</span>{!mobile && agent.role === 'admin' && selected.status === 'open' && selected.handler === 'human_queue' && selected.assigned_agent_id === null && <div className="assign-wrap"><TransferControl key={selected.id} assign conversation={selected} onTransferred={onTransferred} /></div>}{!mobile && <button type="button" className={`context-open${customerPanelOpen ? ' is-active' : ''}`} aria-label="Toggle customer details" aria-pressed={customerPanelOpen} title="Customer details" onClick={() => setCustomerPanelOpen(!customerPanelOpen)}><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></svg></button>}<div className="overflow-wrap"><button className="overflow-button" onClick={() => setMoreOpen((open) => !open)} aria-label="More options"><span /><span /><span /></button>{moreOpen && <div className="more-menu" role="menu">{mobile && <><button type="button" onClick={() => { setMobileDetails(true); setMoreOpen(false); }}>Details</button>{agent.role === 'admin' && selected.status === 'open' && selected.handler === 'human_queue' && selected.assigned_agent_id === null && <div className="assign-wrap"><TransferControl key={selected.id} assign conversation={selected} onTransferred={onTransferred} /></div>}</>}{canControl && selected.handler === 'human_agent' && selected.status === 'open' && <TransferControl key={`${selected.id}:${selected.assigned_agent_id}`} conversation={selected} onTransferred={onTransferred} />}<button onClick={() => { setInternalNote((note) => !note); setMoreOpen(false); }}>Add internal note</button>{canControl && <button disabled={selected.status === 'resolved'} onClick={() => { void closeConversation(); setMoreOpen(false); }}>Resolve</button>}</div>}</div></div></header>
        <div className="thread" ref={threadRef}>{claimError && <p className="data-state data-error" role="alert">{claimError}</p>}{threadLoading && <p className="data-state">Loading messages...</p>}{!threadLoading && !messages.length && <p className="data-state">No messages in this conversation.</p>}{messages.map((message) => { const isCustomer = message.sender_type === 'customer';
          const joined = message.sender_type === 'automation' && message.message_type === 'text' && /^.+ joined the conversation$/.test(message.content || '');
          if (mobile && (joined || message.sender_type === 'system' || message.message_type === 'system')) return <div className="mobile-system-event" key={message.id}>{joined ? message.content?.replace(/ joined the conversation$/, ' joined') : message.content || 'System event'} &middot; <time>{formatTime(message.created_at)}</time></div>;
          return <div className={`message ${message.message_type === 'internal_note' ? 'internal-note-message' : isCustomer ? 'customer-message' : 'agent-message'}`} key={message.id}>{message.message_type === 'internal_note' && <span className="internal-note-label">Internal note</span>}{message.attachment_url ? renderDashboardAttachment(message.attachment_url, message.content) : <p>{renderMessageText(message.content || (message.message_type === 'attachment' ? 'Attachment' : 'System message'))}</p>}{message.attachment_url && message.content && message.content !== 'Attachment' && message.content !== attachmentFileName(message.attachment_url, message.content) && <p style={{ marginTop: 6 }}>{renderMessageText(message.content)}</p>}<div className="message-footer"><time>{formatTime(message.created_at)}</time>{!isCustomer && <span className="read-indicator" aria-label="Sent">&#10003;</span>}</div></div>; })}</div>
        <div className={internalNote ? 'composer-area is-internal-note' : 'composer-area'}>{canReply && !internalNote && <div className="composer-suggestions" role="group" aria-label="Quick replies">{buildAgentSuggestions(messages, selected, agent.name).map((suggestion) => <button key={suggestion} type="button" className="composer-suggestion-chip" disabled={isSending} onClick={() => void sendMessage(false, suggestion)}>{suggestion}</button>)}</div>}<div className="composer">{mobile && <button className="mobile-mode" type="button" aria-pressed={internalNote} onClick={() => setInternalNote(note => !note)} disabled={selected.status === 'resolved'}>{internalNote ? 'Internal note' : 'Reply'}</button>}<input ref={fileInputRef} type="file" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void sendAttachment(file); }} /><button type="button" className="attachment-button" aria-label="Attach file" title="Attach any file (docx, mp3, mp4, pdf, images...)" disabled={isSending || !canReply} onClick={() => fileInputRef.current?.click()}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m20.5 11.5-8.8 8.8a5 5 0 0 1-7.1-7.1l9.5-9.5a3.4 3.4 0 1 1 4.8 4.8l-9.5 9.5a1.7 1.7 0 1 1-2.4-2.4l8.8-8.8" /></svg></button><button type="button" className={`attachment-button${recordingVoice ? ' is-recording' : ''}`} aria-label={recordingVoice ? 'Stop recording voice note' : 'Record voice note'} title={recordingVoice ? 'Stop & send voice note' : 'Record voice note'} disabled={isSending || !canReply} onClick={() => void toggleVoiceRecording()}><svg viewBox="0 0 24 24" aria-hidden="true">{recordingVoice ? <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /> : <><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3" /></>}</svg></button><input aria-label={`Message ${customerName}`} placeholder={selected.status === 'resolved' ? 'Conversation closed' : internalNote ? 'Write an internal note...' : 'Write a message...'} value={composerText} onChange={(event) => { setComposerText(event.target.value); }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void sendMessage(internalNote); } }} disabled={isSending || !canReply} /><button className="send-button" aria-label="Send message" onClick={() => void sendMessage(internalNote)} disabled={isSending || !composerText.trim() || !canReply}>{isSending ? '...' : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m21 3-8.2 18-3.1-7-6.7-3.1Z" /><path d="m9.7 14 4.2-4.2" /></svg>}</button></div>{sendError && <p className="composer-error" role="alert">{sendError}</p>}<button className="note-toggle" onClick={() => setInternalNote((note) => !note)} disabled={selected.status === 'resolved'}><span>+</span> {internalNote ? 'Reply mode' : 'Internal note'}</button></div>
      </section>}
      {section === 'inbox' && !inboxLoading && !selected && <section className="workspace"><div className="data-state">Select an authorized conversation to view its thread.</div></section>}
      {section === 'inbox' && selected && (mobile ? mobileDetails : customerPanelOpen) && <>{!mobile && <div className={`column-resizer${resizingColumn === 'customer' ? ' is-resizing' : ''}`} role="separator" aria-orientation="vertical" aria-label="Resize customer panel" onPointerDown={(event) => { event.preventDefault(); startColumnResize('customer', event.clientX); }} />}<aside className="customer-panel" aria-label="Customer context" style={mobile ? undefined : { flex: `0 0 ${customerPanelWidth}px` }}><button className="customer-close" onClick={() => { if (mobile) setMobileDetails(false); else setCustomerPanelOpen(false); }} aria-label="Close customer panel">x</button><div className="customer-summary"><div className="customer-context-avatar">{customerInitials}</div><h2>{customerName}</h2>{selected.customer?.email && <a href={`mailto:${selected.customer.email}`}>{selected.customer.email}</a>}</div><dl className="customer-facts"><div><dt>Product</dt><dd>{selected.app?.name || 'Unknown app'}</dd></div><div><dt>Status</dt><dd>{conversationLabel(selected, agent)}</dd></div><div><dt>Created</dt><dd>{formatDate(selected.created_at)}</dd></div></dl><section className="recent-conversations"><h3>Conversations</h3>{selectedCustomerConversations.map((conversation) => <button className={`customer-conversation${conversation.id === selectedConversationId ? ' is-selected' : ''}`} key={conversation.id} onClick={() => selectConversation(conversation)}><strong>{conversation.latestMessage?.content || 'Conversation'}</strong><span>{conversationLabel(conversation, agent)} · {formatTime(conversation.latestMessage?.created_at || conversation.updated_at)}</span></button>)}</section>{feedback && <section className="customer-feedback"><h3>Support feedback</h3><div className="feedback-stars" aria-label={`${feedback.rating} out of 5 stars`}>{[1, 2, 3, 4, 5].map((star) => <span className={star <= feedback.rating ? 'is-selected' : ''} key={star}>★</span>)}</div>{feedback.review_text && <p>{feedback.review_text}</p>}</section>}<section className="customer-notes"><div><h3>Notes</h3><button aria-label="Add note" disabled>+</button></div><p>Customer notes are not available.</p></section></aside></>}
    </main>
  </div>;
}

function DashboardApp({ agentContext, onLogout, presence, push }: { agentContext: AgentContext; onLogout: () => Promise<void>; presence: AgentPresence; push: ReturnType<typeof useAgentPush> }) {
  const [section, setSection] = useState(getSection);
  const [mobileThread, setMobileThread] = useState(false);
  const [customerPanelOpen, setCustomerPanelOpen] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(() => {
    // Restore from URL first; fall back to localStorage persisted value
    const linkedId = new URLSearchParams(window.location.hash.split('?')[1] || '').get('conversation');
    if (linkedId && /^[0-9a-f-]{36}$/i.test(linkedId)) return linkedId;
    const stored = window.localStorage.getItem('jai:selected-conversation');
    return stored && /^[0-9a-f-]{36}$/i.test(stored) ? stored : null;
  });
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [threadMessages, setThreadMessages] = useState<Message[]>([]);
  const [conversationFeedback, setConversationFeedback] = useState<ConversationFeedback | null>(null);
  const [agentPoints, setAgentPoints] = useState(0);
  const [inboxLoading, setInboxLoading] = useState(true);
  const [threadLoading, setThreadLoading] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [composerText, setComposerText] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const claimingRef = useRef(false);
  const [claimError, setClaimError] = useState<{ conversationId: string; message: string } | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selectedConversationId) {
      window.localStorage.setItem('jai:selected-conversation', selectedConversationId);
      // Keep URL in sync so sharing/refresh both work
      const hash = window.location.hash.split('?')[0] || '#inbox';
      const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
      params.set('conversation', selectedConversationId);
      const newHash = `${hash}?${params.toString()}`;
      if (window.location.hash !== newHash) {
        window.history.replaceState({ jaiThread: true }, '', newHash);
      }
    } else {
      window.localStorage.removeItem('jai:selected-conversation');
    }
  }, [selectedConversationId]);

  useEffect(() => { const update = () => setSection(getSection()); window.addEventListener('hashchange', update); return () => window.removeEventListener('hashchange', update); }, []);
  const selectionRef = useRef(selectedConversationId);
  selectionRef.current = selectedConversationId;
  const notifications = useAgentNotifications(agentContext.agent.id, conversations);
  const unreadCounts = useAgentUnread(agentContext.agent.id, selectedConversationId,
    threadLoading ? [] : threadMessages.filter(m => m.conversation_id === selectedConversationId && m.sender_type === 'customer').map(m => m.id),
    section === 'inbox' && (!matchMedia('(max-width: 760px)').matches || mobileThread), conversations);

  const [linkError, setLinkError] = useState('');
  const [linkRequest, setLinkRequest] = useState(() => window.location.hash);
  useEffect(() => {
    const changed = () => {
      const id=new URLSearchParams(window.location.hash.split('?')[1] || '').get('conversation');
      if (matchMedia('(max-width: 760px)').matches && id && /^[0-9a-f-]{36}$/i.test(id) && !history.state?.jaiThread) {
        mobileConversationRoute(id); return;
      }
      setSection(getSection()); setLinkRequest(window.location.hash);
      if (!id) setMobileThread(false);
    };
    window.addEventListener('hashchange', changed);
    window.addEventListener('popstate', changed);
    changed();
    return () => { window.removeEventListener('hashchange', changed); window.removeEventListener('popstate', changed); };
  }, []);
  const handledLink = useRef('');
  const [inboxReady, setInboxReady] = useState(false);
  useEffect(() => {
    const id = new URLSearchParams(linkRequest.split('?')[1] || '').get('conversation');
    if (!id) { handledLink.current=''; setMobileThread(false); setLinkError(''); return; }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) { setLinkError('Conversation unavailable.'); return; }
    setSection('inbox');
    if (!inboxReady || handledLink.current === linkRequest) return;
    const target=conversations.find(item => item.id.toLowerCase() === id.toLowerCase());
    if (!target) { setLinkError('Conversation unavailable.'); return; }
    handledLink.current=linkRequest;
    setSelectedCustomerId(target.customer_id); setSelectedConversationId(target.id);
    setMobileThread(true); setLinkError('');
  }, [linkRequest, inboxReady, conversations]);
  const initializedInbox = useRef(false);
  const threadVersion = useRef(0);
  useInboxRealtime(agentContext.user.id, agentContext.apps.map(app => app.id), conversations.map(item => item.id), async current => {
    const selectedId = selectionRef.current;
    const version = ++threadVersion.current;
    try {
      const items = await loadConversations();
      if (!current()) return;
      setConversations(items); setDataError(null); setInboxLoading(false); setInboxReady(true);
      if (!initializedInbox.current) {
        initializedInbox.current = true;
        const linkedId = new URLSearchParams(window.location.hash.split('?')[1] || '').get('conversation');
        const restoredId = linkedId ?? selectionRef.current;
        if (restoredId) {
          // Try to sync the selectedCustomerId from conversations list
          const target = items.find(item => item.id === restoredId);
          if (target) {
            setSelectedConversationId(target.id);
            setSelectedCustomerId(target.customer_id);
          }
          return;
        }
        const initial = items.filter(inInbox).sort(inboxPriority)[0] ?? items[0] ?? null;
        setSelectedConversationId(initial?.id ?? null); setSelectedCustomerId(initial?.customer_id ?? null);
        return;
      }
      if (selectionRef.current !== selectedId) return;
      if (selectedId && !items.some(item => item.id === selectedId)) {
        setSelectedConversationId(null); setSelectedCustomerId(null); setThreadMessages([]); setConversationFeedback(null); setComposerText('');
        return;
      }
      if (selectedId) {
        const [messages, feedback] = await Promise.all([loadMessages(selectedId), loadFeedback(selectedId)]);
        if (!current() || selectionRef.current !== selectedId || threadVersion.current !== version) return;
        setThreadMessages(messages); setConversationFeedback(feedback);
      }
    } catch {
      if (current() && !initializedInbox.current) { setDataError('Unable to load conversations. Retrying automatically.'); setInboxLoading(false); }
    }
  });
  useEffect(() => {
    if (!selectedConversationId) { setThreadMessages([]); setConversationFeedback(null); return; }
    const version = ++threadVersion.current;
    let mounted = true; setThreadLoading(true); setDataError(null); setSendError(null); setComposerText('');
    void Promise.all([loadMessages(selectedConversationId), loadFeedback(selectedConversationId)]).then(([items, feedback]) => { if (mounted && version === threadVersion.current) { setThreadMessages(items); setConversationFeedback(feedback); } }).catch((error) => { if (mounted) setDataError(error instanceof Error ? error.message : 'Unable to load this conversation.'); }).finally(() => { if (mounted) setThreadLoading(false); });
    return () => { mounted = false; };
  }, [selectedConversationId]);

  useEffect(() => {
    let mounted = true;
    void loadAgentPoints(agentContext.agent.id).then((points) => { if (mounted) setAgentPoints(points); }).catch(() => undefined);
    return () => { mounted = false; };
  }, [agentContext.agent.id]);

  useEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [threadMessages, threadLoading]);

  const sendMessage = async (internal = false, overrideText?: string) => {
    const content = (overrideText ?? composerText).trim();
    if (!content || !selectedConversationId || isSending || !supabase) return;
    if (selected?.status === 'resolved' || selected?.handler !== 'human_agent' || selected?.assigned_agent_id !== agentContext.agent.id) {
      setSendError('This conversation is closed.');
      return;
    }
    setIsSending(true);
    setSendError(null);
    const { data: insertedMessage, error } = await supabase.from('messages').insert({
      conversation_id: selectedConversationId,
      sender_type: 'human_agent',
      sender_id: agentContext.agent.id,
      message_type: internal ? 'internal_note' : 'text',
      content,
    }).select('id, conversation_id, sender_type, sender_id, message_type, status, content, attachment_url, created_at').single();
    if (error || !insertedMessage) {
      setSendError('Unable to send your reply. Please try again.');
      setIsSending(false);
      return;
    }
    const message = insertedMessage as Message;
    ++threadVersion.current;
    setThreadMessages((messages) => messages.some(item => item.id === message.id) ? messages : [...messages, message]);
    setConversations((items) => items.map((conversation) => conversation.id === selectedConversationId
      ? { ...conversation, latestMessage: message, updated_at: message.created_at }
      : conversation));
    if (overrideText === undefined) setComposerText('');
    setIsSending(false);
  };

  const sendAttachment = async (file: File) => {
    if (!selectedConversationId || !selected || isSending || !supabase) return;
    if (selected.status === 'resolved' || selected.handler !== 'human_agent' || selected.assigned_agent_id !== agentContext.agent.id) {
      setSendError('This conversation is closed.');
      return;
    }
    if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
      setSendError('Attachment must be under 50 MB.');
      return;
    }
    setIsSending(true);
    setSendError(null);
    try {
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120) || 'file';
      const objectPath = `${selected.app_id}/${selected.customer_id}/${crypto.randomUUID()}-${safeName}`;
      const { error: uploadError } = await supabase.storage
        .from('conversation-attachments')
        .upload(objectPath, file, { contentType: file.type || 'application/octet-stream' });
      if (uploadError) throw uploadError;
      const { data: urlData } = supabase.storage
        .from('conversation-attachments')
        .getPublicUrl(objectPath);
      const { data: insertedMessage, error: insertError } = await supabase.from('messages').insert({
        conversation_id: selectedConversationId,
        sender_type: 'human_agent',
        sender_id: agentContext.agent.id,
        message_type: 'attachment',
        content: composerText.trim() || file.name,
        attachment_url: urlData.publicUrl,
      }).select('id, conversation_id, sender_type, sender_id, message_type, status, content, attachment_url, created_at').single();
      if (insertError || !insertedMessage) throw insertError ?? new Error('Insert failed');
      const message = insertedMessage as Message;
      ++threadVersion.current;
      setThreadMessages((messages) => messages.some(item => item.id === message.id) ? messages : [...messages, message]);
      setConversations((items) => items.map((conversation) => conversation.id === selectedConversationId
        ? { ...conversation, latestMessage: message, updated_at: message.created_at }
        : conversation));
      setComposerText('');
    } catch {
      setSendError('Unable to upload attachment. Please try again.');
    } finally {
      setIsSending(false);
    }
  };

  const claimConversation = async () => {
    if (!supabase || !selected || claimingRef.current || (selected.handler !== 'human_queue' && selected.handler !== 'automation')
      || selected.status === 'resolved' || selected.assigned_agent_id !== null) return;
    const conversationId = selected.id;
    claimingRef.current = true;
    setIsClaiming(true);
    setClaimError(null);
    try {
      const { data, error } = await supabase.rpc('claim_conversation', { p_conversation_id: conversationId });
      if (error || !data) throw new Error('Claim failed');
      const claimed = data as Conversation;
      const introText = `Hi! My name is ${agentContext.agent.name}, and I'm taking over from here to help you.`;
      const { data: introMessage } = await supabase.from('messages').insert({
        conversation_id: conversationId,
        sender_type: 'human_agent',
        sender_id: agentContext.agent.id,
        message_type: 'text',
        content: introText,
      }).select('id, conversation_id, sender_type, sender_id, message_type, status, content, attachment_url, created_at').single();
      setConversations((items) => items.map((conversation) => conversation.id === conversationId
        ? {
            ...conversation,
            handler: claimed.handler,
            assigned_agent_id: claimed.assigned_agent_id,
            ...(introMessage ? { latestMessage: introMessage as Message, updated_at: (introMessage as Message).created_at } : {}),
          }
        : conversation));
      if (introMessage) {
        const msg = introMessage as Message;
        setThreadMessages((messages) => messages.some((item) => item.id === msg.id) ? messages : [...messages, msg]);
      }
    } catch {
      setClaimError({ conversationId, message: 'Unable to claim this conversation. It may already have been claimed or closed.' });
    } finally {
      try {
        setConversations(await loadConversations());
      } catch {
        setClaimError((current) => ({ conversationId, message: `${current?.conversationId === conversationId ? current.message + ' ' : ''}Unable to refresh conversation state. Please reload before retrying.` }));
      } finally {
        claimingRef.current = false;
        setIsClaiming(false);
      }
    }
  };

  const lifecycleBusy = useRef(false);
  const closeConversation = async () => {
    if (!selected || !supabase || selected.status === 'resolved' || lifecycleBusy.current) return;
    const conversationId = selected.id;
    lifecycleBusy.current = true; setSendError(null);
    try {
      const { data, error } = await supabase.rpc('resolve_conversation', {
        p_conversation_id: conversationId, p_expected_agent_id: selected.assigned_agent_id,
      });
      if (error || !data || data.id !== conversationId || data.status !== 'resolved') throw new Error();
      setConversations(items => items.map(item => item.id === conversationId ? { ...item, ...data } : item));
    } catch { setSendError('Unable to resolve. Refresh the conversation and try again.'); }
    finally { lifecycleBusy.current = false; }
  };

  const selected = conversations.find((conversation) => conversation.id === selectedConversationId) as Conversation;
  const openCount = conversations.filter(inInbox).length;
  const mineCount = conversations.filter((conversation) => inInbox(conversation) && conversation.assigned_agent_id === agentContext.agent.id).length;
  const unassignedCount = conversations.filter((conversation) => inInbox(conversation) && conversation.assigned_agent_id === null && conversation.handler !== 'automation').length;
  const aiHandlingCount = conversations.filter(isAiHandling).length;
  const resolvedCount = conversations.filter((conversation) => conversation.status === 'resolved').length;
  const allCount = conversations.length;
  const customerName = selected?.customer?.display_name || 'Unknown customer';
  const customerInitials = initialsFor(selected?.customer?.display_name);

  return <>
    {(notifications.notices.length > 0 || notifications.ringing || linkError) && <aside aria-live="polite" className={`notification-toast${notifications.ringing ? ' is-ringing' : ''}`}>
      {notifications.ringing && notifications.notices.length === 0 && <div className="notification-toast-row"><div><strong>Incoming Handover</strong><p>A customer is waiting for a human agent.</p></div><button type="button" className="notification-toast-dismiss" onClick={() => notifications.silenceAll()}>Silence</button></div>}
      {notifications.notices.map(notice => <div key={notice.id} className="notification-toast-row"><button type="button" onClick={() => notifications.open(notice)} className="notification-toast-open"><strong>{notice.title} &middot; {notice.app_name}</strong>{notice.body && <p>{notice.body}</p>}</button><button type="button" className="notification-toast-dismiss" onClick={() => notifications.dismiss(notice.id)} aria-label="Dismiss notification">&times;</button></div>)}
      {linkError && <p>{linkError}<button type="button" onClick={() => setLinkError('')}>Dismiss</button></p>}
    </aside>}
    <ApprovedDashboardPresentation
    unreadCounts={unreadCounts}
    section={section}
    mobileThread={mobileThread}
    setMobileThread={setMobileThread}
    agent={agentContext.agent}
    conversations={conversations}
    selected={selected}
    messages={threadMessages}
    selectedConversationId={selectedConversationId}
    setSelectedConversationId={setSelectedConversationId}
    selectedCustomerId={selectedCustomerId}
    setSelectedCustomerId={setSelectedCustomerId}
    openCount={openCount}
    mineCount={mineCount}
    unassignedCount={unassignedCount}
    aiHandlingCount={aiHandlingCount}
    resolvedCount={resolvedCount}
    allCount={allCount}
    inboxLoading={inboxLoading}
    threadLoading={threadLoading}
    dataError={dataError}
    customerPanelOpen={customerPanelOpen}
    setCustomerPanelOpen={setCustomerPanelOpen}
    composerText={composerText}
    setComposerText={setComposerText}
    sendMessage={sendMessage}
    sendAttachment={sendAttachment}
    onTransferred={conversation => {
      setConversations(items => items.map(item => item.id === conversation.id ? conversation : item));
      setComposerText('');
    }}
    closeConversation={closeConversation}
    claimConversation={claimConversation}
    isClaiming={isClaiming}
    claimError={claimError?.conversationId === selectedConversationId ? claimError.message : null}
    feedback={conversationFeedback}
    agentPoints={agentPoints}
    onLogout={onLogout}
    presence={presence}
    push={push}
    organizationName={agentContext.organization.name}
    apps={agentContext.apps}
    sendError={sendError}
    isSending={isSending}
  /></>;

  return <div className="dashboard">
    <aside className="sidebar" aria-label="JAI sidebar"><div className="wordmark" aria-label="JAI"><svg viewBox="0 0 76 44" aria-hidden="true"><path d="M20 9v23c0 6-3 9-9 9-4 0-7-2-9-5l4-4c1 2 3 3 5 3 3 0 4-1 4-4V9Z" /><path d="M27 40 44 9l17 31h-7L44 21 34 40Z" /><path d="M66 14h6v26h-6Z" /><circle className="wordmark-dot" cx="69" cy="6" r="4" /></svg></div><nav className="navigation" aria-label="Main navigation"><a className="nav-item" href="#inbox" aria-current={section === 'inbox' ? 'page' : undefined}>Inbox</a><a className="nav-item" href="#customers" aria-current={section === 'customers' ? 'page' : undefined}>Customers</a><a className="nav-item" href="#team" aria-current={section === 'team' ? 'page' : undefined}>Team</a><a className="nav-item" href="#settings" aria-current={section === 'settings' ? 'page' : undefined}>Settings</a></nav><div className="agent-profile"><div className="agent-avatar" aria-hidden="true">{initialsFor(agentContext.agent.name)}</div><span className="agent-name">{agentContext.agent.name}</span><span className="agent-status">{agentContext.agent.status}</span></div></aside>
    <main className="content" aria-label={section} id={section} tabIndex={-1}>
      {section === 'inbox' && <section className="inbox-panel" aria-labelledby="inbox-title"><header className="inbox-header"><h1 id="inbox-title">Inbox</h1><p>Conversations</p></header><label className="conversation-search"><span className="sr-only">Search conversations</span><input type="search" placeholder="Search conversations" /></label><div className="conversation-tabs" role="tablist" aria-label="Conversation filters"><button className="conversation-tab is-active" role="tab" aria-selected="true">Open <span>{openCount}</span></button><button className="conversation-tab" role="tab" aria-selected="false">Mine <span>{mineCount}</span></button><button className="conversation-tab" role="tab" aria-selected="false">Unassigned <span>{unassignedCount}</span></button></div><div className="conversation-list" aria-label="Authorized conversations">{inboxLoading && <p className="data-state">Loading conversations...</p>}{!inboxLoading && dataError && <p className="data-state data-error">{dataError}</p>}{!inboxLoading && !dataError && !conversations.length && <p className="data-state">No authorized conversations yet.</p>}{conversations.map((conversation) => { const name = conversation.customer?.display_name || 'Unknown customer'; return <button className={`conversation${conversation.id === selectedConversationId ? ' is-selected' : ''}`} key={conversation.id} onClick={() => setSelectedConversationId(conversation.id)}><div className={`conversation-avatar ${toneFor(conversation.id)}`} aria-hidden="true">{initialsFor(name)}</div><div className="conversation-copy"><div className="conversation-meta"><h2>{name}</h2><time>{formatTime(conversation.latestMessage?.created_at || conversation.updated_at)}</time></div><p>{conversation.latestMessage?.content || 'No messages yet.'}</p><small>{conversation.app?.name || 'Unknown app'}</small></div></button>; })}</div></section>}
      {section === 'inbox' && selected && <section className="workspace" aria-label={`${customerName} conversation`}><header className="workspace-header"><div className="workspace-person"><div className="workspace-avatar">{customerInitials}</div><div><h1>{customerName}</h1><p>Customer <span>&bull;</span> {selected.app?.name || 'Unknown app'}</p></div></div><div className="workspace-actions"><span className="status-control">{selected.status}</span><button className="assign-button" disabled>Assign</button></div></header><div className="thread" ref={threadRef}>{threadLoading && <p className="data-state">Loading messages...</p>}{!threadLoading && !threadMessages.length && <p className="data-state">No messages in this conversation.</p>}{threadMessages.map((message) => { const isCustomer = message.sender_type === 'customer'; return <div className={`message ${isCustomer ? 'customer-message' : 'agent-message'}`} key={message.id}><p>{message.content || (message.message_type === 'attachment' ? 'Attachment' : 'System message')}</p><time>{formatTime(message.created_at)}</time></div>; })}</div><div className="composer-area"><div className="composer"><input aria-label={`Message ${customerName}`} placeholder="Write a reply..." value={composerText} onChange={(event) => { setComposerText(event.target.value); setSendError(null); }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void sendMessage(); } }} disabled={isSending} /><button className="send-button" aria-label="Send reply" onClick={() => void sendMessage()} disabled={isSending || !composerText.trim()}>{isSending ? '...' : 'Send'}</button></div>{sendError && <p className="composer-error" role="alert">{sendError}</p>}</div></section>}
      {section === 'inbox' && !inboxLoading && !selected && <section className="workspace"><div className="data-state">Select an authorized conversation to view its thread.</div></section>}
      {section === 'inbox' && selected && customerPanelOpen && <aside className="customer-panel" aria-label="Customer context"><button className="customer-close" onClick={() => setCustomerPanelOpen(false)} aria-label="Close customer panel">x</button><div className="customer-summary"><div className="customer-context-avatar">{customerInitials}</div><h2>{customerName}</h2>{selected.customer?.email && <a href={`mailto:${selected.customer?.email}`}>{selected.customer?.email}</a>}</div><dl className="customer-facts"><div><dt>Product</dt><dd>{selected.app?.name || 'Unknown app'}</dd></div><div><dt>Status</dt><dd>{selected.status}</dd></div><div><dt>Created</dt><dd>{formatDate(selected.created_at)}</dd></div></dl><section className="customer-notes"><h3>Notes</h3><p>Customer notes are not available.</p></section></aside>}
    </main>
  </div>;
}

function LoginScreen({ onSubmit, error, isSubmitting }: { onSubmit: (email: string, password: string) => Promise<void>; error: string | null; isSubmitting: boolean }) { const [email, setEmail] = useState(''); const [password, setPassword] = useState(''); return <main className="auth-screen"><form className="auth-card" onSubmit={(event) => { event.preventDefault(); void onSubmit(email, password); }}><div className="auth-mark">JAI</div><h1>Sign in to JAI</h1><p>Use your JAI human agent account.</p><label>Email<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label><label>Password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>{error && <div className="auth-error" role="alert">{error}</div>}<button type="submit" disabled={isSubmitting}>{isSubmitting ? 'Signing in...' : 'Sign in'}</button></form></main>; }
function AuthMessage({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) { return <main className="auth-screen"><section className="auth-card"><div className="auth-mark">JAI</div><h1>{children}</h1>{action}</section></main>; }

class AgentAccessDenied extends Error {}
class AgentSessionInvalid extends Error {}
function checkAgentAccessError(error: { code?: string } | null) {
  if (error?.code === 'PGRST301' || error?.code === 'PGRST303') throw new AgentSessionInvalid();
  if (error?.code === '42501') throw new AgentAccessDenied();
}

async function resolveAgentContext(user: User): Promise<AgentContext> { if (!supabase) throw new Error(supabaseConfigError ?? 'Supabase is not configured.'); const { data: agent, error: agentError } = await supabase.from('human_agents').select('id, auth_user_id, organization_id, name, email, role, status').eq('auth_user_id', user.id).maybeSingle(); checkAgentAccessError(agentError); if (agentError) throw new Error('Unable to resolve the JAI agent profile.'); if (!agent) throw new AgentAccessDenied('This account is authenticated but is not authorized as a JAI human agent.'); const [{ data: organization, error: organizationError }, { data: apps, error: appsError }, { data: appAccess, error: accessError }] = await Promise.all([supabase.from('organizations').select('id, name').eq('id', agent.organization_id).single(), supabase.from('apps').select('id, organization_id, name, slug, status').eq('organization_id', agent.organization_id).order('name'), supabase.from('agent_app_access').select('app_id').eq('agent_id', agent.id)]); checkAgentAccessError(organizationError); checkAgentAccessError(appsError); checkAgentAccessError(accessError); if (organizationError || appsError || accessError || !organization) throw new Error('Unable to load the JAI agent access context.'); return { user, agent, organization, apps: apps ?? [], appAccess: appAccess ?? [] }; }

export default function App() {
  const invitationId = new URLSearchParams(window.location.search).get('invitation');
  if (invitationId) return <AcceptInvitation invitationId={invitationId} />;
  return <AuthenticatedApp />;
}
function AuthenticatedApp() {
  const [authState, setAuthState] = useState<'checking' | 'signed-out' | 'authenticated' | 'unauthorized'>(supabase ? 'checking' : 'signed-out');
  const [agentContext, setAgentContext] = useState<AgentContext | null>(null);
  const [authError, setAuthError] = useState<string | null>(supabaseConfigError);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const sessionVersion = useRef(0);
  const establishedUserId = useRef<string | null>(null);
  const loggingOut = useRef(false);
  const [presenceAgentId, setPresenceAgentId] = useState<string>();
  const { presence, stopPresence } = useAgentPresence(presenceAgentId);
  const push = useAgentPush(presenceAgentId);
  useEffect(() => {
    if (!supabase) return;
    let mounted = true;
    const applySession = (user: User | null) => {
      const version = ++sessionVersion.current;
      const sameUser = !!user && establishedUserId.current === user.id;
      setAuthError(null);
      if (!user || loggingOut.current) {
        establishedUserId.current = null; setAgentContext(null);
        setPresenceAgentId(undefined); setAuthState('signed-out'); return;
      }
      if (!sameUser) {
        establishedUserId.current = null; setAgentContext(null);
        setPresenceAgentId(undefined); setAuthState('checking');
      }
      // Leave the Auth callback before starting authenticated database requests.
      void Promise.resolve().then(() => {
        if (!mounted || version !== sessionVersion.current) return null;
        return resolveAgentContext(user);
      }).then(context => {
        if (!mounted || version !== sessionVersion.current || !context) return;
        establishedUserId.current = user.id;
        setAgentContext(context); setPresenceAgentId(user.id); setAuthState('authenticated');
      }).catch(error => {
        if (!mounted || version !== sessionVersion.current) return;
        if (sameUser && !(error instanceof AgentAccessDenied) && !(error instanceof AgentSessionInvalid)) return;
        establishedUserId.current = null; setAgentContext(null);
        if (error instanceof AgentSessionInvalid) {
          setPresenceAgentId(undefined); setAuthError('Please sign in again.'); setAuthState('signed-out'); return;
        }
        setPresenceAgentId(undefined); setAuthError('Unable to load your authorized agent account.'); setAuthState('unauthorized');
      });
    };
    const initialVersion = sessionVersion.current;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (mounted) applySession(session?.user ?? null);
    });
    void supabase.auth.getSession().then(({ data, error }) => {
      if (!mounted || sessionVersion.current !== initialVersion) return;
      if (error) { setAuthError('Unable to load your session. Please sign in.'); setAuthState('signed-out'); }
      else applySession(data.session?.user ?? null);
    }).catch(() => {
      if (mounted && sessionVersion.current === initialVersion) {
        setAuthError('Unable to load your session. Please sign in.'); setAuthState('signed-out');
      }
    });
    return () => { mounted = false; ++sessionVersion.current; subscription.unsubscribe(); };
  }, []);
  const signIn = async (email: string, password: string) => {
    if (!supabase || loggingOut.current) return;
    setIsSubmitting(true); setAuthError(null);
    try {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) setAuthError('Unable to sign in. Check your credentials.');
    } catch { setAuthError('Unable to sign in. Please try again.'); }
    finally { setIsSubmitting(false); }
  };
  const signOut = async () => {
    if (!supabase || loggingOut.current) return;
    loggingOut.current = true;
    establishedUserId.current = null;
    ++sessionVersion.current;
    const presenceCleanup = Promise.allSettled([stopPresence(), push.cleanup()]);
    setPresenceAgentId(undefined);
    setAgentContext(null); setAuthError(null); setAuthState('signed-out'); setIsSubmitting(true);
    try {
      await Promise.race([presenceCleanup, new Promise<void>(resolve => setTimeout(resolve, 1500))]);
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) throw error;
    } catch {
      setAuthError('Log out could not be completed. Please retry.'); setAuthState('unauthorized');
    } finally { loggingOut.current = false; setIsSubmitting(false); }
  };
  if (authState === 'checking') return <AuthMessage>Checking your JAI session...</AuthMessage>;
  if (authState === 'signed-out') return <LoginScreen onSubmit={signIn} error={authError} isSubmitting={isSubmitting} />;
  if (authState === 'unauthorized') return <AuthMessage action={<button type="button" onClick={() => void signOut()}>Log out</button>}>{authError ?? 'This account is not authorized as a JAI human agent.'}</AuthMessage>;
  if (!agentContext) return <AuthMessage>Unable to load the JAI dashboard.</AuthMessage>;
  return <PwaOnboarding key={agentContext.user.id} push={push} onLogout={signOut}><DashboardApp key={agentContext.user.id} agentContext={agentContext} onLogout={signOut} presence={presence} push={push} /></PwaOnboarding>;
}
