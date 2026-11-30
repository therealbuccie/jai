// Public support-return lookup. Deploy with JWT verification disabled; the
// customer session or one-use JAI Connect assertion is verified below.
import { ResendTransport } from '../_shared/customer-email.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{64}$/i;
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
};
const reply = (status: number, body: Record<string, unknown>) => Response.json(body, {
  status,
  headers: { ...cors, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
});
const unavailable = () => reply(403, { error: 'Verify your account to access this support request.' });
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE = /^[a-f0-9]{16}$/;
const genericRequest = (requestId: string) => reply(200, {
  requestId, message: 'If this address can access the request, a verification code will arrive shortly.',
});
async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}
function clientIpHash(request: Request): Promise<string> {
  // Supabase's gateway supplies this header. A missing value shares one strict
  // bucket; email and reference limits remain independent of the IP header.
  const candidate = request.headers.get('cf-connecting-ip')?.trim() || '';
  const ip = candidate.length <= 64 && /^[0-9a-fA-F:.]+$/.test(candidate) ? candidate.toLowerCase() : 'unknown';
  return sha256(ip);
}

async function input(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !request.body) throw new Error('input');
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) throw new Error('input');
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!record(parsed)) throw new Error('input');
  return parsed;
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return reply(405, { error: 'POST required' });
  try {
    const body = await input(request);
    const base = Deno.env.get('SUPABASE_URL');
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!base || !key) return reply(503, { error: 'Support is temporarily unavailable.' });
    const url = base.replace(/\/$/, '');
    const headers = { apikey: key, Authorization: `Bearer ${key}` };
    async function rows(path: string): Promise<Record<string, unknown>[]> {
      const response = await fetch(`${url}/rest/v1/${path}`, {
        headers, redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('database'); }
      const result: unknown = await response.json();
      if (!Array.isArray(result) || !result.every(record)) throw new Error('database');
      return result;
    }

    async function rpc(name: string, arguments_: Record<string, unknown>): Promise<unknown> {
      const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(arguments_), redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('database'); }
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }

    if (body.action === 'request_email') {
      const requestId = crypto.randomUUID();
      if (Object.keys(body).some(key => !['action','supportRef','appId','email'].includes(key)) ||
        typeof body.supportRef !== 'string' || !UUID.test(body.supportRef) ||
        typeof body.appId !== 'string' || !UUID.test(body.appId) ||
        typeof body.email !== 'string' || body.email.length > 254 || !EMAIL.test(body.email.trim())) return genericRequest(requestId);
      const email = body.email.trim().toLowerCase();
      const code = randomHex(8);
      const allowed = await rpc('request_customer_return_email', {
        p_id: requestId, p_app_id: body.appId, p_support_ref: body.supportRef,
        p_email: email, p_ip_hash: await clientIpHash(request), p_code_hash: await sha256(code),
      });
      if (allowed === true) {
        EdgeRuntime.waitUntil((async () => {
          try {
            const apiKey = Deno.env.get('RESEND_API_KEY');
            const fromEmail = Deno.env.get('JAI_EMAIL_FROM');
            const fromName = Deno.env.get('JAI_EMAIL_FROM_NAME') || 'JAI Support';
            if (!apiKey || !fromEmail) throw new Error('email_unavailable');
            const sent = await new ResendTransport(apiKey).send({
              from: `${fromName.replace(/[\r\n<>]/g, ' ').trim()} <${fromEmail}>`,
              to: email, subject: 'Your JAI support verification code',
              text: `Your JAI support verification code is ${code}.\n\nIt expires in 10 minutes. If you did not request this code, you can ignore this email.`,
            });
            if (!sent.accepted) throw new Error('email_unavailable');
          } catch {
            await rpc('cancel_customer_return_email', { p_id: requestId }).catch(() => undefined);
          }
        })());
      }
      return genericRequest(requestId);
    }

    let sessionToken: string | undefined;
    if (body.action === 'verify_email') {
      const code = typeof body.code === 'string' ? body.code.replace(/[\s-]/g, '').toLowerCase() : '';
      if (Object.keys(body).some(key => !['action','supportRef','appId','email','requestId','code'].includes(key)) ||
        typeof body.supportRef !== 'string' || !UUID.test(body.supportRef) ||
        typeof body.appId !== 'string' || !UUID.test(body.appId) ||
        typeof body.requestId !== 'string' || !UUID.test(body.requestId) ||
        typeof body.email !== 'string' || body.email.length > 254 || !EMAIL.test(body.email.trim()) || !CODE.test(code)) return unavailable();
      sessionToken = randomHex(32);
      const verified = await rpc('verify_customer_return_email', {
        p_id: body.requestId, p_app_id: body.appId, p_support_ref: body.supportRef,
        p_email: body.email.trim().toLowerCase(), p_ip_hash: await clientIpHash(request),
        p_code_hash: await sha256(code), p_session_token_hash: await sha256(sessionToken),
      });
      if (!record(verified) || typeof verified.conversation_id !== 'string') return unavailable();
    } else {
      if (Object.keys(body).some(key => !['supportRef', 'appId', 'sessionToken', 'assertion'].includes(key)) ||
        typeof body.supportRef !== 'string' || !UUID.test(body.supportRef) ||
        (body.appId !== undefined && (typeof body.appId !== 'string' || !UUID.test(body.appId))) ||
        (body.sessionToken !== undefined && (typeof body.sessionToken !== 'string' || !TOKEN.test(body.sessionToken))) ||
        (body.assertion !== undefined && (typeof body.assertion !== 'string' || !body.assertion || body.assertion.length > 4096)) ||
        (body.assertion !== undefined && body.appId === undefined) ||
        (body.sessionToken === undefined) === (body.assertion === undefined)) return unavailable();
      sessionToken = body.sessionToken as string | undefined;
    }

    if (body.assertion !== undefined) {
      // Reuse the existing one-use code / Ed25519 verification and redemption.
      const verified = await fetch(`${url}/functions/v1/widget-connect`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: body.appId, assertion: body.assertion }),
        redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      if (!verified.ok) { await verified.body?.cancel(); return unavailable(); }
      const result: unknown = await verified.json();
      if (!record(result) || typeof result.sessionToken !== 'string' || !TOKEN.test(result.sessionToken) ||
        result.identityLevel !== 'product_verified') return unavailable();
      sessionToken = result.sessionToken;
    }
    if (!sessionToken) return unavailable();
    const tokenHash = await sha256(sessionToken);
    const sessions = await rows(`customer_sessions?session_token_hash=eq.${tokenHash}&select=id,app_id,customer_id,identity_level,expires_at,revoked_at&limit=1`);
    const session = sessions[0];
    if (!session || !['product_verified','email_verified'].includes(String(session.identity_level)) || session.revoked_at !== null ||
      (body.appId !== undefined && session.app_id !== body.appId) ||
      typeof session.app_id !== 'string' || !UUID.test(session.app_id) ||
      typeof session.customer_id !== 'string' || !UUID.test(session.customer_id) ||
      typeof session.expires_at !== 'string' || Date.parse(session.expires_at) <= Date.now()) return unavailable();

    const references = await rows(`conversation_support_references?support_reference=eq.${body.supportRef}&app_id=eq.${session.app_id}&customer_id=eq.${session.customer_id}&select=conversation_id,app_id,customer_id&limit=1`);
    if (references.length !== 1) return unavailable();
    const reference = references[0];
    if (reference.app_id !== session.app_id || reference.customer_id !== session.customer_id ||
      typeof reference.conversation_id !== 'string' || !UUID.test(reference.conversation_id)) return unavailable();
    if (session.identity_level === 'email_verified') {
      if (typeof session.id !== 'string' || !UUID.test(session.id)) return unavailable();
      const grants = await rows(`customer_return_session_grants?session_id=eq.${session.id}&app_id=eq.${session.app_id}&customer_id=eq.${session.customer_id}&select=conversation_id&limit=1`);
      if (grants.length !== 1 || grants[0].conversation_id !== reference.conversation_id) return unavailable();
    }

    // Recheck all four ownership dimensions independently before returning any
    // app or conversation data. widget-chat checks them again for every read.
    const [conversations, apps, customers] = await Promise.all([
      rows(`conversations?id=eq.${reference.conversation_id}&app_id=eq.${reference.app_id}&customer_id=eq.${reference.customer_id}&select=id&limit=1`),
      rows(`apps?id=eq.${reference.app_id}&status=eq.active&select=id,name,organization_id&limit=1`),
      rows(`customers?id=eq.${reference.customer_id}&select=id,organization_id&limit=1`),
    ]);
    if (conversations.length !== 1 || apps.length !== 1 || customers.length !== 1 ||
      apps[0].organization_id !== customers[0].organization_id || typeof apps[0].name !== 'string') return unavailable();
    return reply(200, {
      appId: reference.app_id,
      productName: apps[0].name,
      conversationId: reference.conversation_id,
      sessionToken,
    });
  } catch {
    return unavailable();
  }
});
