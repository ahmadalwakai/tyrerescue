import { after, NextResponse } from 'next/server';
import { sendAdminOpsPush, type AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import { verifyVonageWebhook } from './auth';
import { getPhoneConfig, type PhoneConfig } from './config';
import { vonageVoiceApi } from './vonage-api';
import { applyStatus, contactNumber, copyMedia, parseInbound, parseStatus, previewText, saveInbound, senderLabel } from './whatsapp';
import { productionWhatsAppReceptionist } from './whatsapp-receptionist';

/** Vonage Messages webhooks: a customer's message (inbound) and what happened to ours (status). */
export const WHATSAPP_HOOKS = ['inbound', 'status'] as const;
export type WhatsAppHook = (typeof WHATSAPP_HOOKS)[number];

export interface WhatsAppWebhookDeps {
  config: PhoneConfig | null;
  push: (input: AdminOpsPushInput) => Promise<unknown>;
  /** Downloads a file Vonage holds for us (with our application's token). */
  fetchFile: (url: string) => Promise<Response>;
  /** Runs work after the response, so Vonage is not kept waiting. */
  defer: (task: () => Promise<unknown>) => void;
  /** The AI receptionist, woken by each customer message; missing while it is off. */
  receptionist?: (contact: string, messageId: string) => Promise<unknown>;
}

export function productionWhatsAppDeps(): WhatsAppWebhookDeps {
  const config = getPhoneConfig();
  const fetchFile = (url: string) => (config ? vonageVoiceApi(config).fetchFile(url) : Promise.reject(new Error('phone system not set up')));
  return {
    config,
    push: sendAdminOpsPush,
    fetchFile,
    receptionist: config ? productionWhatsAppReceptionist(config, fetchFile, sendAdminOpsPush) : undefined,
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
      // Not a WhatsApp message (another channel, or nothing we can read), or not to our
      // number (should another be linked to the application one day): nothing to keep.
      if (!message) return OK();
      if (body.to !== undefined && contactNumber(body.to) !== config.number) return OK();
      const id = await saveInbound(message);
      if (id) {
        // Vonage deletes a photo or file after 48 hours: copy it now.
        const url = message.mediaUrl;
        if (url) deps.defer(() => copyMedia(deps.fetchFile, id, url));
        deps.defer(() => deps.push({
          kind: 'whatsapp_message',
          title: `WhatsApp from ${senderLabel(message)}`,
          body: previewText(message),
          data: { contact: message.contact },
        }));
        const receptionist = deps.receptionist;
        if (receptionist) deps.defer(() => receptionist(message.contact, id));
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
