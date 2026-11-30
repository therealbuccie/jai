export const CUSTOMER_EMAIL_EVENT_TYPES = [
  'request_created',
  'human_assigned',
  'progress_update',
  'offline_agent_reply',
  'resolved',
  'reopened',
] as const;

export type CustomerEmailEventType = typeof CUSTOMER_EMAIL_EVENT_TYPES[number];
export type CustomerEmailProvider = 'resend';

export type CustomerEmailDelivery = {
  id: string;
  event_type: CustomerEmailEventType;
  provider: CustomerEmailProvider;
  recipient_email: string;
  app_name: string;
  support_reference: string;
  return_url: string;
  sender_email: string | null;
  sender_name: string | null;
};

export type CustomerEmailMessage = {
  from: string;
  to: string;
  subject: string;
  text: string;
};

export interface CustomerEmailTransport {
  send(message: CustomerEmailMessage): Promise<{ accepted: boolean; permanentFailure: boolean }>;
}

export class ResendTransport implements CustomerEmailTransport {
  constructor(private readonly apiKey: string) {}
  async send(message: CustomerEmailMessage) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: message.from, to: [message.to], subject: message.subject, text: message.text }),
    });
    const permanentFailure = response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status);
    await response.body?.cancel();
    return { accepted: response.ok, permanentFailure };
  }
}

const copy: Record<CustomerEmailEventType, { subject: string; text: string }> = {
  request_created: { subject: 'We received your support request', text: 'We received your support request and JAI is reviewing it.' },
  human_assigned: { subject: 'A support agent has joined your conversation', text: 'A member of the support team has joined your conversation.' },
  progress_update: { subject: 'An update on your support request', text: 'There is an update on your support request.' },
  offline_agent_reply: { subject: 'You have a new support reply', text: 'A member of the support team has replied to your conversation.' },
  resolved: { subject: 'Your support request has been resolved', text: 'Your support request has been marked resolved.' },
  reopened: { subject: 'Your support request has been reopened', text: 'Your support request is open again.' },
};

export function renderCustomerEmail(delivery: CustomerEmailDelivery, centralFrom: string, centralName: string | null): CustomerEmailMessage {
  const item = copy[delivery.event_type];
  const name = delivery.sender_name || centralName || delivery.app_name;
  const email = delivery.sender_email || centralFrom;
  const appName = delivery.app_name.replace(/[\r\n]/g, ' ').trim();
  return {
    from: `${name.replace(/[\r\n<>]/g, ' ').trim()} <${email}>`,
    to: delivery.recipient_email,
    subject: `${appName}: ${item.subject}`.slice(0, 180),
    text: `${appName}\n\n${item.text}\n\nSupport reference: ${delivery.support_reference}\n\nReturn to your support request: ${delivery.return_url}`,
  };
}
