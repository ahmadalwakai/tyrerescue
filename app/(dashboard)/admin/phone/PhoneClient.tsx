'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Box, Button, Flex, Heading, HStack, Input, Spinner, Text, VStack } from '@chakra-ui/react';
import type { VonageClient } from '@vonage/client-sdk';
import NextLink from 'next/link';
import { colorTokens as c, inputProps } from '@/lib/design-tokens';

type Connection = 'off' | 'connecting' | 'ready' | 'error';
type Filter = 'all' | 'missed' | 'voicemail' | 'answered' | 'outbound';

/** Renew the line token this long before it runs out. */
const RENEW_EARLY_SECONDS = 3 * 60;

interface SessionInfo {
  token: string;
  expiresInSeconds: number;
  region: 'EU';
  number: string;
  ringSeconds: number;
  staff: { id: string; label: string; rings: boolean }[];
}

interface CallItem {
  id: string;
  direction: 'inbound' | 'outbound';
  status: 'ringing' | 'answered' | 'completed' | 'voicemail' | 'missed' | 'failed';
  from: string | null;
  to: string | null;
  answeredBy: string | null;
  startedAt: string;
  durationSeconds: number | null;
  cost: number | null;
  hasVoicemail: boolean;
  voicemailSeconds: number | null;
  hasRecording: boolean;
  recordingSeconds: number | null;
  transcript: string | null;
  transcriptStatus: string | null;
  handledAt: string | null;
  department: Department | null;
}

type Department = 'emergency' | 'garage' | 'enquiry';

/** What the caller pressed at the menu. */
const DEPARTMENTS: Record<Department, string> = {
  emergency: 'Pressed 1: Emergency mobile fitting',
  garage: 'Pressed 2: Garage appointment',
  enquiry: 'Pressed 3: General enquiry',
};

interface LiveCall {
  id: string;
  from: string | null;
  /** The leg that rang this panel: the same id the browser's call has. */
  panelLegUuid: string | null;
  answeredSlot: string | null;
  department: Department | null;
}

interface Invite { callId: string; from: string }

interface Active {
  callId: string;
  direction: 'inbound' | 'outbound';
  number: string;
  startedAt: number;
  muted: boolean;
}

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All calls' },
  { value: 'missed', label: 'Missed' },
  { value: 'voicemail', label: 'Voicemail' },
  { value: 'answered', label: 'Answered' },
  { value: 'outbound', label: 'Made from here' },
];

const STATUS: Record<CallItem['status'], { label: string; color: string }> = {
  ringing: { label: 'Ringing', color: c.accent },
  answered: { label: 'On the line', color: '#22C55E' },
  completed: { label: 'Answered', color: '#22C55E' },
  voicemail: { label: 'Voicemail', color: '#A855F7' },
  missed: { label: 'Missed', color: '#EF4444' },
  failed: { label: 'No answer', color: c.muted },
};

/** 07700 900123, 0131 287 7618: the same grouping the server uses. */
function formatNumber(e164: string | null | undefined): string {
  const value = (e164 ?? '').replace(/^\+/, '');
  if (!/^44\d{10}$/.test(value)) return value || 'Withheld';
  const national = `0${value.slice(2)}`;
  if (national.startsWith('02')) return `${national.slice(0, 3)} ${national.slice(3, 7)} ${national.slice(7)}`;
  if (/^(01\d1|011|0[38])/.test(national)) return `${national.slice(0, 4)} ${national.slice(4, 7)} ${national.slice(7)}`;
  return `${national.slice(0, 5)} ${national.slice(5)}`;
}

function toE164(input: string): string | null {
  let digits = input.replace(/[\s().-]/g, '').replace(/^\+/, '');
  if (!/^\d+$/.test(digits)) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 11) digits = `44${digits.slice(1)}`;
  return /^44\d{10}$/.test(digits) ? digits : null;
}

function clock(seconds: number | null): string {
  if (seconds === null) return '';
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function when(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === today.toDateString()
    ? time
    : `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

/** The UK ringing cadence, played in this browser while a call waits. */
class Ringer {
  private context: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  unlock(): void {
    if (!this.context) this.context = new AudioContext();
    void this.context.resume();
  }

  start(): void {
    if (this.timer || !this.context) return;
    const burst = (at: number) => {
      const ctx = this.context!;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.12, at + 0.02);
      gain.gain.setValueAtTime(0.12, at + 0.38);
      gain.gain.linearRampToValueAtTime(0, at + 0.4);
      gain.connect(ctx.destination);
      for (const frequency of [400, 450]) {
        const tone = ctx.createOscillator();
        tone.frequency.value = frequency;
        tone.connect(gain);
        tone.start(at);
        tone.stop(at + 0.4);
      }
    };
    const ring = () => {
      const now = this.context!.currentTime + 0.05;
      burst(now);
      burst(now + 0.6);
    };
    ring();
    this.timer = setInterval(ring, 3000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export function PhoneClient() {
  const clientRef = useRef<VonageClient | null>(null);
  const ringerRef = useRef<Ringer | null>(null);
  const wantOnline = useRef(false);
  const [connection, setConnection] = useState<Connection>('off');
  const [info, setInfo] = useState<Omit<SessionInfo, 'token' | 'expiresInSeconds'> | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [active, setActive] = useState<Active | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [dial, setDial] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [calls, setCalls] = useState<CallItem[] | null>(null);
  const [ringing, setRinging] = useState<LiveCall[]>([]);
  const [live, setLive] = useState<LiveCall[]>([]);
  const [playing, setPlaying] = useState<string | null>(null);

  const loadCalls = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/phone/calls?filter=${filter}`, { cache: 'no-store' });
      if (res.status === 503) {
        setSetupError('The phone system is not set up yet on this site.');
        setCalls([]);
        return;
      }
      if (!res.ok) return;
      const data = await res.json() as { calls: CallItem[]; ringing: LiveCall[]; active: LiveCall[] };
      setCalls(data.calls);
      setRinging(data.ringing);
      setLive(data.active);
    } catch {
      // The next poll tries again.
    }
  }, [filter]);

  // The Vonage listeners are set up once; they reach the latest versions through refs.
  const loadCallsRef = useRef(loadCalls);
  const connectRef = useRef<() => Promise<void>>(async () => undefined);
  const renewRef = useRef<() => Promise<void>>(async () => undefined);
  const renewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { loadCallsRef.current = loadCalls; }, [loadCalls]);

  useEffect(() => {
    const tick = () => void loadCalls();
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, invite || active ? 2500 : 10000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [loadCalls, invite, active]);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  /** Signed out (token expired or the network dropped): sign in again shortly. */
  const reconnectSoon = useCallback((delayMs: number) => {
    if (!wantOnline.current) return;
    setTimeout(() => { if (wantOnline.current) void connectRef.current(); }, delayMs);
  }, []);

  /** Renews the line's short token a few minutes before it runs out. */
  const renewIn = useCallback((seconds: number) => {
    if (renewTimer.current) clearTimeout(renewTimer.current);
    renewTimer.current = setTimeout(() => { void renewRef.current(); }, Math.max(30, seconds - RENEW_EARLY_SECONDS) * 1000);
  }, []);

  /** Signed out, or no longer allowed the line (suspended): this browser leaves it. */
  const leaveLine = useCallback(async (message: string) => {
    wantOnline.current = false;
    if (renewTimer.current) clearTimeout(renewTimer.current);
    ringerRef.current?.stop();
    try { await clientRef.current?.deleteSession(); } catch { /* already signed out */ }
    setConnection('error');
    setSetupError(message);
  }, []);

  const renew = useCallback(async () => {
    const client = clientRef.current;
    if (!wantOnline.current || !client) return;
    try {
      const res = await fetch('/api/admin/phone/session', { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        await leaveLine('This browser is no longer signed in to the phone line. Sign in again to use it.');
        return;
      }
      if (!res.ok) throw new Error(`session ${res.status}`);
      const session = await res.json() as SessionInfo;
      await client.refreshSession(session.token);
      renewIn(session.expiresInSeconds);
    } catch {
      // Try again in a minute; if the token runs out first, the session error reconnects.
      renewIn(RENEW_EARLY_SECONDS + 60);
    }
  }, [leaveLine, renewIn]);
  useEffect(() => { renewRef.current = renew; }, [renew]);

  const connect = useCallback(async () => {
    setConnection('connecting');
    try {
      const res = await fetch('/api/admin/phone/session', { cache: 'no-store' });
      if (!res.ok) {
        wantOnline.current = false;
        setConnection('error');
        setSetupError(res.status === 503 ? 'The phone system is not set up yet on this site.' : 'Could not sign this browser in to the phone line.');
        return;
      }
      const session = await res.json() as SessionInfo;
      setInfo({ region: session.region, number: session.number, ringSeconds: session.ringSeconds, staff: session.staff });
      let client = clientRef.current;
      if (!client) {
        const { VonageClient } = await import('@vonage/client-sdk');
        client = new VonageClient({ region: 'EU' });
        clientRef.current = client;
        client.on('callInvite', (callId, from) => {
          setInvite({ callId, from });
          ringerRef.current?.start();
          void loadCallsRef.current();
        });
        client.on('callInviteCancel', (callId) => {
          setInvite((current) => (current?.callId === callId ? null : current));
          ringerRef.current?.stop();
        });
        client.on('callHangup', (callId) => {
          setActive((current) => (current?.callId === callId ? null : current));
          setInvite((current) => (current?.callId === callId ? null : current));
          ringerRef.current?.stop();
          void loadCallsRef.current();
        });
        client.on('sessionError', () => {
          setConnection('error');
          reconnectSoon(3000);
        });
      }
      await client.createSession(session.token);
      renewIn(session.expiresInSeconds);
      setSetupError(null);
      setConnection('ready');
    } catch {
      setConnection('error');
      reconnectSoon(5000);
    }
  }, [reconnectSoon, renewIn]);
  useEffect(() => { connectRef.current = connect; }, [connect]);

  const goOnline = () => {
    if (!ringerRef.current) ringerRef.current = new Ringer();
    ringerRef.current.unlock();
    wantOnline.current = true;
    void connect();
  };

  const goOffline = async () => {
    wantOnline.current = false;
    if (renewTimer.current) clearTimeout(renewTimer.current);
    ringerRef.current?.stop();
    try { await clientRef.current?.deleteSession(); } catch { /* already signed out */ }
    setConnection('off');
  };

  useEffect(() => () => {
    wantOnline.current = false;
    if (renewTimer.current) clearTimeout(renewTimer.current);
    ringerRef.current?.stop();
    void clientRef.current?.deleteSession().catch(() => undefined);
  }, []);

  /** The ringing call behind an invite; the newest while its leg id is not known yet. */
  const ringingCallFor = (callId: string): LiveCall | undefined =>
    ringing.find((call) => call.panelLegUuid === callId) ?? ringing[0];

  const answer = async () => {
    if (!invite || !clientRef.current) return;
    ringerRef.current?.stop();
    const number = ringingCallFor(invite.callId)?.from ?? invite.from;
    try {
      await clientRef.current.answer(invite.callId);
      setActive({ callId: invite.callId, direction: 'inbound', number, startedAt: Date.now(), muted: false });
      setInvite(null);
      void loadCalls();
    } catch {
      setNotice('Could not answer: someone else may have picked it up.');
      setInvite(null);
    }
  };

  const decline = async () => {
    if (!invite || !clientRef.current) return;
    ringerRef.current?.stop();
    await clientRef.current.reject(invite.callId).catch(() => undefined);
    setInvite(null);
  };

  const hangUp = async () => {
    if (!active || !clientRef.current) return;
    await clientRef.current.hangup(active.callId).catch(() => undefined);
    setActive(null);
    void loadCalls();
  };

  const toggleMute = async () => {
    if (!active || !clientRef.current) return;
    try {
      if (active.muted) await clientRef.current.unmute(active.callId);
      else await clientRef.current.mute(active.callId);
      setActive({ ...active, muted: !active.muted });
    } catch {
      setNotice('Could not change the microphone.');
    }
  };

  const callOut = async () => {
    const to = toE164(dial);
    if (!to) {
      setNotice('Type a UK number, e.g. 07700 900123.');
      return;
    }
    if (!clientRef.current || connection !== 'ready') {
      setNotice('Turn the phone on first.');
      return;
    }
    setNotice(null);
    try {
      const callId = await clientRef.current.serverCall({ to, origin: 'panel' });
      setActive({ callId, direction: 'outbound', number: to, startedAt: Date.now(), muted: false });
      setDial('');
    } catch {
      setNotice('The call did not start. Check the number and try again.');
    }
  };

  const transfer = async (staffId: string, label: string) => {
    // The call this browser is on: matched by its own call id, else the only one the panel answered.
    const panelCalls = live.filter((call) => call.answeredSlot === 'panel');
    const target = live.find((call) => call.panelLegUuid === active?.callId)
      ?? (panelCalls.length === 1 ? panelCalls[0] : undefined);
    if (!target) {
      setNotice(panelCalls.length > 1
        ? 'More than one call is on the panel; could not tell which one to pass on.'
        : 'No call in progress to pass on.');
      return;
    }
    setNotice(`Ringing ${label}… stay on until they press 1, then hang up.`);
    const res = await fetch(`/api/admin/phone/calls/${target.id}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staffId }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({})) as { error?: string };
      setNotice(data.error ?? 'The transfer did not start.');
    }
  };

  const markHandled = async (id: string) => {
    await fetch(`/api/admin/phone/calls/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handled: true }),
    });
    void loadCalls();
  };

  const callBack = (number: string | null) => {
    if (!number) return;
    setDial(formatNumber(number));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const statusText = {
    off: 'Off: this browser will not ring.',
    connecting: 'Turning on…',
    ready: 'On: this browser rings for every call.',
    error: 'Reconnecting…',
  }[connection];

  return (
    <Box maxW="960px">
      <Flex justify="space-between" align={{ base: 'flex-start', md: 'center' }} direction={{ base: 'column', md: 'row' }} gap={3} mb={6}>
        <Box>
          <Heading size="lg" color={c.text}>Phone</Heading>
          <Text color={c.muted} mt={1}>
            {info ? `Line ${info.number}. ` : ''}Calls ring here and on the Assisted Chat iPhones together; after {info?.ringSeconds ?? 25} seconds they go to voicemail.
            {' '}<NextLink href="/admin/phone/test" style={{ color: c.accent }}>Test page</NextLink>
          </Text>
        </Box>
        <HStack gap={3}>
          <HStack gap={2}>
            <Box w="10px" h="10px" borderRadius="full" bg={connection === 'ready' ? '#22C55E' : connection === 'off' ? c.muted : c.accent} />
            <Text color={c.text} fontSize="sm">{statusText}</Text>
          </HStack>
          {connection === 'off' ? (
            <Button bg={c.accent} color="white" _hover={{ bg: c.accentHover }} onClick={goOnline}>Turn phone on</Button>
          ) : (
            <Button variant="outline" borderColor={c.border} color={c.text} onClick={() => void goOffline()}>Turn off</Button>
          )}
        </HStack>
      </Flex>

      {setupError && (
        <Box bg={c.card} borderWidth="1px" borderColor={c.border} borderRadius="md" p={4} mb={4}>
          <Text color={c.text}>{setupError}</Text>
        </Box>
      )}

      {invite && (
        <Box bg="#14532D" borderWidth="2px" borderColor="#22C55E" borderRadius="lg" p={5} mb={4} role="alert">
          <Text color="#BBF7D0" fontSize="sm">Incoming call</Text>
          <Text color="white" fontSize="2xl" fontWeight="700" mt={1}>{formatNumber(ringingCallFor(invite.callId)?.from ?? null)}</Text>
          {(() => {
            const department = ringingCallFor(invite.callId)?.department;
            return department ? <Text color="#FDE68A" fontSize="md" fontWeight="700" mt={1}>{DEPARTMENTS[department]}</Text> : null;
          })()}
          <HStack gap={3} mt={4}>
            <Button bg="#22C55E" color="#052E16" fontWeight="700" size="lg" onClick={() => void answer()}>Answer</Button>
            <Button bg="#7F1D1D" color="white" size="lg" onClick={() => void decline()}>Decline</Button>
          </HStack>
          <Text color="#BBF7D0" fontSize="xs" mt={3}>Decline stops it ringing here; the mobiles keep ringing, then voicemail.</Text>
        </Box>
      )}

      {active && (
        <Box bg={c.card} borderWidth="2px" borderColor="#22C55E" borderRadius="lg" p={5} mb={4}>
          <Text color={c.muted} fontSize="sm">{active.direction === 'inbound' ? 'On a call with' : 'Calling'}</Text>
          <Flex align="baseline" gap={3} mt={1}>
            <Text color={c.text} fontSize="2xl" fontWeight="700">{formatNumber(active.number)}</Text>
            <Text color={c.muted} fontVariantNumeric="tabular-nums">{clock((now - active.startedAt) / 1000)}</Text>
          </Flex>
          <HStack gap={3} mt={4} flexWrap="wrap">
            <Button variant="outline" borderColor={c.border} color={c.text} onClick={() => void toggleMute()}>
              {active.muted ? 'Unmute' : 'Mute'}
            </Button>
            <Button bg="#B91C1C" color="white" _hover={{ bg: '#991B1B' }} onClick={() => void hangUp()}>Hang up</Button>
          </HStack>
          {active.direction === 'inbound' && info && info.staff.length > 0 && (
            <Box mt={4}>
              <Text color={c.muted} fontSize="sm" mb={2}>Pass the call to</Text>
              <HStack gap={2} flexWrap="wrap">
                {info.staff.map((member) => (
                  <Button key={member.id} size="sm" variant="outline" borderColor={c.border} color={c.text}
                    _hover={{ borderColor: c.accent, color: c.accent }}
                    onClick={() => void transfer(member.id, member.label)}>
                    {member.label}
                  </Button>
                ))}
              </HStack>
            </Box>
          )}
        </Box>
      )}

      {notice && (
        <Box bg={c.surface} borderWidth="1px" borderColor={c.border} borderRadius="md" p={3} mb={4}>
          <Flex justify="space-between" gap={3}>
            <Text color={c.text} fontSize="sm">{notice}</Text>
            <Button size="xs" variant="ghost" color={c.muted} onClick={() => setNotice(null)}>Close</Button>
          </Flex>
        </Box>
      )}

      <Box bg={c.card} borderWidth="1px" borderColor={c.border} borderRadius="md" p={4} mb={6}>
        <Text color={c.muted} fontSize="sm" mb={2}>Make a call (shows our number to the customer)</Text>
        <form onSubmit={(event) => { event.preventDefault(); void callOut(); }}>
          <Flex gap={3}>
            <Input {...inputProps} height="44px" value={dial} inputMode="tel" placeholder="07700 900123"
              onChange={(event) => setDial(event.target.value)} aria-label="Number to call" />
            <Button type="submit" height="44px" bg={c.accent} color="white" _hover={{ bg: c.accentHover }}
              disabled={Boolean(active)}>
              Call
            </Button>
          </Flex>
        </form>
      </Box>

      <Flex gap={2} mb={4} flexWrap="wrap">
        {FILTERS.map((item) => (
          <Button key={item.value} size="sm" onClick={() => setFilter(item.value)}
            bg={filter === item.value ? c.accent : c.card} color={filter === item.value ? 'white' : c.text}
            borderWidth="1px" borderColor={filter === item.value ? c.accent : c.border}>
            {item.label}
          </Button>
        ))}
      </Flex>

      {calls === null ? (
        <VStack py={10}><Spinner /><Text color={c.muted}>Loading calls…</Text></VStack>
      ) : calls.length === 0 ? (
        <Box bg={c.card} borderWidth="1px" borderColor={c.border} borderRadius="md" p={8} textAlign="center">
          <Text color={c.muted}>No calls here yet.</Text>
        </Box>
      ) : (
        <VStack gap={2} align="stretch">
          {calls.map((call) => {
            const other = call.direction === 'inbound' ? call.from : call.to;
            // The virtual assistant took it: what it heard is shown instead of a message.
            const assistant = call.transcriptStatus?.startsWith('assistant') ?? false;
            const status = call.status === 'voicemail' && !call.hasVoicemail
              ? (assistant
                ? { label: call.transcript?.startsWith('AI receptionist call.') ? 'AI receptionist' : 'Virtual assistant', color: '#F59E0B' }
                : { label: 'Missed (no message)', color: '#EF4444' })
              : STATUS[call.status];
            const needsAction = call.direction === 'inbound' && (call.status === 'missed' || call.status === 'voicemail') && !call.handledAt;
            return (
              <Box key={call.id} bg={c.card} borderWidth="1px" borderColor={needsAction ? '#EF4444' : c.border} borderRadius="md" p={4}>
                <Flex justify="space-between" gap={3} flexWrap="wrap">
                  <Box>
                    <HStack gap={2}>
                      <Text color={c.text} fontWeight="700">{formatNumber(other)}</Text>
                      <Badge bg="transparent" color={status.color} borderWidth="1px" borderColor={status.color}>{status.label}</Badge>
                    </HStack>
                    {call.department && (
                      <Text color={c.text} fontSize="sm" mt={1}>{DEPARTMENTS[call.department]}</Text>
                    )}
                    <Text color={c.muted} fontSize="sm" mt={1}>
                      {call.direction === 'inbound' ? 'In' : 'Out'} · {when(call.startedAt)}
                      {call.durationSeconds ? ` · ${clock(call.durationSeconds)}` : ''}
                      {call.answeredBy ? ` · ${call.answeredBy}` : ''}
                      {call.cost ? ` · cost ${call.cost.toFixed(4)}` : ''}
                      {call.handledAt ? ' · dealt with' : ''}
                    </Text>
                  </Box>
                  <HStack gap={2} align="flex-start">
                    {other && (
                      <Button size="sm" variant="outline" borderColor={c.border} color={c.text} onClick={() => callBack(other)}>Call back</Button>
                    )}
                    {needsAction && (
                      <Button size="sm" variant="outline" borderColor={c.border} color={c.text} onClick={() => void markHandled(call.id)}>Dealt with</Button>
                    )}
                  </HStack>
                </Flex>
                {!call.hasVoicemail && assistant && call.transcript && (
                  <Box mt={3} borderTopWidth="1px" borderColor={c.border} pt={3}>
                    <Text color={c.text} fontSize="sm" whiteSpace="pre-line">{call.transcript}</Text>
                  </Box>
                )}
                {call.hasVoicemail && (
                  <Box mt={3} borderTopWidth="1px" borderColor={c.border} pt={3}>
                    {call.transcript ? (
                      <Text color={c.text} fontSize="sm">&ldquo;{call.transcript}&rdquo;</Text>
                    ) : (
                      <Text color={c.muted} fontSize="sm">
                        {call.transcriptStatus ? 'No transcript for this message.' : 'Transcript on its way…'}
                      </Text>
                    )}
                    {playing === call.id ? (
                      <audio controls autoPlay src={`/api/admin/phone/calls/${call.id}/voicemail`} style={{ marginTop: 8, width: '100%' }} />
                    ) : (
                      <Button size="xs" mt={2} variant="outline" borderColor={c.border} color={c.text} onClick={() => setPlaying(call.id)}>
                        Play message{call.voicemailSeconds ? ` (${clock(call.voicemailSeconds)})` : ''}
                      </Button>
                    )}
                  </Box>
                )}
                {call.hasRecording && (
                  <Box mt={3} borderTopWidth="1px" borderColor={c.border} pt={3}>
                    {playing === `recording:${call.id}` ? (
                      <audio controls autoPlay src={`/api/admin/phone/calls/${call.id}/recording`} style={{ width: '100%' }} />
                    ) : (
                      <Button size="xs" variant="outline" borderColor={c.border} color={c.text} onClick={() => setPlaying(`recording:${call.id}`)}>
                        Play call recording{call.recordingSeconds ? ` (${clock(call.recordingSeconds)})` : ''}
                      </Button>
                    )}
                  </Box>
                )}
              </Box>
            );
          })}
        </VStack>
      )}
    </Box>
  );
}
