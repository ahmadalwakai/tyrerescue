'use client';

import { useState } from 'react';
import { Box, Button, Flex, Heading, Link, Text, VStack } from '@chakra-ui/react';
import { colorTokens as c } from '@/lib/design-tokens';

export interface PhoneTestStatus {
  number: string;
  numberE164: string;
  websiteReady: boolean;
  iphoneRingingReady: boolean;
  ringSeconds: number;
  appDevices: number | null;
  myDevices: number | null;
  lastCallAt: string | null;
  callsToday: number | null;
}

const GREEN = '#22C55E';
const RED = '#EF4444';

function since(iso: string | null): string {
  if (!iso) return 'No call has reached the system yet.';
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 1) return 'Last call reached the system just now.';
  if (minutes < 60) return `Last call reached the system ${minutes} min ago.`;
  return `Last call reached the system at ${new Date(iso).toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })}.`;
}

function Check({ ok, title, detail }: { ok: boolean | null; title: string; detail: string }) {
  return (
    <Flex gap={3} align="flex-start" py={3} borderTopWidth="1px" borderColor={c.border}>
      <Box mt="6px" w="10px" h="10px" flexShrink={0} borderRadius="full" bg={ok === null ? c.muted : ok ? GREEN : RED} />
      <Box>
        <Text color={c.text} fontWeight="600">{title}</Text>
        <Text color={c.muted} fontSize="sm">{detail}</Text>
      </Box>
    </Flex>
  );
}

const TESTS: { title: string; expect: string }[] = [
  { title: 'Call the number and answer on your iPhone', expect: 'Your iPhone shows the full call screen, even when locked. Answer: you hear the caller, they hear you. Every other phone stops ringing.' },
  { title: 'Call again and answer nowhere', expect: 'After the ring time the caller hears the voicemail greeting. Leave a short message: a Missed call alert comes at once, then a Voicemail alert with the words.' },
  { title: 'Call and hang up while it rings', expect: 'Every phone stops ringing, and a Missed call alert says how long they waited.' },
  { title: 'Call a customer back from the app', expect: 'The other phone shows 0131 287 7618, not your own number.' },
  { title: 'Look at the call log', expect: 'Each test call is there with who answered, how long, and what it cost.' },
];

export function PhoneTestClient({ status }: { status: PhoneTestStatus }) {
  const [ringing, setRinging] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const ringMyIphone = async () => {
    setRinging(true);
    setResult(null);
    try {
      const res = await fetch('/api/admin/phone/test-ring', { method: 'POST' });
      const data = await res.json().catch(() => ({})) as { devices?: number; delivered?: number; reasons?: string[]; error?: string };
      if (!res.ok) setResult(data.error ?? 'The test ring did not go out.');
      else if (!data.devices) setResult('No iPhone of yours is set up to ring. Open Assisted Chat on it, signed in, and allow calls.');
      else if (!data.delivered) setResult(`Apple did not accept the ring (${data.reasons?.join(', ') || 'no reason given'}).`);
      else setResult(`Ringing ${data.delivered} of your iPhone${data.delivered === 1 ? '' : 's'} now. It should show "Tyre Rescue test call".`);
    } catch {
      setResult('The test ring did not go out. Check the connection and try again.');
    } finally {
      setRinging(false);
    }
  };

  const ready = status.websiteReady && status.iphoneRingingReady && (status.appDevices ?? 0) > 0;

  return (
    <Box maxW="640px">
      <Heading size="lg" color={c.text}>Phone line test</Heading>
      <Text color={c.muted} mt={1}>
        This is our main number for calls and WhatsApp, so a test call here is a real call: it shows in the call
        log, and the AI receptionist answers it while its switch is on.
      </Text>

      <Link
        href={`tel:${status.numberE164}`}
        display="block"
        textDecoration="none"
        _hover={{ bg: c.card, textDecoration: 'none' }}
        mt={6}
        bg={c.surface}
        borderWidth="2px"
        borderColor={ready ? GREEN : c.accent}
        borderRadius="xl"
        px={{ base: 5, md: 8 }}
        py={{ base: 5, md: 7 }}
        _focusVisible={{ outline: `3px solid ${c.accent}`, outlineOffset: '3px' }}
        aria-label={`Call the test line, ${status.number}`}
      >
        <Text color={ready ? GREEN : c.accent} fontSize="sm" fontWeight="600">
          {ready ? 'Ready: tap to call' : 'Tap to call (not everything is ready yet, see below)'}
        </Text>
        <Text
          color={c.text}
          fontFamily="var(--font-display), sans-serif"
          fontSize={{ base: '56px', md: '80px' }}
          lineHeight="1"
          letterSpacing="0.02em"
          mt={2}
          style={{ fontVariantNumeric: 'tabular-nums' }}
        >
          {status.number}
        </Text>
        <Text color={c.muted} fontSize="sm" mt={2}>
          Call from any phone except the iPhone you want to answer on. Calls ring for {status.ringSeconds} seconds, then voicemail.
        </Text>
      </Link>

      <Box mt={8}>
        <Text color={c.text} fontWeight="700" mb={1}>Is it ready?</Text>
        <Check
          ok={status.websiteReady}
          title="The website answers the line"
          detail={status.websiteReady ? 'The Vonage settings are in place.' : 'Waiting for the Vonage settings (application, key, signature secret, number).'}
        />
        <Check
          ok={status.iphoneRingingReady}
          title="The website can ring iPhones"
          detail={status.iphoneRingingReady ? 'The Apple push key is in place.' : 'Waiting for the Apple push key.'}
        />
        <Check
          ok={status.appDevices === null ? null : status.appDevices > 0}
          title="iPhones that will ring"
          detail={status.appDevices === null
            ? 'Not known until the phone tables are in the database.'
            : `${status.appDevices} in total, ${status.myDevices ?? 0} of them yours. An iPhone joins when Assisted Chat is opened on it, signed in.`}
        />
        <Check
          ok={status.lastCallAt ? true : null}
          title="Calls reaching the system"
          detail={`${since(status.lastCallAt)}${status.callsToday !== null ? ` ${status.callsToday} today.` : ''}`}
        />
      </Box>

      <Box mt={8} bg={c.surface} borderRadius="xl" p={5}>
        <Text color={c.text} fontWeight="700">Ring my iPhone, with nobody on the line</Text>
        <Text color={c.muted} fontSize="sm" mt={1}>
          Checks the path from the website to your iPhone&apos;s call screen without making a real call.
        </Text>
        <Button mt={4} bg={c.accent} color="white" _hover={{ bg: c.accentHover }} onClick={() => void ringMyIphone()} loading={ringing}>
          Ring my iPhone
        </Button>
        {result && <Text color={c.text} fontSize="sm" mt={3} role="status">{result}</Text>}
      </Box>

      <Box mt={8}>
        <Text color={c.text} fontWeight="700" mb={2}>Tests, in this order</Text>
        <VStack align="stretch" gap={0}>
          {TESTS.map((test, index) => (
            <Flex key={test.title} gap={4} py={4} borderTopWidth="1px" borderColor={c.border}>
              <Text color={c.accent} fontFamily="var(--font-display), sans-serif" fontSize="2xl" lineHeight="1" minW="24px">{index + 1}</Text>
              <Box>
                <Text color={c.text} fontWeight="600">{test.title}</Text>
                <Text color={c.muted} fontSize="sm" mt={1}>{test.expect}</Text>
              </Box>
            </Flex>
          ))}
        </VStack>
      </Box>

      <Text color={c.muted} fontSize="sm" mt={6} mb={10}>
        Calls, voicemail and the call log are in <Link href="/admin/phone" color={c.accent}>Phone</Link>.
      </Text>
    </Box>
  );
}
