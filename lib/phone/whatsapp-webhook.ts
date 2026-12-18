import { after, NextResponse } from 'next/server';
import { sendAdminOpsPush, type AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import { verifyVonageWebhook } from './auth';
import { getPhoneConfig, type PhoneConfig } from './config';
import { applyStatus, parseInbound, parseStatus, previewText, saveInbound, senderLabel } from './whatsapp';

/** Vonage Messages webhooks: a customer's message (inbound) and what happened to ours (status). */
export const WHATSAPP_HOOKS = ['inbound', 'status'] as const;
export type WhatsAppHook = (typeof WHATSAPP_HOOKS)[number];

export interface WhatsAppWebhookDeps {
  config: PhoneConfig | null;
  push: (input: AdminOpsPushInput) => Promise<unknown>;
  /** Runs work after the response, so Vonage is not kept waiting. */
  defer: (task: () => Promise<unknown>) => void;
}

export function productionWhatsAppDeps(): WhatsAppWebhookDeps {
  return {
    config: getPhoneConfig(),
    push: sendAdminOpsPush,
    defer: (task) => after(() => task().then(() => undefined, (error: unknown) => {
      console.error('[whatsapp] background step failed', error instanceof Error ? error.message : 'unknown error');
    })),
  };
}

// Vonage asks for a 200 to every Messages webhook it sends.
const OK = () => new NextResponse(null, { status: 200 });

export async function handleWhatsAppWebhook(hook: WhatsAppHook, request: Request, deps: WhatsAppWebhookDeps): Promise<Response> {
  const config = deps.config;
  if (!config) return new NextResponse(null, { status: 503 });

  const raw = await request.text();
  const check = await verifyVonageWebhook(config, request.headers.get('authorization'), raw);
  // As with the voice webhooks: an unsigned one is sent again, signed, after a 5xx.
  if (check === 'missing') return new NextResponse(null, { status: 503 });
  if (check === 'invalid') return new NextResponse(null, { status: 401 });

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new NextResponse(null, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  try {
    if (hook === 'inbound') {
      const message = parseInbound(body);
      // Not a WhatsApp message (another channel, or nothing we can read): nothing to keep.
      if (!message) return OK();
      const isNew = await saveInbound(message);
      if (isNew) {
        deps.defer(() => deps.push({
          kind: 'whatsapp_message',
          title: `WhatsApp from ${senderLabel(message)}`,
          body: previewText(message),
          data: { contact: message.contact },
        }));
      }
      return OK();
    }
    const update = parseStatus(body);
    if (update) await applyStatus(update);
    return OK();
  } catch (error) {
    console.error(`[whatsapp] ${hook} webhook failed`, error instanceof Error ? error.message : 'unknown error');
    // Vonage sends it again after an error, so a database hiccup loses nothing. Saving twice is harmless.
    return new NextResponse(null, { status: 500 });
  }
}
