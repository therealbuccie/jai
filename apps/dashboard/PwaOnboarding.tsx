import { useEffect, useState, type ReactNode } from 'react';
import type { useAgentPush } from './useAgentPush';
type InstallEvent = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> };
let pendingInstall: InstallEvent | null = null;
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault(); pendingInstall = event as InstallEvent;
  window.dispatchEvent(new Event('jai-install-ready'));
});
const standalone = () => matchMedia('(display-mode: standalone)').matches ||
  !!(navigator as Navigator & { standalone?: boolean }).standalone;
const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const mobile = ios || /Android|Mobile/.test(navigator.userAgent);
export function PwaOnboarding({ push, onLogout, children }: {
  push: ReturnType<typeof useAgentPush>; onLogout(): Promise<void>; children: ReactNode;
}) {
  const [installed, setInstalled] = useState(standalone);
  const [prompt, setPrompt] = useState<InstallEvent | null>(pendingInstall);
  const [installSkipped, setInstallSkipped] = useState(false);
  const [installError, setInstallError] = useState(false);
  useEffect(() => {
    const display = matchMedia('(display-mode: standalone)');
    const update = () => setInstalled(standalone());
    const ready = () => setPrompt(pendingInstall);
    const added = () => { pendingInstall = null; setPrompt(null); update(); setInstallSkipped(true); };
    display.addEventListener('change', update);
    window.addEventListener('jai-install-ready', ready);
    window.addEventListener('appinstalled', added);
    if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});
    return () => {
      display.removeEventListener('change', update);
      window.removeEventListener('jai-install-ready', ready);
      window.removeEventListener('appinstalled', added);
    };
  }, []);
  async function install() {
    if (!prompt) return;
    const current = prompt; pendingInstall = null; setPrompt(null);
    try { await current.prompt(); await current.userChoice; setInstallSkipped(true); }
    catch { setInstallError(true); }
  }
  const installRequired = ios && !installed;
  const installOffer = mobile && !installed && !!prompt && !installSkipped;
  const notificationRequired = (mobile || installed) && push.state !== 'enabled';
  if (!installRequired && !installOffer && !notificationRequired) return <>
    {children}
    {!installed && prompt && !installSkipped && <button type="button" onClick={() => void install()}
      style={{ position:'fixed', bottom:16, right:16, zIndex:100, padding:'10px 16px', background:'linear-gradient(135deg, #0d9488, #0284c7)', color:'white', border:'1px solid rgba(45,212,191,0.35)', borderRadius:9, fontWeight:600, cursor:'pointer' }}>Install JAI</button>}
  </>;
  return <main className="auth-screen" style={{ position:'fixed', inset:0, overflowY:'auto', minWidth:0, padding:24 }}>
    <section className="auth-card" style={{ width:'100%', maxWidth:400 }}>
      <img src="/icons/jai-192.png" width="72" height="72" alt="JAI" style={{ borderRadius:14 }} />
      {installRequired || installOffer ? <>
        <h1>Install JAI</h1>
        <p>Add JAI to your Home Screen to receive support alerts even when JAI isn't open.</p>
        {ios ? <p>Tap Share ? Add to Home Screen ? Add</p> : <>
          <button type="button" onClick={() => void install()}>Install JAI</button>
          <button type="button" onClick={() => setInstallSkipped(true)}>Continue in browser</button>
        </>}
        {installError && <p role="alert">Use your browser menu to install JAI.</p>}
      </> : <>
        <h1>Support notifications</h1>
        {push.state === 'denied' ? <p>Notifications are blocked. Enable notifications for JAI in your device or browser settings, then return here.</p>
          : push.state === 'unsupported' ? <p>This browser does not support JAI notifications. Use a supported browser or update your device. On iPhone or iPad, open JAI from the Home Screen on iOS/iPadOS 16.4 or later.</p>
          : <>
            <p>Notifications are required to receive support alerts on mobile and in the JAI app.</p>
            {push.state === 'error' && <p role="alert">Notification setup could not be completed. Please try again.</p>}
            <button type="button" disabled={push.state === 'enabling'} onClick={() => void push.enable()}>
              {push.state === 'enabling' ? 'Setting up notifications?' : push.state === 'error' ? 'Retry notification setup' : 'Turn on notifications'}
            </button>
          </>}
      </>}
      <button type="button" onClick={() => void onLogout()}>Log out</button>
    </section>
  </main>;
}
