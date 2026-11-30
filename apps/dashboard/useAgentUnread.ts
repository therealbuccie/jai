import { useEffect, useRef, useState } from 'react';
import { supabase } from './supabaseClient';

type BadgeNavigator = Navigator & { setAppBadge?: (count: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
export function useAgentUnread(agentId: string, conversationId: string | null, messageIds: string[], visibleThread: boolean, revision: unknown) {
 const [counts, setCounts] = useState<Record<string, number>>({});
 const current = useRef({ conversationId, messageIds, visibleThread });
 current.current = { conversationId, messageIds, visibleThread };
 const refresh = useRef(() => {});
 useEffect(() => {
  if (!supabase) return;
  const client = supabase; let active = true, running = false, dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function reconcile() {
   if (!active) return;
   if (running) { dirty = true; return; }
   running = true;
   try {
    const view = current.current;
    if (document.visibilityState === 'visible' && view.visibleThread && view.conversationId) {
     for (let i=0; i<view.messageIds.length; i+=1000) {
      const { error } = await client.rpc('read_agent_messages', { p_conversation_id: view.conversationId, p_message_ids: view.messageIds.slice(i,i+1000) });
      if (error || !active) break;
     }
    }
    const { data, error } = await client.rpc('agent_unread_counts');
    if (!active || error) return;
    const next: Record<string, number> = {};
    for (const row of data ?? []) next[row.conversation_id] = Number(row.unread_count);
    setCounts(next);
    const total = Object.values(next).reduce((a,b) => a+b,0), badge = navigator as BadgeNavigator;
    try { await (total ? badge.setAppBadge?.(total) : badge.clearAppBadge?.()); } catch { /* Unsupported/OS policy. */ }
   } catch { /* Retain authoritative counts; reconnect/Inbox reconciliation retries. */ } finally { running=false; if (active && dirty) { dirty=false; schedule(); } }
  }
  function schedule() { clearTimeout(timer); timer=setTimeout(() => void reconcile(),100); }
  refresh.current=schedule;
  const channel=client.channel(`unread:${agentId}`).on('postgres_changes', {event:'*',schema:'public',table:'agent_message_receipts',filter:`agent_id=eq.${agentId}`},schedule)
   .subscribe(status => { if(status==='SUBSCRIBED') schedule(); });
  const foreground=() => { if(document.visibilityState==='visible') schedule(); };
  document.addEventListener('visibilitychange',foreground); window.addEventListener('online',schedule); schedule();
  return () => { active=false; clearTimeout(timer); refresh.current=()=>{}; void client.removeChannel(channel); document.removeEventListener('visibilitychange',foreground); window.removeEventListener('online',schedule); void (navigator as BadgeNavigator).clearAppBadge?.().catch(()=>{}); };
 }, [agentId]);
 const ids=messageIds.join(',');
 useEffect(() => { refresh.current(); }, [conversationId,ids,visibleThread,revision]);
 return counts;
}
