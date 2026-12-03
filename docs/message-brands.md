# Message brands

The brand a customer message speaks as. Added 3 December 2026 so that a customer
who books on kerbsidetyres.uk is written to as Kerbside Tyres, with links to
kerbsidetyres.uk. Every other booking source is written to as Tyre Rescue, with
output unchanged byte for byte.

## How it works

`lib/config/message-brand.ts` maps a booking's `source_app` to a `MessageBrand`:
the name, the email header (logo, tagline, colours), the footer lines, the legal
pages, the support mailbox and the site that links open on.

- `getMessageBrand(sourceApp)`: `kerbside_tyres` (under any spelling
  `normalizeProjectSourceApp` accepts) gets the Kerbside brand. Everything else,
  including a missing source and Duke Street Tyres, gets Tyre Rescue.
- `getMessageSender(sourceApp)`: the email sender name, and an address when the
  brand has one configured.
- `getSmsSenderId(sourceApp)`: the SMS sender name when the brand has one
  configured, otherwise undefined (the default sender).
- `getCustomerTrackingOrigin(sourceApp)`: the site a tracking link opens on. A
  brand with its own `siteUrl` gets it; the others keep `getOutboundUrl(sourceApp)`.

This is separate from `CUSTOMER_BRANDS` in `lib/config/site.ts`, which decides
the brand of a web request by its host and is not changed. Kerbside is a
different site and never serves a Tyre Rescue page.

Each customer template takes an optional `sourceApp` and returns
`{ subject, html, sender }`. The caller passes `sender` on to
`createNotificationAndSend`, `sendBookingEmailOnce` or `sendEmail`, and the
ZeptoMail provider uses it for the From name and address.

## What a Kerbside customer gets

| Message | Sent from |
| --- | --- |
| Booking confirmed, payment receipt | `lib/payments/payment-success-notifications.ts`, `app/api/bookings/confirm/route.ts` |
| Confirmation SMS | the same two files |
| Driver assigned | web admin, mobile admin and route assignment |
| Appointment time changed, cancelled, refund issued | `lib/bookings/job-change-notifications.ts`, `app/api/admin/bookings/[ref]/route.ts` |
| Job complete | `app/api/driver/jobs/[ref]/status/route.ts` |
| 24-hour reminder | `app/api/cron/booking-reminders/route.ts` |

In each one the header, footer, sender name and wording say Kerbside Tyres. The
footer carries "Kerbside Tyres is a trading name operated by Tyre Rescue.", the
only mention of Tyre Rescue. The cancellation email gives the phone number
alone, because Kerbside has no support mailbox.

## The tracking link

A Kerbside tracking link is
`https://kerbsidetyres.uk/tracking/<ref>?accessToken=<token>`: the same path and
the same access token as a Tyre Rescue link, on the Kerbside site. Kerbside
checks the token against `GET /api/tracking/<ref>` here and moves the customer
on to its own track page.

**Deploy order.** Kerbside's `/tracking/[ref]` route must be live before this
change is deployed here. Otherwise Kerbside customers get links that 404.

## Environment

All are optional. Without the first two the brand name still changes; only the
address and the SMS sender stay Tyre Rescue's.

| Variable | Effect | Before setting it |
| --- | --- | --- |
| `KERBSIDE_FROM_EMAIL` | From address of Kerbside emails | Verify the kerbsidetyres.uk domain in ZeptoMail. ZeptoMail rejects mail from a domain it has not verified, so setting this early stops Kerbside emails. |
| `VOODOO_SMS_SENDER_ID_KERBSIDE` | Sender name of the Kerbside confirmation SMS | Register the sender name with Voodoo SMS (11 characters at most, no spaces). |
| `RESEND_API_KEY` | Turns on the backup email provider for Kerbside | Create a key in the Resend account that holds `notify.kerbsidetyres.uk`, with sending access to that domain only. |

## Backup email provider

ZeptoMail sends every email. When it cannot send a Kerbside customer email,
`lib/email/sender.ts` sends it through Resend instead, from
`Kerbside Tyres <bookings@notify.kerbsidetyres.uk>`, with replies going to
`support@kerbsidetyres.uk`.

- **Takes over** when ZeptoMail rejects the message (bad key, blocked account, no
  credit, throttling), cannot be reached, still fails after the retries, or has
  no API key.
- **Does not take over** after a ZeptoMail timeout: the message may already be on
  its way, and the customer would get two.
- Only a sender with a `backup` address can use it. Today that is Kerbside, so
  Tyre Rescue and Duke Street emails behave as before, as do SMS and the staff
  alerts.
- Without `RESEND_API_KEY` the backup is off.

A send that used the backup logs `[email] ZeptoMail did not send (…), using the
Resend backup`. The notification row is marked `sent`; if both providers fail,
its `last_error` holds both reasons.

## Not branded

- Texts an operator types or sends from the apps: the admin SMS screens, "Text
  new time" on the Routes screen, quote and payment-link texts.
- Invoices and invoice emails, the Stripe Checkout line name and statement text.
- The "Leave a Review" button in the job-complete email, which opens Tyre
  Rescue's Trustpilot page.
- Push notifications: they go to the Tyre Rescue customer app, which a Kerbside
  customer does not have.
- Booking references still start with `TYR-`.
- Emails to staff and drivers.

## Adding a brand

Add a `MessageBrand` and an entry in `BRANDS_BY_SOURCE`. If it has its own
sender address or SMS sender, extend `getMessageSender` and `getSmsSenderId`. A
brand with a `siteUrl` must serve `/tracking/<ref>?accessToken=…` on that site.

## Tests

`lib/__tests__/message-brand.test.ts` renders all seven templates for a Kerbside
booking and for the other sources, and checks the senders, the tracking origin
and the SMS wording. `email-zeptomail.test.ts` covers the From name and address,
`email-resend-backup.test.ts` when the backup takes over,
`job-change-notifications.test.ts` the sender reaching the send call.
