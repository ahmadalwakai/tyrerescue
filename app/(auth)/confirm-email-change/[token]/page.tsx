'use client';

import { useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import NextLink from 'next/link';
import { Box, VStack, Text, Heading, Button } from '@chakra-ui/react';
import { colorTokens as c } from '@/lib/design-tokens';

export default function ConfirmEmailChangePage() {
  const { token } = useParams<{ token: string }>();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState('');
  async function confirm() {
    if (pending.current || success) return;
    pending.current = true; setBusy(true); setError('');
    try {
      const response = await fetch('/api/auth/change-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      const result = await response.json();
      if (!response.ok) { setError(result.error || 'Unable to confirm this email change.'); return; }
      setSuccess(true);
    } catch { setError('Unable to connect. Please retry.'); }
    finally { pending.current = false; setBusy(false); }
  }
  return <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border}>
    <VStack gap={6} align="stretch">
      <Heading size="lg" color={c.text}>{success ? 'Email address updated' : 'Confirm your new email'}</Heading>
      <Text color={c.muted}>{success
        ? 'Your new email is verified. All devices have been signed out and previous sign-in methods removed. Use your new email to set a password.'
        : 'Only continue if you requested this email change. This will sign out all devices and remove the old password and linked sign-in methods. You will then set a password using your new email.'}</Text>
      {error ? <Text color="red.400" role="alert">{error}</Text> : null}
      {success ? <Button asChild colorPalette="orange"><NextLink href="/forgot-password">Set a new password</NextLink></Button>
        : <Button colorPalette="orange" disabled={busy} onClick={() => { void confirm(); }}>{busy ? 'Confirming…' : 'Confirm email change'}</Button>}
      {!success ? <Text fontSize="sm" color={c.muted}>If you did not request this change, close this page. Your current email will stay unchanged.</Text> : null}
    </VStack>
  </Box>;
}
