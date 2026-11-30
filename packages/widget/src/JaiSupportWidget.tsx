import { useEffect, useRef, useState } from 'react';
import './styles.css';

export interface JaiSupportWidgetProps {
  appId: string;
  productName: string;
  verifiedSessionToken?: string;
  returnConversationId?: string;
  supabaseUrl?: string;
  className?: string;
}

type Message = {
  id: string;
  sender: 'customer' | 'support';
  text: string;
  attachmentUrl?: string;
  time: string;
  humanName?: string;
  systemEvent?: boolean;
  status?: 'sent' | 'delivered' | 'read';
};

type StoredSession = { sessionToken: string; expiresAt: string };
type ConversationSummary = {
  conversationId: string;
  status: 'open' | 'pending' | 'resolved';
  handler: 'automation' | 'human_queue' | 'human_agent' | null;
  createdAt: string;
  updatedAt: string;
  latestMessagePreview: string | null;
  latestMessageAt: string | null;
  feedbackRating: number | null;
  feedbackReview: string | null;
  feedbackSubmittedAt: string | null;
};
type CustomerIdentity = { name: string; email: string };
type ChatAction =
  | { action: 'start_conversation'; message: string; attachmentUrl?: string }
  | { action: 'send_message'; conversationId: string; message: string; attachmentUrl?: string }
  | { action: 'create_attachment_upload'; fileName: string; fileSize: number; contentType: string }
  | { action: 'get_messages'; conversationId: string }
  | { action: 'list_conversations' }
  | { action: 'identify_customer'; name: string | null; email: string | null }
  | { action: 'submit_feedback'; conversationId: string; rating: number; review: string | null };

const MAX_ATTACHMENT_BYTES = 52_428_800;

const URL_SPLIT_REGEX = /((?:https?:\/\/|www\.)[^\s<>"']+)/gi;

const buildUserSuggestions = (messages: Message[]): string[] => {
  const activeMessages = messages.filter((item) => !item.systemEvent);
  if (activeMessages.length === 0) {
    return [
      'Help with my account',
      'Billing & subscription',
      "Something isn't working",
      'Talk to a human',
    ];
  }

  const latest = activeMessages[activeMessages.length - 1];
  const latestSupport = [...activeMessages].reverse().find((item) => item.sender === 'support');
  const recentText = activeMessages
    .slice(-4)
    .map((item) => item.text)
    .join(' ');
  const supportText = latestSupport?.text ?? '';

  let candidates: string[];

  if (latest.sender === 'customer') {
    candidates = latest.attachmentUrl
      ? ['Here is what happens in that file', 'Please let me know once checked', 'Talk to a human']
      : ['Add more details', 'Attach a screenshot', 'Talk to a human'];
  } else if (
    latestSupport?.humanName &&
    /(taking over|joined|here to help|i'm .* from|looking into)/i.test(supportText) &&
    activeMessages.slice(-2).some((item) => item.id === latestSupport.id)
  ) {
    candidates = [
      `Hi ${latestSupport.humanName}! Thanks for jumping in`,
      "Here's the issue I'm facing",
      "I'll share a screenshot",
    ];
  } else if (/(screenshot|screen ?recording|attach|upload|share|send|detail|reproduce|what happened|error message|clarify)/i.test(supportText)) {
    candidates = [
      "I'll attach a screenshot",
      "Here's what happened...",
      'Let me send a voice note',
      'Can we talk on voice?',
    ];
  } else if (/(did that|does that|is it working|can you confirm|would you like|want me to|all set|anything else|resolved|fixed)/i.test(supportText)) {
    candidates = [
      'Yes, that worked — thanks!',
      'Still having the same issue',
      'Can you check on your end?',
      'Need help with something else',
    ];
  } else if (/(bill|payment|card|charge|refund|invoice|plan|subscription|renew|upgrade|cancel|price)/i.test(recentText)) {
    candidates = [
      'Check my current plan',
      'I was charged unexpectedly',
      'How do I update payment?',
      'Talk to a human',
    ];
  } else if (/(login|log in|sign in|password|reset|account|locked|verify|2fa|email|access)/i.test(recentText)) {
    candidates = [
      "I didn't receive the code",
      'Reset link is not working',
      'Update my account email',
      'Talk to a human',
    ];
  } else if (/(error|bug|broken|crash|fail|not working|stuck|loading|issue|problem)/i.test(recentText)) {
    candidates = [
      "I'm still seeing the issue",
      'Happens on mobile too',
      'What should I try next?',
      'Escalate to a human',
    ];
  } else {
    candidates = [
      'Can you explain a bit more?',
      'How do I do that step by step?',
      'Thanks, that helped!',
      'Talk to a human',
    ];
  }

  const lastCustomerText = [...activeMessages]
    .reverse()
    .find((item) => item.sender === 'customer')
    ?.text.trim()
    .toLowerCase();

  return candidates
    .filter((item) => item.trim().toLowerCase() !== lastCustomerText)
    .slice(0, 4);
};

function renderMessageText(text: string) {
  const parts = text.split(URL_SPLIT_REGEX);
  return parts.map((part, index) => {
    if (!part || !/^(?:https?:\/\/|www\.)/i.test(part)) return part;
    const match = part.match(/^(.*?)([.,!?;:)\]]*)$/);
    const rawUrl = match?.[1] ?? part;
    const trailing = match?.[2] ?? '';
    const href = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    return (
      <span key={index}>
        <a href={href} target="_blank" rel="noopener noreferrer" className="jai-support-link">
          {rawUrl}
        </a>
        {trailing}
      </span>
    );
  });
}

function attachmentExtension(url: string, label?: string): string {
  const source = (label || url).split('?')[0].split('#')[0];
  const dot = source.lastIndexOf('.');
  return dot >= 0 ? source.slice(dot + 1).toLowerCase() : '';
}

function attachmentFileName(url: string, label?: string): string {
  if (label && label.trim() && label.trim() !== 'Attachment') return label.trim();
  const raw = url.split('?')[0].split('/').pop() || 'Attachment';
  return decodeURIComponent(raw.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, ''));
}

function renderAttachment(url: string, label?: string) {
  // Always derive extension from URL path (never from label which may be 'Attachment')
  const urlPath = url.split('?')[0];
  const urlExt = (urlPath.split('.').pop() || '').toLowerCase();
  const ext = attachmentExtension(url, label);
  const name = attachmentFileName(url, label);
  // Voice notes — detect by URL path pattern AND by extension (webm/ogg are always audio in this context)
  const isVoiceNote =
    /\/(voice-note|agent-voice)-\d+\.(webm|ogg|mp4|m4a)/i.test(urlPath) ||
    /^(voice-note|agent-voice)-\d+\.(webm|ogg|mp4|m4a)$/i.test(name) ||
    ['webm', 'ogg'].includes(urlExt);
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(ext)) {
    return (
      <div className="jai-support-attachment">
        <a href={url} target="_blank" rel="noopener noreferrer" className="jai-support-attachment-image-link">
          <img src={url} alt={name} className="jai-support-attachment-image" loading="lazy" />
        </a>
        <a href={url} target="_blank" rel="noopener noreferrer" download={name} className="jai-support-attachment-meta">{name}</a>
      </div>
    );
  }
  if (isVoiceNote || ['mp3', 'wav', 'm4a', 'aac', 'flac'].includes(urlExt)) {
    return (
      <div className={`jai-support-attachment jai-audio-pill${isVoiceNote ? ' is-voice-note' : ''}`}>
        <svg className="jai-audio-pill-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>
        <audio controls preload="metadata" src={url} className="jai-support-attachment-audio" />
      </div>
    );
  }
  if (['mp4', 'mov', 'mkv', 'm4v'].includes(urlExt)) {
    return (
      <div className="jai-support-attachment">
        <video controls preload="metadata" src={url} className="jai-support-attachment-video" />
        <a href={url} target="_blank" rel="noopener noreferrer" download={name} className="jai-support-attachment-meta">{name}</a>
      </div>
    );
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" download={name} className="jai-support-attachment-file">
      <span className="jai-support-attachment-badge">{(ext || urlExt || 'FILE').toUpperCase().slice(0, 6)}</span>
      <span className="jai-support-attachment-name">{name}</span>
      <span className="jai-support-attachment-dl" aria-hidden="true">↓</span>
    </a>
  );
}

const sessionStoragePrefix = 'jai:anonymous-session:';
const conversationStoragePrefix = 'jai:active-conversation:';
const identityStoragePrefix = 'jai:customer-identity-saved:';
const defaultSupabaseUrl = (import.meta as ImportMeta & {
  env?: { VITE_SUPABASE_URL?: string };
}).env?.VITE_SUPABASE_URL;

function isStoredSession(value: unknown): value is StoredSession {
  return typeof value === 'object' && value !== null &&
    typeof (value as StoredSession).sessionToken === 'string' && /^[0-9a-f]{64}$/i.test((value as StoredSession).sessionToken) &&
    typeof (value as StoredSession).expiresAt === 'string' && Date.parse((value as StoredSession).expiresAt) > Date.now();
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function formatHistoryTime(value: string | null): string {
  if (!value) return 'No messages';
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function JaiSupportWidget({ appId, productName, verifiedSessionToken, returnConversationId, supabaseUrl = defaultSupabaseUrl, className = '' }: JaiSupportWidgetProps) {
  const widgetStateKey = `jai:widget-state:${appId}`;

  const [isOpen, setIsOpen] = useState(() => {
    // Restore open state from sessionStorage (persists through page refresh, clears on tab close)
    if (verifiedSessionToken) return false; // server-side sessions don't auto-reopen
    try {
      const saved = sessionStorage.getItem(widgetStateKey);
      if (saved) { const parsed = JSON.parse(saved) as { isOpen?: boolean }; return parsed.isOpen === true; }
    } catch { /* ignore */ }
    return false;
  });
  const [screen, setScreen] = useState<'home' | 'conversation'>(() => {
    if (verifiedSessionToken) return 'home';
    try {
      const saved = sessionStorage.getItem(widgetStateKey);
      if (saved) { const parsed = JSON.parse(saved) as { screen?: string }; return parsed.screen === 'conversation' ? 'conversation' : 'home'; }
    } catch { /* ignore */ }
    return 'home';
  });
  const [activeConversationId, setActiveConversationId] = useState<string | null>(() => {
    if (verifiedSessionToken) return null;
    try {
      const saved = sessionStorage.getItem(widgetStateKey);
      if (saved) { const parsed = JSON.parse(saved) as { activeConversationId?: string }; const id = parsed.activeConversationId; return typeof id === 'string' && isUuid(id) ? id : null; }
    } catch { /* ignore */ }
    return null;
  });
  const [conversationHistory, setConversationHistory] = useState<ConversationSummary[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [feedbackRating, setFeedbackRating] = useState<number | null>(null);
  const [feedbackReview, setFeedbackReview] = useState('');
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);
  const [feedbackSaving, setFeedbackSaving] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [identity, setIdentity] = useState<CustomerIdentity>({ name: '', email: '' });
  const [identityDraft, setIdentityDraft] = useState<CustomerIdentity>({ name: '', email: '' });
  const [identitySaved, setIdentitySaved] = useState(false);
  const [identitySaving, setIdentitySaving] = useState(false);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [typingMessageId, setTypingMessageId] = useState<string | null>(null);
  const [typingStage, setTypingStage] = useState(0);
  const pendingReplyRef = useRef<{ conversationId: string | null; messageId: string | null; startedAt: number } | null>(null);
  const sessionRequestRef = useRef<Promise<string> | null>(null);
  const sendingRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const messageInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [focusNewConversation, setFocusNewConversation] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceMuted, setVoiceMuted] = useState(false);
  const [voiceState, setVoiceState] = useState<'idle' | 'listening' | 'thinking' | 'speaking' | 'muted'>('idle');
  const [voiceTranscript, setVoiceTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [recordingNote, setRecordingNote] = useState(false);
  const recognitionRef = useRef<{ stop: () => void; abort: () => void } | null>(null);
  const voiceActiveRef = useRef(false);
  const voiceMutedRef = useRef(false);
  const lastSpokenMessageIdRef = useRef<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  voiceActiveRef.current = voiceActive;
  voiceMutedRef.current = voiceMuted;

  const sessionStorageKey = `${sessionStoragePrefix}${appId}`;
  const conversationStorageKey = `${conversationStoragePrefix}${appId}`;
  const identityStorageKey = `${identityStoragePrefix}${appId}`;

  const readStoredConversationId = (): string | null => {
    if (verifiedSessionToken) return null;
    try {
      const value = window.localStorage.getItem(conversationStorageKey);
      return isUuid(value) ? value : null;
    } catch {
      return null;
    }
  };

  const storeConversationId = (conversationId: string) => {
    if (verifiedSessionToken) return;
    try { window.localStorage.setItem(conversationStorageKey, conversationId); } catch { /* Continue in memory. */ }
  };

  const readStoredSession = (): StoredSession | null => {
    try {
      const raw = window.localStorage.getItem(sessionStorageKey);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (isStoredSession(parsed)) return parsed;
      window.localStorage.removeItem(sessionStorageKey);
    } catch {
      // Storage may be unavailable in privacy-restricted browsers.
    }
    return null;
  };

  const requestSession = async (): Promise<string> => {
    if (!supabaseUrl) throw new Error('Support connection is not configured.');
    const response = await fetch(`${supabaseUrl.replace(/\/$/, '')}/functions/v1/widget-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId }),
    });
    if (!response.ok) throw new Error('Unable to connect to support.');
    const result: unknown = await response.json();
    if (!isStoredSession(result)) throw new Error('Unable to connect to support.');
    try { window.localStorage.setItem(sessionStorageKey, JSON.stringify(result)); } catch { /* Continue with in-memory session. */ }
    return result.sessionToken;
  };

  const getSessionToken = async (forceNew = false): Promise<string> => {
    if (verifiedSessionToken) return verifiedSessionToken;
    if (!forceNew) {
      const stored = readStoredSession();
      if (stored) return stored.sessionToken;
    }
    if (!sessionRequestRef.current) {
      sessionRequestRef.current = requestSession().finally(() => { sessionRequestRef.current = null; });
    }
    return sessionRequestRef.current;
  };

  const sendChatAction = async (action: ChatAction, recovered = false): Promise<Record<string, unknown>> => {
    const token = await getSessionToken();
    if (!supabaseUrl) throw new Error('Support connection is not configured.');
    const response = await fetch(`${supabaseUrl.replace(/\/$/, '')}/functions/v1/widget-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(action),
    });
    if (response.status === 401 && verifiedSessionToken) throw new Error('Verified support session expired. Please sign in again.');
    if (response.status === 401 && !recovered) {
      try { window.localStorage.removeItem(sessionStorageKey); } catch { /* Continue with a fresh in-memory session. */ }
      return sendChatAction({ ...action }, true);
    }
    const result: unknown = await response.json().catch(() => null);
    if (response.status === 409 && typeof result === 'object' && result !== null && (result as Record<string, unknown>).code === 'conversation_closed') {
      throw new Error('This conversation is closed. Start a new conversation to reply.');
    }
    if (!response.ok || typeof result !== 'object' || result === null) throw new Error(action.action === 'get_messages' ? 'Messages could not be loaded.' : action.action === 'list_conversations' ? 'Conversations could not be loaded.' : action.action === 'identify_customer' ? 'Identity could not be saved.' : action.action === 'submit_feedback' ? 'Feedback could not be submitted.' : 'Message could not be sent. Please try again.');
    return result as Record<string, unknown>;
  };

  const syncConversationHistory = async (): Promise<ConversationSummary[]> => {
    const result = await sendChatAction({ action: 'list_conversations' });
    if (!Array.isArray(result.conversations)) throw new Error('Conversations could not be loaded.');
    const nextHistory: ConversationSummary[] = result.conversations.flatMap((value) => {
      if (typeof value !== 'object' || value === null) return [];
      const conversation = value as Record<string, unknown>;
      if (!isUuid(conversation.conversationId) || typeof conversation.status !== 'string' ||
        typeof conversation.createdAt !== 'string' || typeof conversation.updatedAt !== 'string') return [];
      return [{
        conversationId: conversation.conversationId,
        status: conversation.status as ConversationSummary['status'],
        handler: conversation.handler === 'automation' || conversation.handler === 'human_queue' || conversation.handler === 'human_agent' ? conversation.handler : null,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        latestMessagePreview: typeof conversation.latestMessagePreview === 'string' ? conversation.latestMessagePreview : null,
        latestMessageAt: typeof conversation.latestMessageAt === 'string' ? conversation.latestMessageAt : null,
        feedbackRating: typeof conversation.feedbackRating === 'number' ? conversation.feedbackRating : null,
        feedbackReview: typeof conversation.feedbackReview === 'string' ? conversation.feedbackReview : null,
        feedbackSubmittedAt: typeof conversation.feedbackSubmittedAt === 'string' ? conversation.feedbackSubmittedAt : null,
      }];
    });
    setConversationHistory(nextHistory);
    const activeFeedback = activeConversationId ? nextHistory.find((conversation) => conversation.conversationId === activeConversationId) : null;
    if (activeFeedback) {
      if (activeFeedback.feedbackRating !== null) {
        setFeedbackRating(activeFeedback.feedbackRating);
        setFeedbackReview(activeFeedback.feedbackReview || '');
        setFeedbackSubmitted(true);
      }
    }
    const storedId = readStoredConversationId();
    if (storedId && !nextHistory.some((conversation) => conversation.conversationId === storedId)) {
      try { window.localStorage.removeItem(conversationStorageKey); } catch { /* Continue without browser storage. */ }
    }
    return nextHistory;
  };

  const saveIdentity = async () => {
    const name = identityDraft.name.trim();
    const email = identityDraft.email.trim();
    if (!name && !email) return;
    setIdentitySaving(true);
    setIdentityError(null);
    try {
      await sendChatAction({ action: 'identify_customer', name: name || null, email: email || null });
      setIdentity({ name, email });
      setIdentityDraft({ name, email });
      setIdentitySaved(true);
      try { window.localStorage.setItem(identityStorageKey, 'true'); } catch { /* Continue in memory. */ }
    } catch (error) {
      setIdentityError(error instanceof Error ? error.message : 'Identity could not be saved.');
    } finally {
      setIdentitySaving(false);
    }
  };

  const submitFeedback = async () => {
    if (!activeConversationId || feedbackRating === null || feedbackSaving) return;
    setFeedbackSaving(true);
    setFeedbackError(null);
    try {
      await sendChatAction({ action: 'submit_feedback', conversationId: activeConversationId, rating: feedbackRating, review: feedbackReview.trim() || null });
      setFeedbackSubmitted(true);
      await syncConversationHistory();
    } catch (error) {
      setFeedbackError(error instanceof Error ? error.message : 'Feedback could not be submitted.');
    } finally {
      setFeedbackSaving(false);
    }
  };

  const syncMessages = async (conversationId: string): Promise<void> => {
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    try {
      const result = await sendChatAction({ action: 'get_messages', conversationId });
      if (!Array.isArray(result.messages)) throw new Error('Messages could not be loaded.');
      const returned = result.conversation;
      if (typeof returned === 'object' && returned !== null) {
        const row = returned as Record<string, unknown>;
        if (row.id === conversationId &&
          (row.status === 'open' || row.status === 'pending' || row.status === 'resolved') &&
          (row.handler === 'automation' || row.handler === 'human_queue' || row.handler === 'human_agent') &&
          typeof row.created_at === 'string' && typeof row.updated_at === 'string') {
          setConversationHistory((current) => {
            const existing = current.find((item) => item.conversationId === conversationId);
            const summary: ConversationSummary = {
              conversationId, status: row.status as ConversationSummary['status'],
              handler: row.handler as ConversationSummary['handler'],
              createdAt: row.created_at as string, updatedAt: row.updated_at as string,
              latestMessagePreview: existing?.latestMessagePreview ?? null,
              latestMessageAt: existing?.latestMessageAt ?? null,
              feedbackRating: existing?.feedbackRating ?? null,
              feedbackReview: existing?.feedbackReview ?? null,
              feedbackSubmittedAt: existing?.feedbackSubmittedAt ?? null,
            };
            return existing ? current.map((item) => item.conversationId === conversationId ? summary : item) : [summary, ...current];
          });
        }
      }
      const nextMessages: Message[] = result.messages.flatMap((value) => {
        if (typeof value !== 'object' || value === null) return [];
        const message = value as Record<string, unknown>;
        if (!isUuid(message.id) || !isUuid(message.conversation_id as string) || typeof message.sender_type !== 'string' || typeof message.created_at !== 'string') return [];
        return [{
          id: message.id,
          sender: message.sender_type === 'customer' ? 'customer' : 'support',
          humanName: message.sender_type === 'human_agent' && typeof message.sender_name === 'string' && message.sender_name.trim()
            ? message.sender_name.trim()
            : undefined,
          systemEvent: message.sender_type === 'system' || message.message_type === 'system' ||
            (message.sender_type === 'automation' && typeof message.content === 'string' && /^.+ joined(?: the conversation)?[.]?$/.test(message.content)),
          text: typeof message.content === 'string' && message.content ? message.content : 'Message unavailable',
          attachmentUrl: typeof message.attachment_url === 'string' && message.attachment_url ? message.attachment_url : undefined,
          time: new Date(message.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
          status: message.status === 'read' || message.status === 'delivered' ? message.status : 'sent',
        }];
      });
      const pending = pendingReplyRef.current;
      if (pending?.conversationId === conversationId) {
        const sentIndex = nextMessages.findIndex((message) => message.id === pending.messageId);
        if (sentIndex >= 0 && nextMessages.slice(sentIndex + 1).some((message) => message.sender === 'support')) {
          pendingReplyRef.current = null;
          setTypingMessageId(null);
          setTypingStage(0);
        }
      }
      setMessages(nextMessages);
    } finally {
      syncInFlightRef.current = false;
    }
  };

  useEffect(() => {
    if (verifiedSessionToken) return;
    try {
      if (isOpen) {
        sessionStorage.setItem(widgetStateKey, JSON.stringify({ isOpen, screen, activeConversationId }));
      } else {
        sessionStorage.removeItem(widgetStateKey);
      }
    } catch { /* ignore */ }
  }, [isOpen, screen, activeConversationId, widgetStateKey, verifiedSessionToken]);

  useEffect(() => {
    if (verifiedSessionToken) setIdentitySaved(true);
    else try { setIdentitySaved(window.localStorage.getItem(identityStorageKey) === 'true'); } catch { /* Continue with the form visible. */ }
    void getSessionToken().catch(() => undefined);
  }, [appId, identityStorageKey, supabaseUrl, verifiedSessionToken]);

  useEffect(() => {
    if (!verifiedSessionToken || !isUuid(returnConversationId)) return;
    setIsOpen(true);
    setScreen('conversation');
    setActiveConversationId(returnConversationId);
    setMessages([]);
    setSendError(null);
  }, [appId, returnConversationId, verifiedSessionToken]);

  useEffect(() => {
    if (!isOpen || screen !== 'home') return;
    void syncConversationHistory().catch(() => undefined);
  }, [isOpen, screen, appId]);

  useEffect(() => {
    if (!isOpen || screen !== 'conversation' || !activeConversationId) return;
    void syncMessages(activeConversationId).catch(() => undefined);
    const interval = window.setInterval(() => {
      if (!syncInFlightRef.current) void syncConversationHistory().then(() => syncMessages(activeConversationId)).catch(() => undefined);
    }, 4000);
    return () => window.clearInterval(interval);
  }, [isOpen, screen, activeConversationId]);

  useEffect(() => {
    if (!focusNewConversation) return;
    if (isOpen && screen === 'conversation' && !activeConversationId) {
      if (isSending) return;
      messageInputRef.current?.focus();
    }
    setFocusNewConversation(false);
  }, [focusNewConversation, isOpen, screen, activeConversationId, isSending]);

  const closeWidget = () => {
    pendingReplyRef.current = null;
    setTypingMessageId(null);
    setIsOpen(false);
    setScreen('home');
    setMessages([]);
    setActiveConversationId(null);
    setDraft('');
    setSendError(null);
  };

  const toggleWidget = () => {
    if (isOpen) {
      closeWidget();
      return;
    }
    setScreen('home');
    pendingReplyRef.current = null;
    setTypingMessageId(null);
    setMessages([]);
    setActiveConversationId(null);
    setDraft('');
    setSendError(null);
    setIsOpen(true);
  };

  const startNewConversation = () => {
    pendingReplyRef.current = null;
    setTypingMessageId(null);
    setFocusNewConversation(true);
    setMessages([]);
    setActiveConversationId(null);
    setFeedbackRating(null);
    setFeedbackReview('');
    setFeedbackSubmitted(false);
    setFeedbackError(null);
    setDraft('');
    setSendError(null);
    setScreen('conversation');
  };

  const openConversation = (conversationId: string) => {
    const summary = conversationHistory.find((conversation) => conversation.conversationId === conversationId);
    if (!summary) return;
    pendingReplyRef.current = null;
    setTypingMessageId(null);
    setMessages([]);
    setActiveConversationId(conversationId);
    setFeedbackRating(summary.feedbackRating);
    setFeedbackReview(summary.feedbackReview || '');
    setFeedbackSubmitted(summary.feedbackRating !== null);
    setFeedbackError(null);
    storeConversationId(conversationId);
    setDraft('');
    setSendError(null);
    setScreen('conversation');
  };

  const fileInputRef = useRef<HTMLInputElement>(null);

  const sendMessage = async (attachment?: { url: string; label: string }, spokenText?: string) => {
    const text = spokenText !== undefined ? spokenText.trim() : attachment ? (draft.trim() || attachment.label) : draft.trim();
    if ((!text && !attachment) || sendingRef.current) return;
    if (conversationHistory.find((conversation) => conversation.conversationId === activeConversationId)?.status === 'resolved') {
      setSendError('This conversation is closed. Start a new conversation to reply.');
      return;
    }

    sendingRef.current = true;
    setIsSending(true);
    setSendError(null);
    const automation = !activeConversationId || conversationHistory.find(c => c.conversationId === activeConversationId)?.handler === 'automation';
    pendingReplyRef.current = automation ? { conversationId: activeConversationId, messageId: null, startedAt: Date.now() } : null;
    setTypingMessageId(automation ? crypto.randomUUID() : null);
    setTypingStage(0);
    let sent = false;
    try {
      const result = await sendChatAction(activeConversationId
        ? { action: 'send_message', conversationId: activeConversationId, message: text, ...(attachment ? { attachmentUrl: attachment.url } : {}) }
        : { action: 'start_conversation', message: text, ...(attachment ? { attachmentUrl: attachment.url } : {}) });
      if (!activeConversationId) {
        if (!isUuid(result.conversationId)) throw new Error('Message could not be sent. Please try again.');
        setActiveConversationId(result.conversationId);
        storeConversationId(result.conversationId);
      }
      sent = true;
      const messageId = isUuid(result.messageId) ? result.messageId : `customer-${Date.now()}`;
      setMessages((current) => [...current, {
        id: messageId,
        sender: 'customer',
        text,
        attachmentUrl: attachment?.url,
        time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
        status: 'delivered',
      }]);
      setDraft('');
      const conversationId = activeConversationId || (isUuid(result.conversationId) ? result.conversationId : null);
      if (conversationId) {
        storeConversationId(conversationId);
        if (pendingReplyRef.current) {
          pendingReplyRef.current.conversationId = conversationId;
          pendingReplyRef.current.messageId = isUuid(messageId) ? messageId : null;
        }
        await syncMessages(conversationId);
        await syncConversationHistory();
      }
    } catch (error) {
      if (sent) return; // A polling failure does not undo a saved message.
      pendingReplyRef.current = null;
      setTypingMessageId(null);
      setTypingStage(0);
      const message = error instanceof Error && error.message !== 'Failed to fetch'
        ? error.message
        : 'Message could not be sent. Please try again.';
      setSendError(message);
    } finally {
      sendingRef.current = false;
      setIsSending(false);
    }
  };

  const handleAttachmentChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || sendingRef.current) return;
    if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
      setSendError('Attachment must be under 50 MB.');
      return;
    }
    if (conversationHistory.find((conversation) => conversation.conversationId === activeConversationId)?.status === 'resolved') {
      setSendError('This conversation is closed. Start a new conversation to reply.');
      return;
    }
    sendingRef.current = true;
    setIsSending(true);
    setSendError(null);
    try {
      const prepared = await sendChatAction({
        action: 'create_attachment_upload',
        fileName: file.name,
        fileSize: file.size,
        contentType: file.type || 'application/octet-stream',
      });
      if (typeof prepared.uploadUrl !== 'string' || typeof prepared.publicUrl !== 'string') {
        throw new Error('Unable to prepare attachment upload.');
      }
      const uploadResponse = await fetch(prepared.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
        signal: AbortSignal.timeout(120000),
      });
      if (!uploadResponse.ok) {
        throw new Error('Attachment upload failed. Please try again.');
      }
      sendingRef.current = false;
      setIsSending(false);
      await sendMessage({ url: prepared.publicUrl, label: file.name });
    } catch (error) {
      sendingRef.current = false;
      setIsSending(false);
      setSendError(error instanceof Error ? error.message : 'Attachment upload failed.');
    }
  };

  const uploadAttachmentFile = async (file: File) => {
    if (sendingRef.current) return;
    if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
      setSendError('Attachment must be under 50 MB.');
      return;
    }
    sendingRef.current = true;
    setIsSending(true);
    setSendError(null);
    try {
      const prepared = await sendChatAction({
        action: 'create_attachment_upload',
        fileName: file.name,
        fileSize: file.size,
        contentType: file.type || 'application/octet-stream',
      });
      if (typeof prepared.uploadUrl !== 'string' || typeof prepared.publicUrl !== 'string') {
        throw new Error('Unable to prepare attachment upload.');
      }
      const uploadResponse = await fetch(prepared.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
        signal: AbortSignal.timeout(120000),
      });
      if (!uploadResponse.ok) throw new Error('Attachment upload failed.');
      sendingRef.current = false;
      setIsSending(false);
      await sendMessage({ url: prepared.publicUrl, label: file.name });
    } catch (error) {
      sendingRef.current = false;
      setIsSending(false);
      setSendError(error instanceof Error ? error.message : 'Attachment upload failed.');
    }
  };

  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;

  const stopListening = () => {
    if (recognitionRef.current) {
      try { recognitionRef.current.abort(); } catch { /* ignore */ }
      recognitionRef.current = null;
    }
  };

  const startListening = () => {
    if (!voiceActiveRef.current || voiceMutedRef.current) return;
    const SpeechRec = (window as unknown as {
      SpeechRecognition?: new () => {
        continuous: boolean;
        interimResults: boolean;
        lang: string;
        onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
        onerror: ((e: { error?: string }) => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
        abort: () => void;
      };
      webkitSpeechRecognition?: new () => {
        continuous: boolean;
        interimResults: boolean;
        lang: string;
        onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
        onerror: ((e: { error?: string }) => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
        abort: () => void;
      };
    }).SpeechRecognition || (window as unknown as { webkitSpeechRecognition?: never }).webkitSpeechRecognition;

    if (!SpeechRec) {
      setVoiceError('Live speech recognition is not supported in this browser. Use the mic button below to send voice notes.');
      setVoiceActive(false);
      setVoiceState('idle');
      return;
    }

    stopListening();
    const recognition = new SpeechRec();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = navigator.language || 'en-US';
    let finalTranscript = '';

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        const text = result[0]?.transcript ?? '';
        if (result.isFinal) finalTranscript += text;
        else interim += text;
      }
      setVoiceTranscript((finalTranscript || interim).trim());
    };

    recognition.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setVoiceError('Microphone access was denied.');
        setVoiceActive(false);
        setVoiceState('idle');
      }
    };

    recognition.onend = () => {
      recognitionRef.current = null;
      const spoken = finalTranscript.trim();
      setVoiceTranscript('');
      if (!voiceActiveRef.current) return;
      if (spoken) {
        setVoiceState('thinking');
        void sendMessageRef.current(undefined, spoken);
      } else if (!voiceMutedRef.current) {
        window.setTimeout(() => {
          if (voiceActiveRef.current && !voiceMutedRef.current) startListening();
        }, 250);
      }
    };

    recognitionRef.current = recognition;
    setVoiceError(null);
    setVoiceState('listening');
    try {
      recognition.start();
    } catch {
      recognitionRef.current = null;
    }
  };

  const stopVoiceCall = () => {
    setVoiceActive(false);
    setVoiceMuted(false);
    setVoiceState('idle');
    setVoiceTranscript('');
    stopListening();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  };

  const startVoiceCall = () => {
    if (activeConversationClosed) return;
    setScreen('conversation');
    setVoiceError(null);
    setVoiceMuted(false);
    const lastSupport = [...messages].reverse().find((m) => m.sender === 'support' && !m.systemEvent);
    lastSpokenMessageIdRef.current = lastSupport?.id ?? null;
    setVoiceActive(true);
    voiceActiveRef.current = true;
    voiceMutedRef.current = false;
    startListening();
  };

  const toggleVoiceMute = () => {
    const nextMuted = !voiceMuted;
    setVoiceMuted(nextMuted);
    voiceMutedRef.current = nextMuted;
    if (nextMuted) {
      stopListening();
      setVoiceState('muted');
    } else {
      startListening();
    }
  };

  const toggleVoiceNoteRecording = async () => {
    if (recordingNote && mediaRecorderRef.current) {
      mediaRecorderRef.current.stop();
      setRecordingNote(false);
      return;
    }
    if (isSending || activeConversationClosed) return;
    setSendError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        mediaRecorderRef.current = null;
        const type = recorder.mimeType || 'audio/webm';
        const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
        const blob = new Blob(audioChunksRef.current, { type });
        if (blob.size > 0) {
          const file = new File([blob], `voice-note-${Date.now()}.${ext}`, { type });
          void uploadAttachmentFile(file);
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecordingNote(true);
    } catch {
      setSendError('Microphone permission is required to record voice notes.');
    }
  };

  useEffect(() => {
    if (!voiceActive || !('speechSynthesis' in window)) return;
    const latestSupport = [...messages].reverse().find((m) => m.sender === 'support' && !m.systemEvent);
    if (!latestSupport || latestSupport.id === lastSpokenMessageIdRef.current) return;
    lastSpokenMessageIdRef.current = latestSupport.id;
    stopListening();
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(latestSupport.text);
    const voices = window.speechSynthesis.getVoices();
    const preferred = voices.find((v) => v.lang.startsWith('en') && /natural|google|samantha|aria|jenny/i.test(v.name))
      || voices.find((v) => v.lang.startsWith('en'));
    if (preferred) utterance.voice = preferred;
    utterance.rate = 1.02;
    setVoiceState('speaking');
    utterance.onend = () => {
      if (voiceActiveRef.current && !voiceMutedRef.current) startListening();
      else if (voiceActiveRef.current) setVoiceState('muted');
    };
    utterance.onerror = () => {
      if (voiceActiveRef.current && !voiceMutedRef.current) startListening();
      else if (voiceActiveRef.current) setVoiceState('muted');
    };
    window.speechSynthesis.speak(utterance);
  }, [messages, voiceActive]);

  useEffect(() => () => {
    stopListening();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
  }, []);

  const activeConversationSummary = conversationHistory.find((conversation) => conversation.conversationId === activeConversationId);
  const activeConversationClosed = activeConversationSummary?.status === 'resolved';
  const automationWaitingAllowed = !activeConversationId || activeConversationSummary?.handler === 'automation';

  useEffect(() => {
    if (!typingMessageId || !pendingReplyRef.current || !automationWaitingAllowed || activeConversationClosed) return;
    const startedAt = pendingReplyRef.current.startedAt;
    const eightSeconds = window.setTimeout(() => setTypingStage(1), Math.max(0, startedAt + 8000 - Date.now()));
    const twentySeconds = window.setTimeout(() => setTypingStage(2), Math.max(0, startedAt + 20000 - Date.now()));
    return () => { window.clearTimeout(eightSeconds); window.clearTimeout(twentySeconds); };
  }, [typingMessageId, automationWaitingAllowed, activeConversationClosed]);

  useEffect(() => {
    if (!threadRef.current) return;
    threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [messages, typingMessageId, typingStage]);

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  };

  const showTyping = typingMessageId !== null && automationWaitingAllowed && !activeConversationClosed &&
    pendingReplyRef.current?.conversationId === activeConversationId && !sendError;
  useEffect(() => {
    if (activeConversationClosed || !automationWaitingAllowed) {
      pendingReplyRef.current = null;
      setTypingMessageId(null);
      setTypingStage(0);
    }
  }, [activeConversationClosed, automationWaitingAllowed]);
  useEffect(() => () => { pendingReplyRef.current = null; }, []);
  const widgetClassName = ['jai-support-widget', isOpen ? 'is-open' : '', className].filter(Boolean).join(' ');

  return (
    <div className={widgetClassName}>
      {isOpen && (
        <div className="jai-support-shell" role="dialog" aria-label={`${productName} Support`}>
          <header className="jai-support-header">
            {screen === 'conversation' ? (
              <div className="jai-support-conversation-header">
                <button
                  className="jai-support-back"
                  type="button"
                  aria-label="Back to conversation list"
                  onClick={() => setScreen('home')}
                >
                  <span aria-hidden="true">←</span>
                </button>
                <div className="jai-support-header-copy">
                  <strong>{productName} Support</strong>
                  <span>{conversationHistory.find((conversation) => conversation.conversationId === activeConversationId)?.status === 'resolved' ? 'Closed' : 'Typically replies in a few minutes'}</span>
                </div>
              </div>
            ) : (
              <div className="jai-support-header-copy">
                <strong>{productName} Support</strong>
                <span>Powered by JAI</span>
              </div>
            )}
            <div className="jai-support-header-actions">
              {!activeConversationClosed && (
                <button
                  className={`jai-support-voice-toggle${voiceActive ? ' is-active' : ''}`}
                  type="button"
                  aria-label={voiceActive ? 'End voice chat' : 'Start voice chat with JAI'}
                  aria-pressed={voiceActive}
                  title={voiceActive ? 'End voice chat' : 'Voice chat with JAI'}
                  onClick={() => (voiceActive ? stopVoiceCall() : startVoiceCall())}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3M8 22h8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              )}
              <button className="jai-support-menu" type="button" aria-label="Open support menu">
                <i /><i /><i />
              </button>
              <button
                className="jai-support-close"
                type="button"
                aria-label="Close JAI support chat"
                onClick={closeWidget}
              >
                <span />
                <span />
              </button>
            </div>
          </header>
          <div className={`jai-support-body${activeConversationClosed ? ' is-closed' : ''}`}>
            {screen === 'home' ? (
              <div className="jai-support-home">
                <div className="jai-support-welcome-icon" aria-hidden="true">
                  <svg viewBox="0 0 74 74">
                    <path d="M37 0C16.565 0 0 16.565 0 37s16.565 37 37 37c7 0 13.25-1.95 18.65-4.95 5 .05 9.55 2.5 14.2 4.1 1.75.6 3.05-.9 2.4-2.65-1.8-5.1-2.45-10.1-1.3-15.45C72.85 49.7 74 43.5 74 37 74 16.565 57.435 0 37 0Z" />
                  </svg>
                  <span className="jai-support-welcome-dots"><i /><i /><i /></span>
                </div>
                <p className="jai-support-eyebrow">Hi there 👋</p>
                <h1>How can we help?</h1>
                <p className="jai-support-intro">
                  Start a conversation with the {productName} support team. We&apos;re here to help you get the most from your experience.
                </p>

                <button className="jai-support-start" type="button" onClick={startNewConversation}>
                  <span className="jai-support-send-icon" aria-hidden="true" />
                  <strong>Start a conversation</strong>
                  <span className="jai-support-arrow" aria-hidden="true" />
                </button>

                <div className="jai-support-recent-heading">
                  <h2>Recent conversations</h2>
                  <button type="button" className="jai-support-see-all">See all <span aria-hidden="true">&gt;</span></button>
                </div>
                <div className="jai-support-identity">
                  {identitySaved ? <span className="jai-support-identity-confirmation">Details saved</span> : <form onSubmit={(event) => { event.preventDefault(); void saveIdentity(); }}>
                    <strong>Stay connected</strong>
                    <span>Optional: add your name and email for future support.</span>
                    <input aria-label="Your name" placeholder="Your name" value={identityDraft.name} onChange={(event) => setIdentityDraft((current) => ({ ...current, name: event.target.value }))} />
                    <input aria-label="Your email" type="email" placeholder="Your email" value={identityDraft.email} onChange={(event) => setIdentityDraft((current) => ({ ...current, email: event.target.value }))} />
                    <button type="submit" disabled={identitySaving || (!identityDraft.name.trim() && !identityDraft.email.trim())}>{identitySaving ? 'Saving...' : 'Save details'}</button>
                    {identityError && <small role="alert">{identityError}</small>}
                  </form>}
                </div>
                <div className="jai-support-conversations">
                  {conversationHistory.map((conversation) => <button className="jai-support-conversation" type="button" key={conversation.conversationId} onClick={() => openConversation(conversation.conversationId)}>
                    <span className="jai-support-row-icon" aria-hidden="true">◌</span>
                    <span className="jai-support-row-copy">
                      <strong>{conversation.latestMessagePreview || 'Conversation'}</strong>
                      <span>{conversation.status}</span>
                    </span>
                    <time>{formatHistoryTime(conversation.latestMessageAt || conversation.updatedAt)}</time>
                  </button>)}
                </div>
              </div>
            ) : (
              <div className={`jai-support-conversation-screen${activeConversationClosed ? ' is-closed' : ''}`}>
                {voiceActive && (
                  <div className={`jai-voice-overlay is-${voiceState}`} role="region" aria-label="Voice conversation" aria-live="polite">
                    <div className="jai-voice-header">
                      <div className="jai-voice-brand">
                        <span className="jai-voice-mark" aria-hidden="true">J</span>
                        <span>JAI voice</span>
                      </div>
                      <button type="button" className="jai-voice-close" aria-label="Close voice chat" onClick={stopVoiceCall}>
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
                      </button>
                    </div>

                    <div className="jai-voice-rings" aria-hidden="true">
                      <span className="jai-voice-ring" />
                      <span className="jai-voice-ring" />
                      <span className="jai-voice-ring" />
                    </div>

                    <button
                      type="button"
                      className="jai-voice-orb-btn"
                      aria-label={voiceState === 'speaking' ? 'Tap to interrupt' : voiceState === 'listening' ? 'Listening…' : 'Voice active'}
                      onClick={() => {
                        if (voiceState === 'speaking' && 'speechSynthesis' in window) {
                          window.speechSynthesis.cancel();
                          if (!voiceMuted) startListening();
                        }
                      }}
                    >
                      <span className="jai-voice-orb-core" aria-hidden="true" />
                    </button>

                    <p className="jai-voice-status">
                      {voiceState === 'listening' ? 'Listening…' : voiceState === 'thinking' ? 'JAI is thinking…' : voiceState === 'speaking' ? 'JAI is speaking…' : voiceState === 'muted' ? 'Microphone muted' : 'Voice chat'}
                    </p>

                    <p className="jai-voice-transcript" aria-live="polite">
                      {voiceTranscript || (voiceState === 'speaking' ? 'Tap the orb to interrupt' : voiceState === 'listening' ? 'Speak naturally…' : '\u00a0')}
                    </p>

                    <div className="jai-voice-controls">
                      <button
                        type="button"
                        className={`jai-voice-ctrl${voiceMuted ? ' is-muted' : ''}`}
                        aria-label={voiceMuted ? 'Unmute microphone' : 'Mute microphone'}
                        aria-pressed={voiceMuted}
                        onClick={toggleVoiceMute}
                      >
                        {voiceMuted ? (
                          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/><line x1="3" y1="3" x2="21" y2="21"/></svg>
                        ) : (
                          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/></svg>
                        )}
                        <span>{voiceMuted ? 'Unmute' : 'Mute'}</span>
                      </button>

                      <button
                        type="button"
                        className="jai-voice-ctrl is-end"
                        aria-label="End voice call"
                        onClick={stopVoiceCall}
                      >
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45c1.12.45 2.3.7 3.53.7a2 2 0 0 1 2 2v3.5a2 2 0 0 1-2 2A18 18 0 0 1 3 5a2 2 0 0 1 2-2h3.5a2 2 0 0 1 2 2c0 1.25.25 2.45.7 3.57a2 2 0 0 1-.45 2.11L10.68 13.31Z"/><line x1="2" y1="2" x2="22" y2="22"/></svg>
                        <span>End</span>
                      </button>
                    </div>
                  </div>
                )}
                {voiceError && <p className="jai-support-voice-error" role="alert">{voiceError}</p>}
                <div className="jai-support-thread" ref={threadRef} aria-live="polite">
                  {messages.map((message) => message.systemEvent ? (
                    <div key={message.id} className="jai-support-system-event">
                      {message.text.replace(/ joined the conversation[.]?$/, ' joined')} &middot; <time>{message.time}</time>
                    </div>
                  ) : (
                    <div key={message.id} className={`jai-support-message-row ${message.sender}`}>
                      {message.sender === 'support' && (
                        <span className="jai-support-support-avatar" aria-hidden="true">
                          {message.humanName
                            ? message.humanName.split(/\s+/).filter(Boolean).filter((_, index, parts) => index === 0 || index === parts.length - 1).map((part) => Array.from(part)[0]).join('').toUpperCase()
                            : 'J'}
                        </span>
                      )}
                      <div className="jai-support-message-content">
                        {message.humanName && <div className="jai-support-human-name">{message.humanName}</div>}
                        <div className="jai-support-bubble">
                          {message.attachmentUrl ? renderAttachment(message.attachmentUrl, message.text) : <p>{renderMessageText(message.text)}</p>}
                          {message.attachmentUrl && message.text && message.text !== 'Attachment' && message.text !== attachmentFileName(message.attachmentUrl, message.text) && <p style={{ marginTop: 6 }}>{renderMessageText(message.text)}</p>}
                        </div>
                        <div className="jai-support-meta">
                          <time>{message.time}</time>
                          {message.sender === 'customer' && message.status && (
                            <span className="jai-support-read" aria-label="Read status">
                              {message.status === 'read' ? '✓✓' : '✓'}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                  {showTyping && <div className="jai-support-message-row support" aria-label="JAI is responding">
                    <span className="jai-support-support-avatar" aria-hidden="true">J</span>
                    <div className="jai-support-message-content"><div className="jai-support-bubble">
                      <p aria-hidden="true">{[0, 1, 2].map((dot) => <span key={dot} style={{ display: 'inline-block', animation: 'jai-response-dot 1.2s ease-in-out infinite', animationDelay: `${dot * 0.16}s` }}>&#8226;</span>)}</p>
                      {typingStage > 0 && <small style={{ color: '#61786d' }}>{typingStage === 1 ? 'Still working on this\u2026' : "This is taking a little longer, but I'm still working on it\u2026"}</small>}
                    </div></div>
                  </div>}
                  {showTyping && <style>{`@keyframes jai-response-dot { 0%, 60%, 100% { opacity: .35; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } } @media (prefers-reduced-motion: reduce) { .jai-support-thread .jai-support-message-row[aria-label="JAI is responding"] span[style] { animation: none !important; } }`}</style>}
                </div>
                {activeConversationClosed ? <div className="jai-support-closed-panel">
                  <div className="jai-support-feedback">
                    <div className="jai-support-rating-emblem" aria-hidden="true"><span>★</span></div>
                    <div className="jai-support-feedback-intro"><strong>How was your support experience?</strong><span>Your feedback helps us improve and means a lot to the team.</span><span>Please take a moment to rate this conversation.</span></div>
                    {!feedbackSubmitted ? <form onSubmit={(event) => { event.preventDefault(); void submitFeedback(); }}>
                      <div className="jai-support-rating-options" role="radiogroup" aria-label="Support rating">{[1, 2, 3, 4, 5].map((rating) => <button type="button" role="radio" aria-checked={feedbackRating === rating} className={feedbackRating !== null && rating <= feedbackRating ? 'is-selected' : ''} key={rating} onClick={() => setFeedbackRating(rating)} disabled={feedbackSaving} aria-label={`${rating} star${rating === 1 ? '' : 's'}`}><span className="jai-support-rating-star">★</span><span className="jai-support-rating-number">{rating}</span><span className="jai-support-rating-label">{['Very poor', 'Poor', 'Okay', 'Good', 'Excellent'][rating - 1]}</span></button>)}</div>
                      <div className="jai-support-review-wrap"><textarea aria-label="Tell us more" placeholder="Tell us more (optional)..." maxLength={500} value={feedbackReview} onChange={(event) => setFeedbackReview(event.target.value)} disabled={feedbackSaving} /><span>{feedbackReview.length}/500</span></div>
                      <button className="jai-support-feedback-submit" type="submit" disabled={feedbackRating === null || feedbackSaving}>{feedbackSaving ? 'Submitting...' : 'Submit feedback'}</button>
                      {feedbackError && <small role="alert">{feedbackError}</small>}
                      <div className="jai-support-privacy"><span aria-hidden="true">&#128274;</span> Your feedback is private and helps us serve you better.</div>
                    </form> : <div className="jai-support-feedback-thanks"><div className="jai-support-rating-options is-readonly" aria-label={`${feedbackRating} out of 5 stars`}>{[1, 2, 3, 4, 5].map((star) => <span className={star <= (feedbackRating || 0) ? 'is-selected' : ''} key={star}><span className="jai-support-rating-star">★</span><span className="jai-support-rating-number">{star}</span></span>)}</div><strong>Thanks for your feedback</strong>{feedbackReview && <p>{feedbackReview}</p>}</div>}
                  </div>
                  <div className="jai-support-closed-state"><div className="jai-support-closed-copy"><span className="jai-support-closed-icon" aria-hidden="true">◔</span><span><strong>Closed conversation</strong><small>You can still view this conversation</small></span></div><button type="button" onClick={startNewConversation}>Start a new conversation <span aria-hidden="true">›</span></button></div>
                </div> : <div className="jai-support-composer">
                  {!recordingNote && !voiceActive ? (
                    <div className="jai-support-suggestions" role="group" aria-label="Quick suggestions">
                      {buildUserSuggestions(messages).map((suggestion) => (
                        <button
                          key={suggestion}
                          type="button"
                          className="jai-support-suggestion-chip"
                          disabled={isSending || activeConversationClosed}
                          onClick={() => void sendMessage(undefined, suggestion)}
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <input ref={fileInputRef} type="file" hidden onChange={(event) => { void handleAttachmentChange(event); }} />
                  <div className="jai-support-composer-box">
                    <textarea
                      ref={messageInputRef}
                      className="jai-support-composer-input"
                      aria-label="Write a message"
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={handleComposerKeyDown}
                      placeholder="Ask anything..."
                      rows={1}
                      disabled={isSending || activeConversationClosed}
                    />
                    <div className="jai-support-composer-actions">
                      <div className="jai-support-composer-tools">
                        <button type="button" className="jai-support-attach" aria-label="Attach file" title="Attach any file (docx, mp3, mp4, pdf, images...)" disabled={isSending || activeConversationClosed} onClick={() => fileInputRef.current?.click()}>
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M9.5 12.8 15.9 6.4A3 3 0 0 1 20 10.5l-8.7 8.7a5 5 0 0 1-7.1-7.1l9.3-9.3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </button>
                        <button type="button" className={`jai-support-mic${recordingNote ? ' is-recording' : ''}`} aria-label={recordingNote ? 'Stop recording voice note' : 'Record voice note'} title={recordingNote ? 'Stop & send voice note' : 'Record voice note'} disabled={isSending || activeConversationClosed} onClick={() => void toggleVoiceNoteRecording()}>
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            {recordingNote ? <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" /> : <>
                              <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                              <path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                            </>}
                          </svg>
                        </button>
                      </div>
                      <button type="button" className="jai-support-send" aria-label="Send message" onClick={() => void sendMessage()} disabled={isSending || !draft.trim() || activeConversationClosed}>
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M3 11.7 20 4l-4.4 16-3.7-6.1-8.9-2.2Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
                        </svg>
                      </button>
                    </div>
                  </div>
                  {sendError && <p className="jai-support-send-error" role="alert">{sendError}</p>}
                </div>}
              </div>
            )}
          </div>
          <footer className="jai-support-footer">
            <strong>{productName} Support</strong>
            <span>Powered by JAI</span>
          </footer>
        </div>
      )}

      <div className="jai-support-launcher-wrap">
        <div className="jai-support-message" aria-hidden="true">
          <strong>Need help?</strong>
          <span>Chat with our support team.</span>
        </div>

        <button
          className="jai-support-launcher"
          type="button"
          aria-expanded={isOpen}
          aria-label={isOpen ? 'Close JAI support chat' : 'Open JAI support chat'}
          onClick={toggleWidget}
        >
          <svg className="jai-support-launcher-art" viewBox="0 0 74 74" aria-hidden="true">
            <path d="M37 0C16.565 0 0 16.565 0 37s16.565 37 37 37c7 0 13.25-1.95 18.65-4.95 5 .05 9.55 2.5 14.2 4.1 1.75.6 3.05-.9 2.4-2.65-1.8-5.1-2.45-10.1-1.3-15.45C72.85 49.7 74 43.5 74 37 74 16.565 57.435 0 37 0Z" fill="currentColor" />
          </svg>
          <span className="jai-support-icon" aria-hidden="true">
            <span className="jai-support-dots"><i /><i /><i /></span>
            <span className="jai-support-smile" />
          </span>
        </button>
      </div>
    </div>
  );
}

export default JaiSupportWidget;
