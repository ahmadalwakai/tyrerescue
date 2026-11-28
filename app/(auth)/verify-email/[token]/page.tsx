'use client';

import { useState, useEffect, useRef } from 'react';
import { useParams } from 'next/navigation';
import NextLink from 'next/link';
import {
  Box,
  VStack,
  Text,
  Heading,
  Button,
} from '@chakra-ui/react';

import { colorTokens as c } from '@/lib/design-tokens';

type VerificationStatus = 'verifying' | 'success' | 'error';

export default function VerifyEmailPage() {
  const params = useParams();
  const token = params.token as string;

  const [status, setStatus] = useState<VerificationStatus>('verifying');
  const [errorMessage, setErrorMessage] = useState('');
  const verification = useRef<{ token: string; promise: Promise<{ ok: boolean; error?: string }> } | null>(null);

  useEffect(() => {
    let active = true;
    // Reuse the in-flight verification during React's development effect replay;
    // a second request would consume the same single-use link twice.
    if (token && verification.current?.token !== token) {
      verification.current = { token, promise: fetch(`/api/auth/verify-email/${encodeURIComponent(token)}`)
        .then(async (response) => ({ ok: response.ok, ...(await response.json()) })) };
    }
    async function verifyEmail() {
      try {
        const data = await verification.current!.promise;
        if (!active) return;

        if (!data.ok) {
          setStatus('error');
          setErrorMessage(data.error || 'Failed to verify email');
          return;
        }

        setStatus('success');
      } catch {
        if (!active) return;
        setStatus('error');
        setErrorMessage('An unexpected error occurred');
      }
    }

    if (token) {
      verifyEmail();
    }
    return () => { active = false; };
  }, [token]);

  if (status === 'verifying') {
    return (
      <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border}>
        <VStack gap={6} align="stretch" textAlign="center">
          <Heading size="lg" color={c.text}>Verifying Your Email</Heading>
          <Text color={c.muted}>
            Please wait while we verify your email address...
          </Text>
        </VStack>
      </Box>
    );
  }

  if (status === 'error') {
    return (
      <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border}>
        <VStack gap={6} align="stretch" textAlign="center">
          <Heading size="lg" color={c.text}>Verification Failed</Heading>
          <Text color={c.muted}>
            {errorMessage}
          </Text>
          <Text fontSize="sm" color={c.muted}>
            The verification link may have expired or already been used.
            Please request a new verification email.
          </Text>
          <Button asChild colorPalette="orange">
            <NextLink href="/login">Go to Sign In</NextLink>
          </Button>
        </VStack>
      </Box>
    );
  }

  return (
    <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border}>
      <VStack gap={6} align="stretch" textAlign="center">
        <Heading size="lg" color={c.text}>Email Verified</Heading>
        <Text color={c.muted}>
          Your email address has been verified successfully.
          You can now sign in to your account.
        </Text>
        <Button asChild colorPalette="orange">
          <NextLink href="/login">Sign In</NextLink>
        </Button>
      </VStack>
    </Box>
  );
}
