import type { useAgentPush } from './useAgentPush';
import type { AgentPresence } from './useAgentPresence';

type SettingsPageProps = {
  agent: {
    name: string;
    email: string;
    role: 'admin' | 'agent';
  };
  organizationName: string;
  apps: Array<{ id: string; name: string; status: 'active' | 'inactive' }>;
  presence: AgentPresence;
  agentPoints: number;
  push: ReturnType<typeof useAgentPush>;
  onLogout: () => Promise<void>;
};

const pushLabel = (state: ReturnType<typeof useAgentPush>['state']) => {
  switch (state) {
    case 'enabled':
      return 'Enabled on this device';
    case 'enabling':
      return 'Setting up notifications...';
    case 'denied':
      return 'Blocked in browser/device settings';
    case 'unsupported':
      return 'Not supported in this browser';
    case 'error':
      return 'Setup failed — retry below';
    default:
      return 'Not enabled yet';
  }
};

/** Displays agent account details, notification preferences, authorized apps, and session controls. */
export function SettingsPage({
  agent,
  organizationName,
  apps,
  presence,
  agentPoints,
  push,
  onLogout,
}: SettingsPageProps) {
  return (
    <section className="apps-page" aria-labelledby="settings-heading">
      <header className="apps-header">
        <div>
          <h1 id="settings-heading">Settings</h1>
          <p>Manage your agent profile, notifications, and workspace access.</p>
        </div>
      </header>

      <div className="apps-grid">
        <article className="apps-card">
          <h2>Agent Profile</h2>
          <dl>
            <dt>Name</dt>
            <dd>{agent.name}</dd>
            <dt>Email</dt>
            <dd>{agent.email}</dd>
            <dt>Role</dt>
            <dd>{agent.role === 'admin' ? 'Administrator' : 'Support Agent'}</dd>
            <dt>Organization</dt>
            <dd>{organizationName}</dd>
            <dt>Presence</dt>
            <dd>{presence === 'online' ? 'Online' : presence === 'away' ? 'Away' : 'Offline'}</dd>
            <dt>Points</dt>
            <dd>{agentPoints}</dd>
          </dl>
        </article>

        <article className="apps-card">
          <h2>Notifications</h2>
          <p>Receive browser and mobile push alerts when customers wait for a human agent.</p>
          <dl>
            <dt>Push Status</dt>
            <dd>{pushLabel(push.state)}</dd>
          </dl>
          {push.state !== 'enabled' && push.state !== 'unsupported' && push.state !== 'denied' && (
            <button
              type="button"
              disabled={push.state === 'enabling'}
              onClick={() => void push.enable()}
            >
              {push.state === 'enabling'
                ? 'Enabling...'
                : push.state === 'error'
                  ? 'Retry notification setup'
                  : 'Enable notifications'}
            </button>
          )}
        </article>

        <article className="apps-card">
          <h2>Authorized Apps</h2>
          <p>Applications your account is authorized to support.</p>
          {apps.length ? (
            <ul>
              {apps.map((app) => (
                <li key={app.id}>
                  <strong>{app.name}</strong> — {app.status}
                </li>
              ))}
            </ul>
          ) : (
            <p>No authorized applications assigned.</p>
          )}
        </article>

        <article className="apps-card">
          <h2>Session</h2>
          <p>Sign out of your JAI human agent session on this device.</p>
          <button type="button" className="secondary" onClick={() => void onLogout()}>
            Log out
          </button>
        </article>
      </div>
    </section>
  );
}
