import { encryptNotification, vapidHeaders } from 'npm:@block65/webcrypto-web-push@2.0.0';
import { resolve4 } from 'node:dns/promises';

// Temporary diagnostics: endpoint UTF-8, keys decoded from base64url; SHA-256/128-bit display.
async function subscriptionFingerprints(endpoint: string, p256dh: string, auth: string) {
  const decode = (value: string) => {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    return Uint8Array.from(atob(base64 + '='.repeat((4 - base64.length % 4) % 4)), c => c.charCodeAt(0));
  };
  const hash = async (bytes: Uint8Array) => {
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  };
  const [endpoint_fingerprint, p256dh_fingerprint, auth_fingerprint] = await Promise.all([
    hash(new TextEncoder().encode(endpoint)), hash(decode(p256dh)), hash(decode(auth))
  ]);
  return { endpoint_fingerprint, p256dh_fingerprint, auth_fingerprint };
}
class UnsafeEndpoint extends Error {}
type Stage = 'prepare' | 'dns' | 'revalidate' | 'subscription_changed' | 'encrypt' | 'send' | 'finish';
type Diagnostic = {
  event: 'agent_push_attempt'; stage: Stage;
  outcome: 'accepted' | 'retry' | 'cancelled' | 'failed';
  error_class: 'timeout' | 'dns' | 'network' | 'provider' | 'runtime' | 'OTHER';
  error_code: string; http_status: number | null;
  plaintext_utf8_bytes?: number; encrypted_body_bytes?: number; content_length_header_bytes?: number;
  subscription_fingerprint?: string; notification_fingerprint?: string;
  endpoint_fingerprint?: string; p256dh_fingerprint?: string; auth_fingerprint?: string;
};
// Temporary diagnostics: one-way identifiers, never subscription material.
async function fingerprint(value: string): Promise<string> {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('').slice(0,32);
}
// Only fixed classifications escape this helper; never serialize the exception.
function classify(d: Diagnostic, error: unknown) {
  if (d.error_class !== 'OTHER') return;
  const e = error as { name?: unknown; code?: unknown } | null;
  const codes = ['ETIMEDOUT', 'ETIMEOUT', 'ENOTFOUND', 'ENODATA', 'EAI_AGAIN',
    'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'ERR_NOT_IMPLEMENTED'];
  const code = typeof e?.code === 'string' && codes.includes(e.code) ? e.code : 'OTHER';
  d.error_code = code;
  d.error_class = e?.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'ETIMEOUT' ? 'timeout'
    : e?.name === 'NotSupportedError' || code === 'ERR_NOT_IMPLEMENTED' ? 'runtime'
    : d.stage === 'dns' ? 'dns' : d.stage === 'send' ? 'network'
    : e?.name === 'TypeError' || e?.name === 'SyntaxError' ? 'runtime' : 'OTHER';
}
function publicIPv4(ip: string): boolean {
  const [a,b,c] = ip.split('.').map(Number);
  return !(a===0 || a===10 || a===127 || a>=224 || (a===100 && b>=64 && b<=127) ||
    (a===169 && b===254) || (a===172 && b>=16 && b<=31) || (a===192 && (b===168 || b===0 || (b===88 && c===99))) ||
    (a===198 && (b===18 || b===19 || (b===51 && c===100))) || (a===203 && b===0 && c===113) || ip==='168.63.129.16');
}
async function destination(endpoint: string, diagnostic: Diagnostic): Promise<URL> {
  const url = new URL(endpoint);
  if (url.protocol!=='https:' || url.port || url.username || url.password || url.hash || endpoint.length>2048 ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) || /(?:^|\.)(localhost|local|internal|lan|home|test|invalid|onion)$/.test(url.hostname)) throw new UnsafeEndpoint();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ips: string[];
  try { ips = await Promise.race([resolve4(url.hostname), new Promise<never>((_,reject) => { timer=setTimeout(()=>{ diagnostic.error_class='timeout'; reject(new Error()); },3000); })]); }
  finally { clearTimeout(timer); }
  if (!ips.length || ips.some(ip=>!publicIPv4(ip))) throw new UnsafeEndpoint();
  return url;
}
// Native fetch retains TLS hostname verification but cannot pin the validated IP.
// Revalidate DNS immediately before sending. A separate fetch DNS resolution
// still leaves a rebinding/alternate-address risk; never follow redirects.
async function send(endpoint: string, details: { headers: Record<string,string|number>; body?: Uint8Array }, diagnostic: Diagnostic): Promise<number> {
  diagnostic.stage='dns';
  const url=await destination(endpoint,diagnostic);
  diagnostic.stage='send';
  const headers=new Headers();
  for (const [name,value] of Object.entries(details.headers)) headers.set(name,String(value));
  // Numeric diagnostics only; this is the header supplied to fetch, not a wire capture.
  diagnostic.encrypted_body_bytes=details.body?.byteLength ?? 0;
  const contentLength=headers.get('content-length');
  if(contentLength!==null && /^\d+$/.test(contentLength)) diagnostic.content_length_header_bytes=Number(contentLength);
  const controller=new AbortController();
  const timer=setTimeout(()=>{ diagnostic.error_class='timeout'; controller.abort(); },10000);
  try {
    const response=await fetch(url,{method:'POST',headers,
      body:details.body ? new Uint8Array(details.body) : undefined,
      redirect:'manual',signal:controller.signal});
    // Return 3xx unchanged: the caller rejects it as provider_rejected.
    // Do not read or log provider response bodies.
    const status=response.status;
    void response.body?.cancel().catch(()=>{});
    return status;
  } catch(error) { classify(diagnostic,error); throw error; }
  finally { clearTimeout(timer); }
}
// Reject invalid server VAPID configuration before claiming delivery work.
async function validateVapid(subject: string, publicKey: string, privateKey: string) {
  if (!['https:', 'mailto:'].includes(new URL(subject).protocol) ||
    !/^[A-Za-z0-9_-]{87}$/.test(publicKey) || !/^[A-Za-z0-9_-]{43}$/.test(privateKey)) throw new Error();
  const raw=Uint8Array.from(atob(publicKey.replace(/-/g,'+').replace(/_/g,'/')+'='),c=>c.charCodeAt(0));
  if(raw.length!==65 || raw[0]!==4) throw new Error();
  const encode=(bytes: Uint8Array)=>btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  await crypto.subtle.importKey('jwk', {kty:'EC',crv:'P-256',
    x:encode(raw.slice(1,33)),y:encode(raw.slice(33,65)),d:privateKey},
    {name:'ECDSA',namedCurve:'P-256'},false,['sign']);
}
// Isolated diagnostic: derive Q from private scalar only, not configured public coordinates.
async function vapidDiagnostic() {
  let stage='configuration';
  try {
    const decode=(value: string)=>{
      const base=value.replace(/-/g,'+').replace(/_/g,'/').replace(/=+$/,'');
      return Uint8Array.from(atob(base+'='.repeat((4-base.length%4)%4)),c=>c.charCodeAt(0));
    };
    const configured=decode(Deno.env.get('WEB_PUSH_VAPID_PUBLIC_KEY') || '');
    const secret=decode(Deno.env.get('WEB_PUSH_VAPID_PRIVATE_KEY') || '');
    if(configured.length!==65 || configured[0]!==4 || secret.length!==32) throw new Error();
    stage='derive';
    // Node compatibility is used only for this diagnostic scalar-to-public operation.
    const { createECDH }=await import('node:crypto');
    const curve=createECDH('prime256v1');
    try { curve.setPrivateKey(secret); } finally { secret.fill(0); }
    const derived=new Uint8Array(curve.getPublicKey(undefined,'uncompressed'));
    stage='fingerprint';
    const hash=async(bytes: Uint8Array)=>Array.from(new Uint8Array(
      await crypto.subtle.digest('SHA-256',new Uint8Array(bytes))),b=>b.toString(16).padStart(2,'0')).join('').slice(0,32);
    const result={event:'jai_vapid_server',result:'checked',
      configured_public_fingerprint:await hash(configured),
      derived_public_fingerprint:await hash(derived),
      configured_matches_derived:configured.length===derived.length && configured.every((b,i)=>b===derived[i])};
    console.info(JSON.stringify(result));
    return result;
  } catch {
    const result={event:'jai_vapid_server',result:'unavailable',stage};
    console.info(JSON.stringify(result));
    return result;
  }
}
Deno.serve(async (request: Request) => {
  const reply=(status:number,body:unknown)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
  if(request.method!=='POST') return reply(405,{error:'POST required'});
  const key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), base=Deno.env.get('SUPABASE_URL');
  // A dedicated server-only wake secret is shared by the webhook and Cron job.
  const wake=Deno.env.get('AGENT_PUSH_WAKE_SECRET');
  if(!wake || request.headers.get('x-jai-push-secret')!==wake) return reply(401,{error:'Unauthorized'});
  if(request.headers.get('x-jai-vapid-diagnostic')==='1') return reply(200,await vapidDiagnostic());
  const publicKey=Deno.env.get('WEB_PUSH_VAPID_PUBLIC_KEY'), privateKey=Deno.env.get('WEB_PUSH_VAPID_PRIVATE_KEY');
  const subject=Deno.env.get('WEB_PUSH_VAPID_SUBJECT'), version=Deno.env.get('WEB_PUSH_VAPID_KEY_VERSION');
  if(!key||!base||!publicKey||!privateKey||!subject||!version) return reply(503,{error:'Sender unavailable'});
  async function rpc(name:string,body:unknown={}) {
    const response=await fetch(`${base}/rest/v1/rpc/${name}`,{method:'POST',headers:{apikey:key!,Authorization:`Bearer ${key}`,'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(10000),redirect:'error'});
    if(!response.ok) { await response.body?.cancel(); throw new Error('database'); }
    const text=await response.text(); return text ? JSON.parse(text) : null;
  }
  try {
    await validateVapid(subject,publicKey,privateKey);
    const jobs=await rpc('claim_agent_push');
    if(!Array.isArray(jobs)) throw new Error();
    await Promise.all(jobs.map(async job=>{
      const diagnostic: Diagnostic = { event:'agent_push_attempt', stage:'prepare', outcome:'retry',
        error_class:'OTHER', error_code:'OTHER', http_status:null };
      try {
      let config;
      let outcome='retry';
      try {
        config=await rpc('prepare_agent_push',{p_id:job.id,p_lease:job.lease_token});
        if(!config) { diagnostic.outcome='cancelled'; return; }
        // Diagnostic failure must not affect delivery.
        try {
          diagnostic.subscription_fingerprint=await fingerprint(config.endpoint);
          diagnostic.notification_fingerprint=await fingerprint(config.notification_id);
        } catch { /* Omit unavailable diagnostic identifiers. */ }
        if(config.key_version!==version) outcome='key_mismatch';
        else {
          // Recheck authorization before encryption/network transmission.
          diagnostic.stage='revalidate';
          const current=await rpc('prepare_agent_push',{p_id:job.id,p_lease:job.lease_token});
          if(!current) { diagnostic.outcome='cancelled'; return; }
          if(current.subscription_updated_at!==config.subscription_updated_at) { diagnostic.stage='subscription_changed'; throw new Error(); }
          const label=config.type==='ai_handling'?'JAI is handling a new conversation':config.type==='queue_entered'?'New customer waiting':config.type==='customer_message'?'New customer message':'Conversation assigned to you';
          const app=String(current.app_name).replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,80);
          if (!Number.isInteger(current.unread_total) || current.unread_total < 0 || current.unread_total > 1000000) throw new Error('badge');
          const payload=JSON.stringify({title:'JAI Support',body:`${label} \u00b7 ${app}`,notificationId:config.notification_id,
            unreadTotal:current.unread_total,conversationId:config.conversation_id,url:`/#inbox?conversation=${config.conversation_id}`});
          diagnostic.plaintext_utf8_bytes=new TextEncoder().encode(payload).byteLength;
          diagnostic.stage='encrypt';
          let details;
          try {
            const subscription={endpoint:config.endpoint,expirationTime:null,keys:{p256dh:config.p256dh,auth:config.auth}};
            const {headers}=await vapidHeaders(subscription,{subject,publicKey,privateKey});
            // RFC 8291: one record, 86-byte header + plaintext + 0x02 + 16-byte tag.
            // The package retains rs=4096 (> plaintext+17), without extra zero padding.
            const body=await encryptNotification(subscription,new TextEncoder().encode(payload),{pad:false});
            details={headers:{...headers,ttl:'60',urgency:'high',
              'content-encoding':'aes128gcm','content-length':String(body.byteLength),
              'content-type':'application/octet-stream'},body};
          }
          catch(error) { classify(diagnostic,error); outcome='malformed'; }
          if(details) {
            diagnostic.stage='send';
            try {
              Object.assign(diagnostic,await subscriptionFingerprints(config.endpoint,config.p256dh,config.auth));
            } catch { /* Diagnostic failure must not affect delivery. */ }
            const status=await send(config.endpoint,details,diagnostic);
            diagnostic.http_status=status;
            if(status<200 || status>=300) diagnostic.error_class='provider';
            outcome=status>=200&&status<300?'accepted':status===404||status===410?'gone':
              status===429||status===408||status>=500?'retry':status===400||status===413?'malformed':'provider_rejected';
          }
        }
      } catch(error) { classify(diagnostic,error); outcome=error instanceof UnsafeEndpoint?'unsafe_endpoint':'retry'; }
      diagnostic.outcome=outcome==='accepted'?'accepted':outcome==='retry'?'retry':
        ['gone','malformed','unsafe_endpoint'].includes(outcome)?'cancelled':'failed';
      if(config) {
        try { await rpc('finish_agent_push',{p_id:job.id,p_lease:job.lease_token,p_result:outcome,p_subscription_updated_at:config.subscription_updated_at}); }
        catch(error) {
          diagnostic.stage='finish'; diagnostic.outcome='retry';
          diagnostic.error_class='OTHER'; diagnostic.error_code='OTHER'; diagnostic.http_status=null;
          classify(diagnostic,error); throw error;
        }
      }
      } finally { console.info(JSON.stringify(diagnostic)); }
    }));
    return reply(200,{processed:jobs.length});
  } catch { return reply(503,{error:'Delivery incomplete; durable work will be retried'}); }
});
