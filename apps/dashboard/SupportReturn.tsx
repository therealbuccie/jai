import { useState } from 'react';
import { JaiSupportWidget } from '../../packages/widget/src/JaiSupportWidget';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{64}$/i;
type AuthorizedReturn = { appId: string; productName: string; conversationId: string; sessionToken: string };

export default function SupportReturn() {
  const reference = new URL(window.location.href).searchParams.get('support_ref');
  const appId = new URL(window.location.href).searchParams.get('app_id');
  const [assertion, setAssertion] = useState('');
  const [method, setMethod] = useState<'connect' | 'email'>('connect');
  const [email, setEmail] = useState('');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [emailCode, setEmailCode] = useState('');
  const [authorized, setAuthorized] = useState<AuthorizedReturn | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function openResponse(response: Response) {
    if (!response.ok) { await response.body?.cancel(); throw new Error('access'); }
    const result: unknown = await response.json();
    if (typeof result !== 'object' || result === null) throw new Error('access');
    const value = result as Record<string, unknown>;
    if (!UUID.test(String(value.appId)) || !UUID.test(String(value.conversationId)) ||
      typeof value.productName !== 'string' || !value.productName.trim() ||
      typeof value.sessionToken !== 'string' || !TOKEN.test(value.sessionToken)) throw new Error('access');
    setAssertion('');
    setEmailCode('');
    setAuthorized(value as AuthorizedReturn);
  }

  async function verify(event: React.FormEvent) {
    event.preventDefault();
    if (!reference || !UUID.test(reference) || !appId || !UUID.test(appId) || !assertion.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const base = import.meta.env.VITE_SUPABASE_URL;
      if (!base) throw new Error('connection');
      const response = await fetch(`${base.replace(/\/$/, '')}/functions/v1/customer-return`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supportRef: reference, appId, assertion: assertion.trim() }),
        redirect: 'error', signal: AbortSignal.timeout(20000),
      });
      await openResponse(response);
    } catch {
      setError('We could not verify access to this support request. Sign in to the application and request a new JAI Connect code.');
    } finally {
      setBusy(false);
    }
  }

  async function requestEmail(event: React.FormEvent) {
    event.preventDefault();
    if (!reference || !UUID.test(reference) || !appId || !UUID.test(appId) || !email.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const base = import.meta.env.VITE_SUPABASE_URL;
      if (!base) throw new Error('connection');
      const response = await fetch(`${base.replace(/\/$/, '')}/functions/v1/customer-return`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'request_email', supportRef: reference, appId, email: email.trim() }),
        redirect: 'error', signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('connection'); }
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null || !('requestId' in result) || !UUID.test(String(result.requestId))) throw new Error('connection');
      setRequestId(result.requestId as string);
    } catch {
      setError('Verification is temporarily unavailable. Please try again later.');
    } finally { setBusy(false); }
  }

  async function verifyEmail(event: React.FormEvent) {
    event.preventDefault();
    if (!reference || !appId || !requestId || !emailCode.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const base = import.meta.env.VITE_SUPABASE_URL;
      if (!base) throw new Error('connection');
      const response = await fetch(`${base.replace(/\/$/, '')}/functions/v1/customer-return`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify_email', supportRef: reference, appId, requestId, email: email.trim(), code: emailCode.trim() }),
        redirect: 'error', signal: AbortSignal.timeout(20000),
      });
      await openResponse(response);
    } catch {
      setError('We could not verify access to this support request. Check the code or request a new one.');
    } finally { setBusy(false); }
  }

  return <main className="auth-screen">
    {authorized ? <>
      <div style={{ textAlign: 'center', color: '#f3f4f6', maxWidth: 440 }}>
        <h1 style={{ margin: '0 0 8px' }}>Your support conversation</h1>
        <p style={{ margin: 0, color: '#9ca3af' }}>Your verified conversation is open in JAI support.</p>
      </div>
      <JaiSupportWidget appId={authorized.appId} productName={authorized.productName}
        verifiedSessionToken={authorized.sessionToken} returnConversationId={authorized.conversationId}
        supabaseUrl={import.meta.env.VITE_SUPABASE_URL} />
    </> : <section className="auth-card" style={{ width: 'min(100%, 420px)' }}>
      <strong className="auth-mark">JAI Support</strong>
      <h1 style={{ fontSize: 23, margin: '8px 0 4px' }}>Return to your conversation</h1>
      <p style={{ lineHeight: 1.5 }}>For your privacy, verify your account before viewing this support request.</p>
      {reference && UUID.test(reference) && appId && UUID.test(appId) ? <>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
        <button type="button" onClick={() => { setMethod('connect'); setError(''); }} aria-pressed={method === 'connect'} style={{ flex: 1, background: method === 'connect' ? undefined : '#151922', borderColor: method === 'connect' ? undefined : 'rgba(255,255,255,0.12)' }}>JAI Connect</button>
        <button type="button" onClick={() => { setMethod('email'); setError(''); }} aria-pressed={method === 'email'} style={{ flex: 1, background: method === 'email' ? undefined : '#151922', borderColor: method === 'email' ? undefined : 'rgba(255,255,255,0.12)' }}>Verify with email</button>
      </div>
      {method === 'connect' ? <form onSubmit={(event) => { void verify(event); }} style={{ display: 'grid', gap: 10 }}>
        <p style={{ lineHeight: 1.5, margin: 0 }}>Sign in to the application and obtain a JAI Connect code from its support integration.</p>
        <label htmlFor="jai-return-code">JAI Connect code</label>
        <input id="jai-return-code" value={assertion} onChange={(event) => setAssertion(event.target.value)}
          autoComplete="off" spellCheck={false} maxLength={4096} required />
        <button type="submit" disabled={busy || !assertion.trim()}>
          {busy ? 'Verifying...' : 'Verify and open support'}
        </button>
      </form> : <>
        {!requestId ? <form onSubmit={(event) => { void requestEmail(event); }} style={{ display: 'grid', gap: 10 }}>
          <label htmlFor="jai-return-email">Email address</label>
          <input id="jai-return-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)}
            autoComplete="email" maxLength={254} required />
          <button type="submit" disabled={busy || !email.trim()}>
            {busy ? 'Requesting...' : 'Send verification code'}
          </button>
        </form> : <form onSubmit={(event) => { void verifyEmail(event); }} style={{ display: 'grid', gap: 10 }}>
          <p style={{ lineHeight: 1.5, margin: 0 }}>If this address can access the request, a verification code will arrive shortly. It expires in 10 minutes.</p>
          <label htmlFor="jai-email-code">Verification code</label>
          <input id="jai-email-code" value={emailCode} onChange={(event) => setEmailCode(event.target.value)}
            autoComplete="one-time-code" spellCheck={false} maxLength={20} required />
          <button type="submit" disabled={busy || !emailCode.trim()}>
            {busy ? 'Verifying...' : 'Verify and open support'}
          </button>
          <button type="button" onClick={() => { setRequestId(null); setEmailCode(''); setError(''); }} style={{ background: '#151922', borderColor: 'rgba(255,255,255,0.12)' }}>Request a new code</button>
        </form>}
      </>}
      </> : <p role="alert">This support link is unavailable. Return to the application to contact support.</p>}
      {error && <p role="alert" className="auth-error">{error}</p>}
    </section>}
  </main>;
}
