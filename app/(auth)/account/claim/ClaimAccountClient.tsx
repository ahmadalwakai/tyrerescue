'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { signIn, signOut } from 'next-auth/react';
import NextLink from 'next/link';
import { Box, VStack, Text, Heading, Input, Button, Link as ChakraLink, Field } from '@chakra-ui/react';

import { colorTokens as c, inputProps } from '@/lib/design-tokens';
import type { ClaimView } from '@/lib/account/booking-claim-store';

const PHONE_DISPLAY = '0333 015 2519';
const PHONE_TEL = 'tel:03330152519';

interface Props {
  token: string;
  view: ClaimView | { kind: 'error' };
}

function bookingPath(refNumber: string) {
  return `/dashboard/bookings/${encodeURIComponent(refNumber)}`;
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border}>
      <VStack gap={5} align="stretch">
        <Heading size="lg" color={c.text} textAlign="center">{title}</Heading>
        {children}
      </VStack>
    </Box>
  );
}

function ErrorBox({ message }: { message: string }) {
  if (!message) return null;
  return (
    <Box bg="rgba(239,68,68,0.1)" p={3} borderRadius="md">
      <Text color="red.400" fontSize="sm">{message}</Text>
    </Box>
  );
}

function PhoneField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <Field.Root>
      <Field.Label>Your mobile number</Field.Label>
      <Input
        {...inputProps}
        type="tel"
        inputMode="tel"
        value={value}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        placeholder="07..."
        autoComplete="tel"
        required
      />
      <Text fontSize="xs" color={c.muted} mt={1}>The one you gave us for this booking, so we know it is yours.</Text>
    </Field.Root>
  );
}

function CallUs({ lead = 'Need a hand? Call us on' }: { lead?: string }) {
  return (
    <Text color={c.muted} fontSize="sm" textAlign="center">
      {lead}{' '}
      <ChakraLink href={PHONE_TEL} color={c.accent} fontWeight="semibold">{PHONE_DISPLAY}</ChakraLink>
    </Text>
  );
}

async function postClaim(body: Record<string, string>) {
  const res = await fetch('/api/account/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({})) as { error?: string; code?: string };
  return { ok: res.ok, code: data.code, error: data.error };
}

export default function ClaimAccountClient({ token, view }: Props) {
  const router = useRouter();
  const claimPath = `/account/claim?token=${encodeURIComponent(token)}`;
  const loginHref = `/login?callbackUrl=${encodeURIComponent(claimPath)}`;

  const [name, setName] = useState(view.kind === 'create' ? view.namePrefill : '');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [phone, setPhone] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function createAccount(e: React.FormEvent) {
    e.preventDefault();
    if (view.kind !== 'create') return;
    setError('');
    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }
    setBusy(true);
    try {
      const result = await postClaim(view.needsPhone ? { token, name, password, phone } : { token, name, password });
      if (!result.ok) {
        // Someone made the account, or added the booking, since this page loaded.
        if (result.code === 'ACCOUNT_EXISTS' || result.code === 'ALREADY_LINKED') router.refresh();
        setError(result.error || 'Could not finish your account. Please try again.');
        setBusy(false);
        return;
      }
      const signedIn = await signIn('credentials', { email: view.email, password, redirect: false });
      if (signedIn?.error) {
        router.push(`/login?callbackUrl=${encodeURIComponent(bookingPath(view.refNumber))}`);
        return;
      }
      router.push(bookingPath(view.refNumber));
      router.refresh();
    } catch {
      setError('An unexpected error occurred');
      setBusy(false);
    }
  }

  async function addToAccount() {
    if (view.kind !== 'confirm') return;
    setError('');
    setBusy(true);
    try {
      const result = await postClaim(view.needsPhone ? { token, phone } : { token });
      if (!result.ok) {
        setError(result.error || 'Could not add the booking. Please try again.');
        setBusy(false);
        if (result.code === 'ALREADY_LINKED' || result.code === 'SIGN_IN_REQUIRED') router.refresh();
        return;
      }
      router.push(bookingPath(view.refNumber));
      router.refresh();
    } catch {
      setError('An unexpected error occurred');
      setBusy(false);
    }
  }

  switch (view.kind) {
    case 'invalid':
      return (
        <Card title="This link has expired">
          <Text color={c.muted} textAlign="center">
            Links to finish your account work for 7 days. Ask for a new one from your booking page.
          </Text>
          <CallUs lead="Or call us on" />
        </Card>
      );

    case 'error':
      return (
        <Card title="Something went wrong">
          <Text color={c.muted} textAlign="center">We could not open this link just now. Please try again in a minute.</Text>
          <CallUs />
        </Card>
      );

    case 'linked_elsewhere':
      return (
        <Card title={`Booking ${view.refNumber} is already in an account`}>
          <Text color={c.muted} textAlign="center">
            It was added to an account before this link was used. Sign in to that account to see it.
          </Text>
          <Button asChild colorPalette="orange" width="full">
            <NextLink href="/login">Sign in</NextLink>
          </Button>
          <CallUs lead="If that is not right, call us on" />
        </Card>
      );

    case 'already_yours':
      return (
        <Card title={`Booking ${view.refNumber} is in your account`}>
          <Button asChild colorPalette="orange" width="full">
            <NextLink href={bookingPath(view.refNumber)}>View booking</NextLink>
          </Button>
        </Card>
      );

    case 'unavailable':
      return (
        <Card title="We cannot add this booking online">
          <Text color={c.muted} textAlign="center">The account that uses this email cannot take bookings here.</Text>
          <CallUs lead="Call us on" />
        </Card>
      );

    case 'unverified':
      return (
        <Card title="Confirm your email first">
          <Text color={c.muted} textAlign="center">
            An account already uses {view.email}, but its email address was never confirmed. Open the
            confirmation email we sent when it was made, then use this link again to add booking {view.refNumber}.
          </Text>
          <CallUs />
        </Card>
      );

    case 'sign_in':
      return (
        <Card title={`Sign in to add booking ${view.refNumber}`}>
          <Text color={c.muted} textAlign="center">
            You already have an account with {view.email}. Sign in and we will add the booking to it.
          </Text>
          <Button asChild colorPalette="orange" width="full">
            <NextLink href={loginHref}>Sign in</NextLink>
          </Button>
          <Box textAlign="center">
            <ChakraLink asChild color={c.accent} fontSize="sm">
              <NextLink href="/forgot-password">Forgot password?</NextLink>
            </ChakraLink>
          </Box>
        </Card>
      );

    case 'confirm':
      return (
        <Card title={`Add booking ${view.refNumber}`}>
          <Text color={c.muted} textAlign="center">
            You will see it, and its invoice, with your other bookings.
          </Text>
          <ErrorBox message={error} />
          {view.needsPhone && <PhoneField value={phone} onChange={setPhone} />}
          <Button colorPalette="orange" width="full" disabled={busy || (view.needsPhone && !phone.trim())} onClick={addToAccount}>
            {busy ? 'Adding...' : `Add booking ${view.refNumber} to my account`}
          </Button>
        </Card>
      );

    case 'wrong_account':
      return (
        <Card title="You are signed in to another account">
          <Text color={c.muted} textAlign="center">
            You are signed in as {view.signedInEmail}, but this link is for {view.email}. Sign out, then sign in
            with {view.email} to add booking {view.refNumber}.
          </Text>
          <Button colorPalette="orange" width="full" onClick={() => signOut({ redirectTo: loginHref })}>
            Sign out
          </Button>
        </Card>
      );

    case 'create':
      return (
        <Card title="Finish your account">
          <Text color={c.muted} textAlign="center">
            Set a password to see booking {view.refNumber}, your invoice and future bookings.
          </Text>
          {view.signedInEmail && (
            <Text color={c.muted} fontSize="sm" textAlign="center">
              You are signed in as {view.signedInEmail}. Finishing this account signs you in as {view.email}.
            </Text>
          )}
          <form onSubmit={createAccount}>
            <VStack gap={4} align="stretch">
              <ErrorBox message={error} />
              <Field.Root>
                <Field.Label>Email Address</Field.Label>
                <Input {...inputProps} type="email" value={view.email} readOnly autoComplete="username" />
              </Field.Root>
              <Field.Root>
                <Field.Label>Your Name</Field.Label>
                <Input
                  {...inputProps}
                  value={name}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
                  placeholder="Your full name"
                  autoComplete="name"
                  required
                />
              </Field.Root>
              {view.needsPhone && <PhoneField value={phone} onChange={setPhone} />}
              <Field.Root>
                <Field.Label>Password</Field.Label>
                <Input
                  {...inputProps}
                  type="password"
                  value={password}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPassword(e.target.value)}
                  placeholder="At least 8 characters"
                  autoComplete="new-password"
                  required
                />
                <Text fontSize="xs" color={c.muted} mt={1}>Must contain uppercase, lowercase, and a number</Text>
              </Field.Root>
              <Field.Root>
                <Field.Label>Confirm Password</Field.Label>
                <Input
                  {...inputProps}
                  type="password"
                  value={confirmPassword}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setConfirmPassword(e.target.value)}
                  placeholder="Type it again"
                  autoComplete="new-password"
                  required
                />
              </Field.Root>
              <Button type="submit" colorPalette="orange" width="full" disabled={busy}>
                {busy ? 'Finishing...' : 'Finish my account'}
              </Button>
            </VStack>
          </form>
        </Card>
      );
  }
}
