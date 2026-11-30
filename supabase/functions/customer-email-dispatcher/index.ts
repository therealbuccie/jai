import { renderCustomerEmail, ResendTransport, type CustomerEmailDelivery } from '../_shared/customer-email.ts';

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

function delivery(value: unknown): CustomerEmailDelivery | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Row;
  const types = new Set(['request_created', 'human_assigned', 'progress_update', 'offline_agent_reply', 'resolved', 'reopened']);
  if (typeof row.id !== 'string' || !UUID.test(row.id) || typeof row.event_type !== 'string' || !types.has(row.event_type) ||
    row.provider !== 'resend' || typeof row.recipient_email !== 'string' || typeof row.app_name !== 'string' ||
    typeof row.support_reference !== 'string' || !UUID.test(row.support_reference) || typeof row.return_url !== 'string') return null;
  try {
    const url = new URL(row.return_url);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.searchParams.get('support_ref') !== row.support_reference) return null;
  } catch { return null; }
  return { id: row.id, event_type: row.event_type as CustomerEmailDelivery['event_type'], provider: 'resend',
    recipient_email: row.recipient_email, app_name: row.app_name, support_reference: row.support_reference,
    return_url: row.return_url, sender_email: typeof row.sender_email === 'string' ? row.sender_email : null,
    sender_name: typeof row.sender_name === 'string' ? row.sender_name : null };
}

Deno.serve(async (request) => {
  if (request.method !== 'POST') return reply(405, { error: 'POST required' });
  const base = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const wakeSecret = Deno.env.get('CUSTOMER_EMAIL_WAKE_SECRET');
  const resendKey = Deno.env.get('RESEND_API_KEY');
  const centralFrom = Deno.env.get('JAI_EMAIL_FROM');
  const centralName = Deno.env.get('JAI_EMAIL_FROM_NAME') || null;
  if (!base || !serviceKey || !wakeSecret || !resendKey || !centralFrom) return reply(503, { error: 'Email sender unavailable' });
  if (request.headers.get('x-jai-email-wake-secret') !== wakeSecret) return reply(401, { error: 'Unauthorized' });
  const rpc = async (name: string, body: Row) => {
    const response = await fetch(`${base.replace(/\/$/, '')}/rest/v1/rpc/${name}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('database'); }
    const text = await response.text(); return text ? JSON.parse(text) : null;
  };
  try {
    const claimed = await rpc('claim_customer_email_deliveries', {});
    if (!Array.isArray(claimed)) throw new Error('database');
    const transport = new ResendTransport(resendKey);
    await Promise.all(claimed.map(async (job) => {
      if (!job || typeof job.id !== 'string' || typeof job.lease_token !== 'string') return;
      let result: 'sent' | 'retry' | 'failed' = 'retry';
      try {
        const prepared = delivery(await rpc('prepare_customer_email_delivery', { p_id: job.id, p_lease: job.lease_token }));
        if (!prepared) { result = 'failed'; return; }
        const sent = await transport.send(renderCustomerEmail(prepared, centralFrom, centralName));
        result = sent.accepted ? 'sent' : sent.permanentFailure ? 'failed' : 'retry';
      } catch { result = 'retry'; }
      finally { await rpc('finish_customer_email_delivery', { p_id: job.id, p_lease: job.lease_token, p_result: result }).catch(() => undefined); }
    }));
    return reply(200, { processed: claimed.length });
  } catch { return reply(503, { error: 'Email delivery unavailable' }); }
});
