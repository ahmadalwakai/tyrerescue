import { initBotId } from 'botid/client/core';
import { BOT_CHECK_LEVEL, BOT_PROTECTED_ROUTES } from '@/lib/security/bot-protected-routes';

// Invisible browser check for the forms listed in BOT_PROTECTED_ROUTES. It only
// wraps `fetch`; the check script itself is fetched the first time one of
// those forms is sent, so other pages load nothing extra. The server side is
// `lib/security/bot-check.ts`.
try {
  initBotId({
    protect: BOT_PROTECTED_ROUTES.map((route) => ({
      path: route.path,
      method: route.method,
      advancedOptions: { checkLevel: BOT_CHECK_LEVEL },
    })),
  });
} catch (error) {
  console.error('Bot check failed to start', error);
}
