import { useMemo, useState } from 'react';

export type CustomerSummaryItem = {
  customerId: string;
  name: string;
  email: string | null;
  phone: string | null;
  apps: string[];
  totalConversations: number;
  openConversations: number;
  latestConversationId: string;
  lastActiveAt: string;
};

type CustomersPageProps = {
  customers: CustomerSummaryItem[];
  loading: boolean;
  error: string | null;
  onOpenConversation: (conversationId: string) => void;
};

const formatDateTime = (value: string) =>
  new Date(value).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

/** Displays authorized customers across the agent's conversations with search and quick jump to Inbox. */
export function CustomersPage({
  customers,
  loading,
  error,
  onOpenConversation,
}: CustomersPageProps) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return customers;
    return customers.filter((c) =>
      c.name.toLowerCase().includes(q) ||
      (c.email ?? '').toLowerCase().includes(q) ||
      (c.phone ?? '').toLowerCase().includes(q) ||
      c.apps.some((app) => app.toLowerCase().includes(q)),
    );
  }, [customers, query]);

  return (
    <section className="apps-page" aria-labelledby="customers-heading">
      <header className="apps-header">
        <div>
          <h1 id="customers-heading">Customers</h1>
          <p>Authorized customers from your connected applications.</p>
        </div>
        <div className="apps-form" style={{ width: 'min(320px, 100%)', margin: 0 }}>
          <label>
            <span className="sr-only">Search customers</span>
            <input
              type="search"
              placeholder="Search name, email, or app..."
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        </div>
      </header>

      {error && (
        <p className="apps-error" role="alert">
          {error}
        </p>
      )}

      {loading ? (
        <div className="apps-card">
          <p>Loading customers...</p>
        </div>
      ) : !filtered.length ? (
        <div className="apps-card">
          <p>{query.trim() ? 'No customers match your search.' : 'No authorized customers yet.'}</p>
        </div>
      ) : (
        <div className="apps-grid">
          {filtered.map((customer) => (
            <article className="apps-card" key={customer.customerId}>
              <h2>{customer.name}</h2>
              <p>{customer.email || customer.phone || 'No verified contact on file'}</p>
              <dl>
                <dt>Apps</dt>
                <dd>{customer.apps.length ? customer.apps.join(', ') : 'Unknown app'}</dd>
                <dt>Open</dt>
                <dd>{customer.openConversations}</dd>
                <dt>Total</dt>
                <dd>{customer.totalConversations}</dd>
                <dt>Last active</dt>
                <dd>{formatDateTime(customer.lastActiveAt)}</dd>
              </dl>
              <button
                type="button"
                onClick={() => onOpenConversation(customer.latestConversationId)}
              >
                Open in Inbox
              </button>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
