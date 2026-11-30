import { useEffect, useRef, useState } from 'react';
import { supabase } from './supabaseClient';

type Notice = { type: string; id: string; conversation_id: string; app_name: string; title: string; body: string; created_at: string };

export function useAgentNotifications(agentId: string, conversations: Array<{ id: string; status: string; handler: string; assigned_agent_id: string | null }>) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [waiting, setWaiting] = useState<Notice[]>([]);
  const [silencedIds, setSilencedIds] = useState<Set<string>>(() => new Set());
  const audioRef = useRef<AudioContext | null>(null);

  // Track unclaimed human_queue handovers from both notifications and live conversations state.
  const activeHandoverIds = conversations
    .filter((c) => c.status !== 'resolved' && c.handler === 'human_queue' && c.assigned_agent_id === null)
    .map((c) => c.id);

  const shouldRing = activeHandoverIds.some((id) => !silencedIds.has(id)) ||
    waiting.some((item) => !silencedIds.has(item.conversation_id));

  useEffect(() => {
    setWaiting((items) => items.filter((item) => {
      const conversation = conversations.find((c) => c.id === item.conversation_id);
      return !conversation || (conversation.status === 'open' && conversation.handler === 'human_queue' && conversation.assigned_agent_id === null);
    }));
    setSilencedIds((prev) => {
      const activeSet = new Set(activeHandoverIds);
      const next = new Set<string>();
      for (const id of prev) if (activeSet.has(id)) next.add(id);
      return next.size === prev.size ? prev : next;
    });
  }, [conversations]);

  // Unlock AudioContext on first user interaction so handover ringing works immediately.
  useEffect(() => {
    function unlock() {
      if (!audioRef.current) {
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (Ctx) audioRef.current = new Ctx();
      }
      if (audioRef.current && audioRef.current.state === 'suspended') {
        void audioRef.current.resume().catch(() => {});
      }
    }
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      void audioRef.current?.close();
      audioRef.current = null;
    };
  }, []);

  // Continuous double-ring phone alert + vibration until the handover is claimed, resolved, or silenced.
  useEffect(() => {
    if (!shouldRing) return;

    const playRingBurst = () => {
      try {
        if ('vibrate' in navigator) {
          navigator.vibrate([320, 140, 320]);
        }
        const ctx = audioRef.current;
        if (!ctx) return;
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => {});
        }
        if (ctx.state !== 'running') return;

        const playTone = (startOffset: number, duration: number) => {
          const osc1 = ctx.createOscillator();
          const osc2 = ctx.createOscillator();
          const gain = ctx.createGain();
          osc1.type = 'sine';
          osc2.type = 'triangle';
          osc1.frequency.setValueAtTime(880, ctx.currentTime + startOffset);
          osc2.frequency.setValueAtTime(1108.73, ctx.currentTime + startOffset);
          gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset);
          gain.gain.linearRampToValueAtTime(0.16, ctx.currentTime + startOffset + 0.02);
          gain.gain.setValueAtTime(0.16, ctx.currentTime + startOffset + duration - 0.04);
          gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + duration);
          osc1.connect(gain);
          osc2.connect(gain);
          gain.connect(ctx.destination);
          osc1.start(ctx.currentTime + startOffset);
          osc2.start(ctx.currentTime + startOffset);
          osc1.stop(ctx.currentTime + startOffset + duration);
          osc2.stop(ctx.currentTime + startOffset + duration);
        };

        // Classic double-ring cadence: ring-ring ... pause
        playTone(0, 0.28);
        playTone(0.38, 0.28);
      } catch {
        /* Audio/vibration optional when blocked by browser */
      }
    };

    playRingBurst();
    const interval = window.setInterval(playRingBurst, 2200);
    return () => {
      window.clearInterval(interval);
      if ('vibrate' in navigator) navigator.vibrate(0);
    };
  }, [shouldRing]);

  useEffect(() => {
    if (!supabase) return;
    const client = supabase;
    let active = true, live = false, busy = false;
    const pending = new Set<string>(); const seen = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dismiss: ReturnType<typeof setTimeout> | undefined;

    function playChime() {
      const ctx = audioRef.current;
      if (!ctx || ctx.state !== 'running') return;
      try {
        const osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.frequency.value = 660;
        gain.gain.setValueAtTime(0.06, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(); osc.stop(ctx.currentTime + 0.18);
      } catch { /* ignore */ }
    }

    async function refresh() {
      timer = undefined;
      if (!active || busy) return;
      busy = true;
      const liveIds = [...pending].slice(0, 100);
      try {
        let query = client.from('agent_notifications')
          .select('id, type, conversation_id, app_name, title, body, created_at, read_at')
          .eq('recipient_agent_id', agentId);
        if (liveIds.length) query = query.in('id', liveIds);
        const { data, error } = await query.order('created_at', { ascending: false }).limit(100);
        if (!active || error || !data) return;
        if (!liveIds.length) return;
        const snapshot = new Set(liveIds);
        for (const row of data) {
          if (!snapshot.has(row.id)) continue;
          if (seen.has(row.id) || row.read_at) {
            seen.add(row.id); pending.delete(row.id);
          }
        }
        const fresh = data.find((row) => snapshot.has(row.id) && pending.has(row.id) && !seen.has(row.id) && !row.read_at);
        if (fresh) {
          if (fresh.type === 'queue_entered') {
            const { data: conversation, error: stateError } = await client.from('conversations')
              .select('status, handler, assigned_agent_id').eq('id', fresh.conversation_id).maybeSingle();
            if (!active || stateError) return;
            if (!conversation || conversation.status !== 'open' || conversation.handler !== 'human_queue' || conversation.assigned_agent_id !== null) {
              seen.add(fresh.id); pending.delete(fresh.id); return;
            }
            setWaiting((items) => items.some((item) => item.id === fresh.id) ? items : [...items, fresh]);
          } else {
            setNotice(fresh);
            clearTimeout(dismiss); dismiss = setTimeout(() => setNotice(null), 12000);
            if (document.visibilityState === 'visible') playChime();
          }
          seen.add(fresh.id); pending.delete(fresh.id);
        }
      } finally {
        busy = false;
        if (active && pending.size) schedule(5000);
      }
    }

    function schedule(delay = 150) { if (!timer) timer = setTimeout(() => { void refresh().catch(() => {}); }, delay); }
    const channel = client.channel(`agent-notices:${agentId}:${crypto.randomUUID()}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'agent_notifications', filter: `recipient_agent_id=eq.${agentId}` }, (payload) => {
        if (active && live && typeof payload.new.id === 'string' && !seen.has(payload.new.id)) { pending.add(payload.new.id); schedule(); }
      }).subscribe((status) => {
        if (!active) return;
        live = status === 'SUBSCRIBED';
        if (live) schedule();
      });
    setNotice(null); setWaiting([]);
    return () => {
      active = false; clearTimeout(timer); clearTimeout(dismiss); void client.removeChannel(channel);
    };
  }, [agentId]);

  const open = (item: Notice) => {
    window.location.hash = `inbox?conversation=${encodeURIComponent(item.conversation_id)}`;
    void supabase?.from('agent_notifications').update({ read_at: new Date().toISOString() }).eq('id', item.id).then(() => {});
    if (item.type !== 'queue_entered') setNotice(null);
  };

  const dismiss = (id: string) => {
    const target = waiting.find((item) => item.id === id);
    if (target) {
      setSilencedIds((prev) => new Set(prev).add(target.conversation_id));
    }
    setWaiting((items) => items.filter((item) => item.id !== id));
    setNotice((item) => item?.id === id ? null : item);
  };

  const silenceAll = () => {
    setSilencedIds(new Set([...activeHandoverIds, ...waiting.map((w) => w.conversation_id)]));
  };

  return {
    notices: [...waiting, ...(notice ? [notice] : [])],
    ringing: shouldRing,
    open,
    dismiss,
    silenceAll,
  };
}
