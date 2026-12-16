# In-house phone system (Vonage Voice API)

Our own phone line, built on a pay-per-minute API instead of a per-seat phone service.
Phase 1 needs no app store: calls ring in the admin panel (any admin browser that has
the phone turned on) and on staff mobiles at the same time.

Number: **0131 287 7618** (Vonage, Edinburgh landline, $1.22/month, renews on the 16th).

## How a call goes

1. A customer rings 0131 287 7618. Vonage asks `/api/webhooks/vonage/voice/answer`.
2. The customer hears "Thanks for calling Tyre Rescue. Connecting you now." and then a UK
   ringing tone, while waiting in a conversation of their own.
3. At the same moment we ring the admin panel (the Vonage user `office`) and every staff
   mobile in `PHONE_RING_STAFF`, each on its own leg, for `PHONE_RING_SECONDS` (25 s).
4. The panel joins the customer when someone clicks **Answer**. A mobile first hears
   "Tyre Rescue call from 0 7 9 1 1 … Press 1 to answer"; it joins only on **1**, so a
   mobile's own voicemail can never take the call.
5. The first to answer takes the call (one atomic update in the database); the other legs
   stop ringing.
6. If nobody takes it, the customer is moved to our voicemail: "leave your name, your number
   and where you are after the tone". The recording is transcribed (en-GB).
7. Staff iPhones (Assisted Chat) get a **Missed call** alert at once, and a **Voicemail**
   alert with the transcript when it is ready. A caller who hangs up while it rings also
   gives a Missed call alert.

What keeps a caller from being stuck:

- A webhook Vonage sends twice does nothing twice: no second ringing, no second alert, and
  whoever answered still joins.
- If Vonage will not move a caller to voicemail after three tries, the call is ended rather
  than left ringing.
- Every minute (`/api/cron/phone-sweep`, and every few seconds while the panel is open) a
  sweep moves anyone still ringing after `PHONE_RING_SECONDS` + 20 s to voicemail, ends a
  voicemail that ran past 5 minutes or a customer left alone on an answered call for a
  minute, and closes any call still open after 4 hours.
- Our own number calling in (a staff mobile that diverts to this line) is dropped, the phone
  that is calling is never rung, and a number calling 3 times in 2 minutes rings the panel only.

From the panel: **Make a call** dials any UK landline, mobile or freephone number from
0131 287 7618 (premium, personal and foreign numbers are refused). **Pass the call to**
rings a staff mobile ("A call is being passed to you… press 1"); stay on until they join,
then hang up. Every call is logged with who answered, how long, and what Vonage charged.

## Code

| Path | What |
| --- | --- |
| `scripts/vonage-phone-calls.sql` | Tables `phone_calls`, `phone_call_legs` (additive, repeatable) |
| `lib/phone/config.ts` | Settings from the environment, UK number rules |
| `lib/phone/auth.ts` | Application JWTs, panel user JWT, webhook signature check |
| `lib/phone/ncco.ts` | The call scripts (NCCOs) |
| `lib/phone/flow.ts` | What each webhook does |
| `lib/phone/store.ts` | Database access |
| `lib/phone/webhook.ts`, `app/api/webhooks/vonage/voice/[hook]` | Webhook entry point |
| `app/api/admin/phone/*`, `app/(dashboard)/admin/phone` | Admin panel page and its API |
| `public/audio/phone-ringback.mp3` | UK ringing tone (400+450 Hz, generated) |
| `scripts/vonage-phone-setup.mjs` | One-off Vonage set-up steps |
| `app/api/cron/phone-sweep` | Every minute: puts right calls a lost webhook left hanging |

Every webhook must carry Vonage's signature (HS256 JWT with the account signature secret,
for our application, over the exact body); anything else gets 401/503 and rings nobody.
Vonage's signature does not cover the URL, so the call, leg and staff member in a webhook
URL are signed by us (`sig`), and a URL changed in any way gets 401.

## Settings (Vercel environment variables and `.env.local`)

| Name | Value |
| --- | --- |
| `VONAGE_APPLICATION_ID` | Made by `create-app` |
| `VONAGE_PRIVATE_KEY` | Made by `create-app` (PEM, `\n` escapes are fine) |
| `VONAGE_SIGNATURE_SECRET` | Dashboard → API Settings → Signature secret |
| `VONAGE_NUMBER` | `441312877618` |
| `PHONE_STAFF` | `Ahmad=07…, Sam=07…` (who calls can be passed to) |
| `PHONE_RING_STAFF` | Which of them ring on every call: names, `all` (default) or `none` |
| `PHONE_RING_SECONDS` | Seconds before voicemail, 10–60 (default 25) |

Without the first four the system is off: webhooks answer 503 and the panel page says
"not set up yet". `VONAGE_API_KEY`/`VONAGE_API_SECRET` are only used by the set-up script.

## Going live (each step needs the owner's yes)

1. Run `scripts/vonage-phone-calls.sql` on the production database (two new tables only).
2. Deploy the code. Nothing calls it yet, so nothing changes for customers.
3. `node scripts/vonage-phone-setup.mjs create-app` then `create-user`.
4. The owner adds the settings above in Vercel (secrets are pasted by the owner), redeploy.
5. `node scripts/vonage-phone-setup.mjs link-number`: calls to 0131 287 7618 now reach us.
6. Test: turn the phone on in Admin → Phone, ring 0131 287 7618 from a mobile; answer in the
   panel, then again and let it go to voicemail, then pass a call to a staff mobile.
7. Rotate API secret 1 (it was shown on screen during sign-up).

0333 015 2519 stays on bOnline until the owner decides to port it (Vonage dashboard →
Numbers → Port your numbers) or to advertise the 0131 number.

## Domestic calling price (send to Vonage support)

The number shows "International calling price applied". Domestic pricing is much cheaper
(UK mobile ~2.7¢/min instead of ~8.7¢). Send this from the Vonage dashboard (the
"contact us" link on the number, or Help → Support), signed in as the account owner:

> Subject: Please enable Domestic Calling Pricing
>
> Hello,
>
> We are a UK business (GORBALS TYRES LTD, trading as Tyre Rescue, Glasgow). Our account
> has the UK number +44 131 287 7618, and we will use it only for calls inside the UK:
> customers in the UK calling us, and our calls to UK landlines and mobiles.
>
> Please enable Domestic Calling Pricing on our account.
>
> Thank you,
> Ahmad Alwakai, Tyre Rescue

## Costs (Vonage list prices, USD)

Number $1.22/month. Receiving a call $0.0048/min; the panel leg $0.00492/min; ringing a
UK mobile $0.02676/min (domestic) only while it rings and talks; voicemail transcription
$0.0451/min. About 255 calls a month at ~3 minutes: roughly £7–25 a month in total.
