import { checkBotId } from 'botid/server';
import { BOT_CHECK_LEVEL, BOT_PROTECTED_ROUTES, type BotProtectedPath } from './bot-protected-routes';

/**
 * Invisible check that a form was sent by a real browser (Vercel BotID).
 *
 * There is nothing for the visitor to click. Our pages load a small script
 * when a protected form is sent; it proves the request came from a real
 * browser session, and the proof is verified here. A script that posts
 * straight to the endpoint, or a browser driven by automation, fails it.
 *
 * It needs no key and no account: Vercel verifies it for the deployment. On a
 * development machine it always passes.
 *
 * If the check itself cannot run (an outage, or the site running somewhere
 * other than Vercel) the visitor is let through. The honeypot, the name rule
 * and the rate limit still apply, and a customer who cannot sign up costs more
 * than one more fake account.
 */
export const BOT_CHECK_MESSAGE =
  "We couldn't confirm this request came from your browser. Please refresh the page and try again. If it keeps happening, call us and we'll set up your account for you.";

export async function failsBotCheck(path: BotProtectedPath): Promise<boolean> {
  if (!BOT_PROTECTED_ROUTES.some((route) => route.path === path)) {
    // Unlisted routes carry no proof, so the check would refuse everyone.
    return false;
  }
  try {
    const verdict = await checkBotId({ advancedOptions: { checkLevel: BOT_CHECK_LEVEL } });
    return verdict.isBot;
  } catch (error) {
    console.warn('[security] bot check unavailable', {
      path,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return false;
  }
}
