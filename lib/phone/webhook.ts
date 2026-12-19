import { after, NextResponse } from 'next/server';
import { sendAdminOpsPush } from '@/lib/notifications/admin-ops-push';
import { verifyVonageWebhook } from './auth';
import { getPhoneConfig, isOurWebhookQuery, type PhoneConfig } from './config';
import {
  handleAnswer, handleEvent, handleInput, handleLegAnswer, handleLiveEvent, handleRecording, handleTranscription, sweepStuckCalls,
  type FlowDeps,
} from './flow';
import {
  ASSISTANT_STEPS, RECEPTIONIST_STEPS, assistantStartNcco, receptionistStartNcco, unavailableNcco, voicemailNcco,
  type AssistantStep, type Ncco, type ReceptionistStep,
} from './ncco';
import { textLocationLink } from './assistant-link';
import { liveParts } from './live/socket';
import { claudeBriefAnswerer, claudeReceptionist } from './receptionist-claude';
import { withReceptionistSwitch } from './receptionist-switch';
import { vonageVoiceApi } from './vonage-api';
import { apnsVoipPusher } from './voip-push';

export const VONAGE_HOOKS = ['answer', 'event', 'leg-answer', 'input', 'recording', 'transcription'] as const;
export type VonageHook = (typeof VONAGE_HOOKS)[number];

/** Hooks whose reply is the next steps for the call. */
const NCCO_HOOKS = new Set<VonageHook>(['answer', 'leg-answer', 'input']);

export function productionDeps(config: PhoneConfig): FlowDeps {
  return {
    config,
    api: vonageVoiceApi(config),
    push: sendAdminOpsPush,
    voip: apnsVoipPusher(config.appBundleId),
    assistantLink: textLocationLink,
    receptionist: claudeReceptionist(),
    briefAnswer: claudeBriefAnswerer(),
    currentConfig: async () => {
      const fromEnv = getPhoneConfig();
      return fromEnv ? withReceptionistSwitch(fromEnv) : config;
    },
    live: liveParts() !== null,
    defer: (task) => after(() => task().catch((error: unknown) => {
      console.error('[phone] background step failed', error instanceof Error ? error.message : 'unknown error');
    })),
  };
}

/** The sweep, run after a response: from the cron, and while the panel is open. */
export function sweepLater(config: PhoneConfig): void {
  after(() => withReceptionistSwitch(config).then((live) => sweepStuckCalls(productionDeps(live))).then(() => undefined, (error: unknown) => {
    console.error('[phone] sweep failed', error instanceof Error ? error.message : 'unknown error');
  }));
}

function ncco(steps: Ncco): NextResponse {
  return NextResponse.json(steps, { headers: { 'Cache-Control': 'no-store' } });
}

/** One entry point for every Vonage voice webhook: signature first, then the call flow. */
export async function handleVonageWebhook(hook: VonageHook, request: Request): Promise<Response> {
  const config = getPhoneConfig();
  if (!config) return new NextResponse(null, { status: 503 });

  const raw = await request.text();
  const check = await verifyVonageWebhook(config, request.headers.get('authorization'), raw);
  // Vonage says an unsigned webhook can happen after an internal error of
  // theirs, and that a 5xx makes them retry it signed.
  if (check === 'missing') return new NextResponse(null, { status: 503 });
  if (check === 'invalid') return new NextResponse(null, { status: 401 });

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    return new NextResponse(null, { status: 400 });
  }
  const query = Object.fromEntries(new URL(request.url).searchParams.entries());
  // Which call, leg and staff member a webhook is about comes from a URL we signed.
  if (!isOurWebhookQuery(config, hook, query)) return new NextResponse(null, { status: 401 });
  // The AI receptionist's switch in the app, read once the webhook is known to be Vonage's.
  const deps = productionDeps(await withReceptionistSwitch(config));

  try {
    switch (hook) {
      case 'answer': return ncco(await handleAnswer(deps, body));
      case 'leg-answer': return ncco(await handleLegAnswer(deps, query));
      case 'input': return ncco(await handleInput(deps, query, body));
      case 'event': {
        // The live receptionist's socket: its reply can be the caller's next steps.
        if (query.kind === 'live') {
          const steps = await handleLiveEvent(deps, query, body);
          return steps ? ncco(steps) : new NextResponse(null, { status: 204 });
        }
        await handleEvent(deps, query, body);
        break;
      }
      case 'recording': await handleRecording(deps, query, body); break;
      case 'transcription': await handleTranscription(deps, query, body); break;
    }
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    console.error(`[phone] ${hook} webhook failed`, error instanceof Error ? error.message : 'unknown error');
    // A caller must hear something rather than dead air: at the start, and at the menu.
    if (hook === 'answer') return ncco(unavailableNcco());
    if (hook === 'input' && (query.mode === 'menu' || query.mode === 'menu-again')) return ncco(unavailableNcco());
    // Talking to the virtual assistant or the AI receptionist: a message after the tone rather than silence.
    const talking = ASSISTANT_STEPS.includes(query.mode as AssistantStep) || RECEPTIONIST_STEPS.includes(query.mode as ReceptionistStep);
    if (hook === 'input' && talking && query.call) {
      return ncco(voicemailNcco(config, query.call));
    }
    if (NCCO_HOOKS.has(hook)) return ncco([]);
    // The live receptionist's socket never opened: the turn-based one rather than an error
    // (which would end the call). Closed mid-call and we can't tell how far it got: a
    // message after the tone rather than cutting the caller off.
    if (hook === 'event' && query.kind === 'live' && query.call) {
      if (body.status === 'disconnected') return ncco(voicemailNcco(config, query.call));
      return ncco(deps.receptionist ? receptionistStartNcco(config, query.call) : assistantStartNcco(config, query.call));
    }
    // Vonage sends a recording or a transcript once, and tries again only after 503
    // (or 429/502/504), never after 500: without this a database hiccup loses it.
    // Saving either twice is harmless (the alert goes once). A taken call's recording
    // comes to the event webhook, so a recording there is retried the same way.
    if (hook === 'recording' || hook === 'transcription') return new NextResponse(null, { status: 503 });
    if (hook === 'event' && typeof body.recording_url === 'string') return new NextResponse(null, { status: 503 });
    return new NextResponse(null, { status: 500 });
  }
}
