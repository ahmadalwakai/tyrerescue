// Apple App Site Association.
//
// iOS reads this file, through Apple's CDN, to confirm that the Assisted Chat
// app may use passkeys for www.tyrerescue.uk. Apple asks for this exact path,
// follows no redirects, and treats 404 as a refusal, so the route is a fixed
// filesystem route (it wins over app/(public)/[service]/[city]) and is
// prerendered at build time.
//
// The entry is "<App ID prefix>.<bundle id>". Both values are permanent:
// changing either breaks every passkey request from the installed app.
export const dynamic = 'force-static';

const APPLE_APP_SITE_ASSOCIATION = {
  webcredentials: {
    apps: ['BXK52CMHR2.uk.tyrerescue.assistedchat'],
  },
};

export function GET() {
  return Response.json(APPLE_APP_SITE_ASSOCIATION);
}
