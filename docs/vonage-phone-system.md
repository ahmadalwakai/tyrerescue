# In-house phone system (Vonage Voice API)

Our own phone line, built on a pay-per-minute API instead of a per-seat phone service.
Calls ring every admin's iPhone in Assisted Chat like a real call (full call screen, even
locked or with the app closed), and the admin panel in a browser, at the same time.
Staff SIMs can ring too, but are off by default.

Number: **0131 287 7618** (Vonage, Edinburgh landline, $1.22/month, renews on the 16th).

## How a call goes

1. A customer rings 0131 287 7618. Vonage asks `/api/webhooks/vonage/voice/answer`.
2. The customer hears "Thanks for calling Tyre Rescue. Calls may be recorded for training
   and monitoring purposes." in full (a key cannot skip it), then the menu: "For emergency
   mobile tyre fitting, press 1. To book an appointment at our garage, press 2. For general
   enquiries, press 3." A key pressed while the menu speaks counts. Nothing rings yet.
   Every call on this line is recorded: see **Recordings** below.
   - No key within 5 s, or a key not on the menu: "Sorry, we did not catch that." and the
     menu once more. Still nothing: put through anyway, with no department.
   - The key is saved on the call (`department`: emergency, garage, enquiry) and shown on
     the iPhones, in the alerts, in the app's call list and on the panel.
3. The customer hears "Connecting you to our emergency team now." (1), "Connecting you to
   the garage now." (2) or "Connecting you now." (3, or no key), then a UK ringing tone,
   while waiting in a conversation of their own.
4. At the same moment we ring the admin panel (the Vonage user `office`), every admin's
   iPhone (a VoIP push straight to Apple, see below), and any staff SIM in
   `PHONE_RING_STAFF`, for `PHONE_RING_SECONDS` (25 s). Every department rings the same
   phones for now.
5. The panel joins the customer when someone clicks **Answer**. A mobile first hears
   "Tyre Rescue call from 0 7 9 1 1 … Press 1 to answer" ("Tyre Rescue emergency call",
   "Tyre Rescue garage booking call" for 1 and 2); it joins only on **1**, so a
   mobile's own voicemail can never take the call.
6. The first to answer takes the call (one atomic update in the database); the other legs
   stop ringing.
7. If nobody takes it, the customer is moved to our voicemail: "leave your name, your number
   and where you are after the tone". The tone is ours (`public/audio/voicemail-tone.wav`,
   a `stream` step) and ends before the recording starts, so no message begins with a beep
   (Vonage's `beepStart` beep lands inside the recording). The recording is transcribed (en-GB).
8. Staff iPhones (Assisted Chat) get a **Missed call** alert at once, and a **Voicemail**
   alert with the transcript when it is ready, both with what the caller pressed. A caller
   who hangs up while it rings, or at the menu, also gives a Missed call alert.

What keeps a caller from being stuck:

- A webhook Vonage sends twice does nothing twice: no second ringing, no second alert, and
  whoever answered still joins.
- If Vonage will not move a caller to voicemail after three tries, the call is ended rather
  than left ringing.
- Every minute (`/api/cron/phone-sweep`, and every few seconds while the panel is open) a
  sweep moves anyone still ringing after `PHONE_RING_SECONDS` + 20 s (counted from when
  the phones started ringing, not from the menu), or still at the menu after about
  1¾ minutes, to voicemail, ends a
  voicemail that ran past 5 minutes or a customer left alone on an answered call for a
  minute, and closes any call still open after 4 hours.
- Our own number calling in (a staff mobile that diverts to this line) is dropped, the phone
  that is calling is never rung, and a number calling 5 times in 2 minutes rings the panel only.

From the panel: **Make a call** dials any UK landline, mobile or freephone number from
0131 287 7618 (premium, personal and foreign numbers are refused). **Pass the call to**
rings a staff mobile ("A call is being passed to you… press 1"); stay on until they join,
then hang up. Every call is logged with who answered, how long, and what Vonage charged.

## Recordings

- **Answered inbound calls**: whoever takes the call (panel, iPhone, staff mobile on 1) joins
  with `record: true`, so Vonage records the conversation from that moment; the customer's
  wait is not in it. A transfer joins without it: the call is already being recorded.
- **Calls we place** (panel or iPhone): a `record` step runs before `connect`, so the whole
  call is recorded. When the customer answers they first hear "This call may be recorded for
  training and monitoring purposes." (`public/phone/recording-notice.json`, the connect's
  `onAnswer`); until then the one calling hears our UK ringing tone.
- **Voicemail**: as before (a `record` step after our tone).
- A call we place reports its recording to the `recording` hook with `kind=call` (signed). A
  call we take does not: on live calls (18 Dec 2026) Vonage sent the conversation's recording
  to the application's `event` hook, ignoring the join's `eventUrl`, with only the
  conversation's id. The `event` hook asks Vonage for that conversation's name
  (`GET /v1/conversations/<id>`, `tr-<call id>`) and files it with that call; a name that is
  not one of our calls is logged as `[phone] recording not filed` and left. Either way it is
  saved in `call_recording_url`, `call_recording_seconds`, `call_recording_at`
  (`scripts/vonage-phone-recording.sql`). A call nobody answered offers no recording.
- Should a call's recording go missing, Vonage still has it for 30 days: the conversation's
  events (`GET /v1/conversations/<id>/events`) end with `audio:record:done`, whose
  `destination_url` is the file.
- **Vonage deletes every recording 30 days after it is made**, voicemails included. After that
  the app and the panel show no play button for a call's recording (`RECORDING_KEPT_DAYS`).
  A voicemail's button stays, and playing one that old says it could not be fetched.
- Played in the app (`/api/mobile/admin/phone/line/calls/<id>/recording`) and on the panel
  (`/api/admin/phone/calls/<id>/recording`), streamed from Vonage in the byte ranges the player
  asks for, at most 4 MB an answer (`MAX_AUDIO_CHUNK`): a one-hour call is about 29 MB.
- A recording or transcript webhook that fails to save answers 503, so Vonage sends it once
  more (it never retries after 500). So does the `event` hook for a recording.
- The old number 0333 015 2519 (bOnline) is not ours to record; while it is kept it only forwards
  to 0131 287 7618, where the call is recorded as usual.

## The virtual assistant (phase 1)

When nobody can take a call, a scripted assistant (Vonage speech recognition,
no AI account) asks what happened and the caller's name, then texts the same
location link the app's "Send link" makes: a quick booking waiting for the
location, filed under the admin most recently using Assisted Chat. The caller
shares where they are and their tyre size on it, and staff confirm the price as
for any link. It never gives a price or a time, takes no payment and books
nothing. What it heard shows under the call in the apps, and a push says whether
the text went ("Text not sent: call them back" otherwise).

- `PHONE_ASSISTANT=test` (the default) or `off`: never. The team's phones ring
  and an unanswered call goes to voicemail. (The unannounced key 9 for trying
  it out was removed on 19 December 2026.)
- `PHONE_ASSISTANT=on`: also any call from a UK mobile that nobody answered,
  whatever the caller pressed (emergency, garage or enquiries; the owner,
  2026-12-19), instead of voicemail. The live receptionist is told what they
  pressed. An emergency from a number abroad (a visitor) goes to the live
  receptionist too, which is told that no text reaches them: it promises a
  call back, never a text, and the iPhones get "Number from abroad, no text:
  call them back" with the number in full. If the live receptionist can't take
  it, that caller gets voicemail (the turn-based and scripted ones offer a
  text). Landlines and withheld numbers still get voicemail.
- Silence twice, or a server error while it asks: voicemail as before.
- A caller who hangs up after saying what happened still gets the link.
- Code: `lib/phone/assistant.ts` (rules, what it heard), `assistant-link.ts`
  (booking and text), the `assistant-*` steps in `flow.ts` and `ncco.ts`. It
  keeps its notes in the voicemail transcript columns, so it needs no new
  database columns.

## The AI receptionist (phase 2)

With `ANTHROPIC_API_KEY` set, Claude takes the assistant's place: the same
moments (every call while the app's switch is on, below), but a real conversation instead of two fixed questions. It greets the
caller as Tyre Rescue's AI receptionist, listens, and decides each reply itself:
what happened, which tyre, the size if they know it, roughly where, their name.
It answers simple questions about the service from facts in its prompt
(`lib/phone/receptionist.ts`). Then it ends the call and the same location link
is texted, with a one-line summary for the team in the push and the booking's
notes.

- It never gives a price, a discount or an arrival time, never says a fitter is
  on the way, and stops a caller reading out card details: payment is only on
  the link page. It says it is an AI if asked, and tells a caller on a motorway
  to wait behind the barrier and ring 999 if anyone is in danger. A last check
  in the code replaces any reply that still sounds like a price or a time
  (`£`, "40 minutes", "on the way"...) before it is spoken.
- Each turn is one Claude call (`claude-opus-5-5`, low effort, structured reply,
  7 s limit, server-side fallback if it declines; one more try within 8 s if the
  API is busy). Claude slow or down: the caller hears the goodbye and still gets
  the link. Eight turns at most.
- Each reply also says what Claude knows so far (name, problem, tyre, where) and
  whether the caller needs the link. It is kept on the call as a `So far:` line,
  so a call that ends without Claude's last word (hang-up, silence, Claude down)
  still files the booking under their name with those notes, and a wrong number
  or a sales call gets no text.
- The whole conversation is kept on the call (`Caller:` / `AI:` lines, then
  `So far:` while it goes on and `Summary:` once it is over), so the apps show it
  under the call as it happens.
- A turn Vonage sends twice gets the same reply: each answer carries its signed
  turn number, and the conversation is only written as it was read. A repeat
  whose first copy never answers ends the call with the link, never a turn out
  of step.
- Silence: asked again once, then voicemail (nothing said yet) or the end (they
  had said something). A caller who hangs up after saying anything still gets
  the link if they needed one.
- The every-minute sweep counts a conversation's age from the caller's last
  turn, so a long one is never cut off.
- `PHONE_AI=off` brings the scripted assistant back without removing the key.
  `PHONE_AI_MODEL` picks another model.
- The receptionist speaks with Vonage's premium voice (a chargeable feature).
- Code: `lib/phone/receptionist.ts` (prompt, conversation, summary),
  `receptionist-claude.ts` (the Claude call), the `ai-*` steps in `flow.ts` and
  `ncco.ts`.

## The live receptionist (phase 3)

The turn-based receptionist sounds like an answering machine: Vonage's voice, a
pause of five or six seconds before each reply, and no talking over it. With
`DEEPGRAM_API_KEY` and `ELEVENLABS_API_KEY` set as well as `ANTHROPIC_API_KEY`,
the same moments go to a live conversation instead:

- The caller is moved to a `connect` with a WebSocket endpoint
  (`liveStartNcco`): Vonage streams their audio (16-bit, 16 kHz) to
  `/api/webhooks/vonage/live` on our site and plays back whatever audio we send.
  The socket URL carries the call id signed by us, and Vonage signs a token for
  the upgrade (`authorization: vonage`); the route also refuses a call that is
  not waiting for the receptionist, or already has a conversation kept.
- Deepgram Flux hears the caller and says when they have finished their turn
  (not just paused): `eot_threshold` 0.8 and at most 4 s of silence, since
  0.7 and 3 s cut callers off mid-sentence on the first test calls. It is told
  to listen for tyre words and motorway numbers, but not "M8": in Glasgow
  "mate" sounds just like it. A turn that stops mid-sentence ("My name is",
  "Can I", a trailing comma) waits up to 2 s for the rest and is answered as
  one turn; if nothing more comes, the half is answered. If the call is wrapped
  up during that wait (hearing lost, time up), the half still counts as what
  they said; a caller who hangs up mid-sentence loses only that half. Claude (`claude-opus-5-5`, low effort, fast mode, streamed) replies,
  and each sentence goes to ElevenLabs (`eleven_flash_v2_5`, voice George by
  default) as soon as Claude has written it; the first piece of a reply goes
  at a comma once it has a few words, unless the sentence has a number in it
  (so a price or a time is always checked whole), and the words before a
  lookup go at once. What Claude knows comes from its
  `call_notes` tool after the words.
- Quicker replies (after the 18 Dec test call, where replies took up to 2.3 s
  to start and grew with the call): Deepgram also sends an earlier, less sure
  end of turn (`eager_eot_threshold` 0.6), and Claude starts on the reply then.
  It is spoken only if the turn ends with exactly the same words and the
  conversation hasn't changed; if they carry on (`TurnResumed`, more words) it
  is dropped. Never over our own voice, for "yeah", or for "My name is".
  The conversation goes to Claude one turn per block with the cache marker on
  the last turn, so each reply reads the earlier part from the cache. Fast mode
  costs twice the standard price per token; if it is refused, the reply is
  tried once at standard speed. `PHONE_AI_SPEED=standard` turns it off.
- What it knows: the brief has the business as the site states it: the garage
  (unit 3, 10 Gateside Street, Parkhead, G31 1PD; open 8am to midnight every
  day, fitting by appointment 10 to 6), callouts by area with the usual reach
  times from `lib/seo/response-time.ts`, tyres (budget on the shelf, others
  ordered in), puncture repair, booking and paying on the link, cancellation,
  and contact details. Four points the site contradicts itself on (islands
  notice, locking wheel nuts without the key, TPMS cost, coverage beyond 60
  miles) are left to the team. It never gives a price (the owner, 18 Dec: every
  price goes through the team); the usual reach times by area are allowed
  through the last check (said in figures or words, "between thirty and sixty
  minutes", "an hour or two"), and "on the way" or "en route" only once the
  caller's own booking shows a fitter driving to them. The last check also
  stops a promise to be there ("they'll be with you", "should be there"), an
  arrival word with a time right after it ("arrive around ten", "get to you,
  hopefully, by half three"), and a price without a pound sign ("sixty-five
  each", "the price for those is seventy"). It lets through what the brief
  says: the safety advice ("until the fitter arrives"), the text coming ("it
  should be with you in a few seconds"), "twenty-four hours", "forty-eight
  hours notice", tyres ordered in "in two or three days", and the caller's own
  booking time ("your booking is for tomorrow at ten"). A piece spoken at a
  comma is checked again with the rest of its sentence. A goodbye with a
  stopped sentence in it doesn't end the call, since the stopped sentence asked
  if there's anything else; and once it says the team will confirm something,
  the call is marked for a call back.
- What it can check on the call (`lookups.ts`), each answered in plain
  sentences, never a price, one go at lookups a reply (several at once) and
  4 s a lookup:
  `check_area` (postcode or town: the area, round the clock or not, the usual
  time; a road like "M8" or "A82" is not read as a postcode, and only a whole
  postcode is ever called outside the area), `check_tyre_stock` (on the shelf
  now, priced, or ordered in), and `caller_bookings` (bookings and texted
  links from the number calling, last 60 and 3 days, matched on the last ten
  digits; where each is up to). After the results comes the answer round,
  with `tool_choice` `none`: in the 18 Dec 16:14 test call Claude wrote its
  answer after a lookup and then its notes, and Opus 5.5 returned the answer
  as a hidden progress note (words written before a further tool call), so the
  caller heard "Let me have a look" and then nothing. With no tools in the
  answer round the answer is always words; the notes made alongside the lookup
  stand. For a motorway or road Claude checks the nearest town. If the answer
  round says nothing, or a reply fails after its first words, the caller hears
  that the team will confirm it, not silence. A failed lookup is logged by
  reason only, never the query. Each round's log line says whether it spoke.
- Warm-up: as the call starts, one short request with the same model, speed,
  instructions and tools writes the cached part and opens the connection while
  the greeting plays (the first reply of that test call took 5.4 s, the rest
  0.5 to 1.4 s; in the 18:14 call, 0.38 s). Best effort: a failed warm-up is
  only logged.
- A lookup with nothing said first (18 Dec 18:15: Claude went straight to
  `check_area` and the answer took 3.3 s more, about five seconds of silence):
  as soon as the lookup starts, a few fixed words are said for Claude ("One
  sec, let me check.", taken in turn so the same one isn't heard twice
  running). If the words are said and no lookup follows (cut short), the
  caller hears that the team will confirm it.
- Turned away (busy, overloaded or rate limited, by HTTP status or in the
  stream, or fast mode refused) before any of Claude's words were handed on:
  that request alone is asked again once at standard speed, the answer round
  too, so nothing already said is said again (the fixed words are said once a
  reply). A request that fails after its words were handed on is not asked
  again. A lookup still running when the caller talks over the reply is not
  waited for.
- Notes only when they change (the 18:14 call: about 10,500 output tokens in
  24 replies, roughly 50 cents of Claude for five minutes, most of it the
  notes and thinking; the spoken words were about 4,600 characters): Claude
  is shown the notes it gave last, after the cached part of the conversation,
  and calls `call_notes` only when something in them changed, and always with
  its goodbye (the notes it is shown always say `end_call` false, so a goodbye
  is a change). A reply without notes keeps the last ones. Notes from a reply
  the caller talked over, or one that failed (the brain attaches them to the
  error), are kept too, never as a goodbye, and from a talked-over reply never
  on hold. Calls to Claude are numbered, so notes from an older one never
  replace newer ones. `hold` stays as Claude set it (it is shown to Claude);
  the long wait is given once, then the usual. Each round's log line says
  whether it gave notes and whether the fixed words were said.
- A turn ending in a road or a number ("on the A9", "the M8", "205") is
  whole: before, "A9" read as "a" and the reply waited 2 s for the rest.
- Tyre sizes, places and names: it never suggests one the caller didn't say
  (it once offered the example size from its own instructions, and in the
  18:14 call it took "I just fast first" for Perth and "Best" for yes); if it
  caught only part, it asks for it again slowly (a size number by number, a
  town or a name spelled out, or the postcode). Only a clear yes is a yes. It
  looks up only a place the caller clearly said. Deepgram also listens out for
  "motorway" and "junction".
- The caller can talk over it: two words or more (not "yeah" or "okay") and
  the voice stops at once (`clear`); what they heard is kept with `…`. A short
  "yes" said over the last moments of a question is taken as the answer once
  the question has played.
- Audio goes to Vonage one 20 ms frame (640 bytes) per message, as its docs
  require; Vonage buffers about a minute of it.
- Same rules as the turn-based receptionist (the brief is shared), the same
  last check against prices and times on every sentence, and the conversation
  kept on the call in the same form, from the greeting on, so a hang-up, the
  sweep and the apps work unchanged. A caller who hangs up before a word gets no
  link.
- The caller decides when the call ends: Claude asks if there's anything else
  and ends only when they're done. A caller who wants a person gets a call back
  (`call_back`) and the conversation carries on. Silence: "Are you still
  there?" after 10 s (45 s while they've gone to check something, `hold`), then
  15 s more before voicemail (never spoke) or goodbye and the link. The ceiling
  is eleven and a half minutes or 80 caller turns (a reply still on its way
  gets 15 s more); then the goodbye says the team will ring back, and the call
  is marked for a call back, notes or not. The goodbye hangs up within 40 s of
  starting whatever happens. Vonage ends the socket at 790 s, the function at
  800 s (the Pro plan's limit): the worst case (13 s to start, 690 s, 15 s,
  40 s) ends at 758 s. Logs count the replies got ready early and how many
  were used (each one is a request).
- Claude or ElevenLabs going quiet mid-stream (8 s and 5 s) counts as a
  failure, so the caller is never left in silence. A database error closes the
  socket and the event webhook carries on from what was kept; if even that
  fails, the caller gets voicemail rather than being cut off.
- When anything fails, Vonage asks the connect's event URL (`kind=live`) what
  next (`handleLiveEvent`): the socket never opened, or closed with nothing
  kept, gives the turn-based receptionist; greeted but never heard gives
  voicemail; cut off mid-conversation gives a goodbye in Vonage's voice and the
  link. A goodbye the live voice said ends the call. If Vonage will not take
  the socket step at all, the next try is the turn-based receptionist.
- A caller who asks for a person: Claude first asks their name and what it's
  about, once, in one question (not if it has them already, they'd rather not
  say, or it's urgent), then says it is trying Abdullah and sets
  `put_through` in its notes. The receptionist rings Abdullah from our number
  (`PHONE_TEAM_NUMBER`, default 07423 262955; a caller on that number is never
  rung back to itself). He hears who it is, from the receptionist's notes as they
  are when he picks up (the leg's answer URL makes it then: name, problem,
  tyre size, where they are) and their number, and presses 1 to take
  the call or 2 to hear it again (he can press while it is still reading).
  - From the moment it rings the call is marked for a call back, so a caller
    who gives up waiting is rung back. While it rings (30 s, then about 20 s of
    details) the caller hears "it's still ringing" every 12 s, never "are you
    still there?", and Claude is shown it is ringing if they talk meanwhile.
  - He presses 1: `answered_slot` becomes his slot while the call is still the
    receptionist's (`acceptTeamCall`), and he hears a ringing tone. Within a
    second the receptionist tells the caller, keeps the conversation and closes
    its socket once the words have played. The event webhook then hands the
    call to him (`claimTeamCall`: answered, "Abdullah (put through by the AI
    receptionist)") and puts the caller in; the call starts, and is recorded,
    as they join. If the receptionist failed first, the same happens. 12 s
    later the conversation is kept: the summary without "Wants a call back"
    plus "Put through to Abdullah", no link; or, if the caller hung up within
    3 s of the hand-over, as a call back with the link if it's needed.
  - He has gone again before the caller reaches him, or hangs up within 10 s
    of it (also when the hand-over was saved just as he went): the caller hears
    he has just dropped off and will ring them back (and gets the link if it's
    needed), and the call is the receptionist's again, marked for a call back.
    After that, his hanging up ends the caller's leg as for any answered call.
  - Not picked up (or a minute gone): the caller is told Abdullah will ring them
    back, and Claude is told not to try again once they've heard it (told
    over, before a word was out, it's said after their answer). A late pick-up
    still puts them through for up to 150 s; then, or when the receptionist says
    goodbye, the call to him is ended, and a 1 after the goodbye takes nothing.
    No key from him: he hears the caller will be told he'll ring back.
  - His leg is a `transfer` leg in a `team:<time>` slot (no database change).
    When the caller hangs up, his leg is ended; when he hangs up after taking
    the call, so is theirs. The sweep never texts the link for a call that was
    put through. With `PHONE_TEAM_NUMBER=off` Claude is told nobody can be put
    through, and offers a call back instead.
- `PHONE_AI_LIVE=off` goes back to the turn-based receptionist while the keys
  stay. `PHONE_VOICE_ID` and `PHONE_VOICE_MODEL` pick another ElevenLabs voice
  or model.
- Logs carry timings only (time to Claude's first words, the voice's first
  audio, why a call closed), never what was said.
- Code: `lib/phone/live/` (`session.ts` the conversation, `deepgram.ts`,
  `elevenlabs.ts`, `claude-live.ts`, `lookups.ts` what can be checked on the
  call, `frames.ts` audio for Vonage, `socket.ts` the route's checks), `app/api/webhooks/vonage/live/route.ts`, and
  `handleLiveEvent` / `liveRecord` in `flow.ts`. The site's proxy leaves the
  socket path alone.

## After the call: the booking, and Abdullah told

- The live receptionist notes how many tyres (1 to 6) and when they want it,
  as well as the size. The summary carries "Tyres: N." and "When: ...". The
  quick booking behind the texted link gets the size in the catalogue's form
  (`205/55/R16`, when it can be read) and the count, so on the link the caller
  only checks them. The price still goes to the admin to confirm, as before.
- Once the link is texted for the AI receptionist, or a caller from abroad is
  left waiting for a call back, the team member (`PHONE_TEAM_NUMBER`,
  Abdullah) is rung from our number. What he hears is made when he picks up:
  who called, which key, the summary, and what was done (the link texted, and
  the price coming to him in Assisted Chat; or the number from abroad to ring
  back, said digit by digit). He presses 1 to hear it again, or asks about the
  call; Claude (`claude-opus-5-5`, low effort) answers in a sentence or three
  from the call as kept, and he can ask again (up to 7 times). Silence or
  another key ends it.
- Not when he took the call himself (pressed 1 when rung for the caller), when
  the call came from his phone, when no text went, when an open link was only
  sent again (one brief per booking), when the caller hung up before saying
  who or what (nothing to tell), or with `PHONE_TEAM_NUMBER=off`. It is rung
  after the caller's call has ended, and his voicemail picking up ends it
  (`machine_detection: hangup`). Its events (`kind=brief`) keep nothing.
- "When" is not put on the booking: the link always files it as a callout.
  A day and time (or "at the garage") the caller asked for is in the booking's
  notes and the brief, for the admin to set when confirming the price.

## Customers rung with updates

- With `PHONE_ASSISTANT=on`, when the driver app sets a Tyre Rescue booking
  en route and the customer gave a UK mobile, the customer is rung from our
  number: "Your fitter is on the way to you now. Please stay with the vehicle,
  somewhere safe. If anything has changed, press 1 now and the team will ring
  you straight back." No price and no time is said. Pressing 1 sends the
  iPhones "Ring back: fitter on the way" with the name, number and booking
  reference; anything else says goodbye.
- Only the driver app's en route step rings (not an office change), after the
  driver's answer has gone. The call is not kept with the phone calls, and its
  events (`kind=update`) keep nothing. Code: `ringOnTheWay` in `flow.ts`,
  `lib/phone/update-call.ts`, and the driver's status route.

## The iPhones (Assisted Chat)

- Signing in to Assisted Chat registers the iPhone's VoIP token
  (`POST /api/mobile/admin/phone/line/device`), tied to that sign-in; signing out removes it.
  Only admins ring, and an iPhone whose sign-in was revoked (Devices) stops ringing at once.
  An iPhone that has not allowed the microphone is not registered: the admin would answer
  and the customer would hear nothing.
- A number calling 5 times in 2 minutes does not ring the iPhones.
- A call sends each iPhone a VoIP push (`apns-push-type: voip`, topic
  `uk.tyrerescue.assistedchat.voip`, expires after the ring time). iOS wakes the app, which
  shows the call on the iPhone's own call screen (CallKit). Apple requires every VoIP push to
  show a call, so a push the iPhone cannot take shows and ends at once.
- **Answer**: the app first tells the website (`POST …/line/calls/<id>/answering`), which
  holds voicemail off for up to 15 s while the iPhone joins; a 409 means the call was taken
  or the caller went, and the call screen closes. Then it signs in to Vonage afresh as that
  admin (`staff-<user id>`, made on first use) and joins the waiting customer. First to
  answer takes it; a later one hears "already answered".
- An iPhone that takes the call and drops within 8 s (a failed join, a lost signal) sends
  the customer to voicemail instead of hanging up on them.
- While it rings, the iPhone asks the website every 2 s whether the call is still ringing,
  and stops the moment someone else answers or the caller hangs up. The iPhone stops at
  the ring time; the website waits 2 s more, then the customer goes to voicemail.
- **More → Phone line (test)** in the app: whether this iPhone rings, a test ring with
  nobody on the line, calling a number from 0131 287 7618, and recent calls with call back.
- Native code: `assisted-chat-app/modules/tr-phone` (Swift: PushKit, CallKit,
  `VonageClientSDKVoice` 2.9.0) and `assisted-chat-app/plugins/with-tr-phone.js`
  (background modes `voip` and `audio`), on the app branch `feat/assisted-chat-phone`.
- The Apple push key is `PHONE_APNS_*`, or the customer app's `CUSTOMER_APNS_*` when that
  key serves the whole team (all apps are team BXK52CMHR2). If the test ring reports
  `TopicDisallowed`, that key is limited to one app and a team key is needed.

Test page: **Admin → Phone → Test page** (`/admin/phone/test`, admins only): the number to
ring, what is ready and what is not, and a "Ring my iPhone" button.

## WhatsApp (Messages API)

Since 18 Dec 2026 0131 287 7618 is also a WhatsApp Business number ("Tyre Rescue",
Meta business portfolio "Tyre Rescue", linked to Vonage on the master API key). Calls to
the number are not affected. Messages do not reach a WhatsApp app on a phone: Vonage
passes each one to our website, and staff read and answer them in Assisted Chat.

- A customer writes: Vonage posts it to `/api/webhooks/vonage/messages/inbound` (signed
  like the voice webhooks: HS256 JWT with the account signature secret over the body).
  We keep it once (`whatsapp_messages`, keyed on Vonage's `message_uuid`; Vonage sends
  again after any error, so a second copy is ignored) and push "WhatsApp from <name>" to
  the staff iPhones (`whatsapp_message`, with the customer's number).
- Text, photos (and stickers), voice notes, videos, files, locations, button replies and
  reactions are kept. Vonage deletes a customer's photo or file after 48 hours, so it is
  copied into `whatsapp_media` as it comes in (up to 8 MB; failing that, on first look).
  The app gets it through `/api/mobile/admin/phone/whatsapp/media/<id>`, in byte ranges,
  only as a photo (not SVG), audio, video or PDF; anything else is a download with a
  sandbox CSP, so a customer's file cannot run on our site. Only Vonage hosts are fetched.
- A message to another number on the same application is ignored.
- Staff reply from the app (`POST /api/mobile/admin/phone/whatsapp/<number>`): saved
  first, then sent from our number with our row id as `client_ref`. WhatsApp only takes a
  free message within 24 hours of the customer's last one; outside that we refuse (409)
  rather than send, as it takes an approved template, which we do not send yet.
- What happened to a reply comes to `/api/webhooks/vonage/messages/status` and only moves
  it forward (submitted, delivered, read; rejected or undeliverable last). If Vonage did
  not answer when we sent, the reply shows "may not have gone" until Vonage says otherwise.
- Opening a customer's messages in the app marks what they sent as read for everyone.

Set-up in the Vonage dashboard (the owner's yes): the application gets the Messages
capability (inbound and status URLs above, webhook version v1), and the WhatsApp number
is linked to the application (Messaging → External accounts → Link to an application).

## Code

| Path | What |
| --- | --- |
| `scripts/vonage-phone-calls.sql` | Tables `phone_calls`, `phone_call_legs` (additive, repeatable) |
| `scripts/vonage-phone-app.sql` | Table `phone_app_devices`, leg kind `app` (additive, repeatable) |
| `scripts/vonage-phone-menu.sql` | Columns `phone_calls.department` and `rang_at` for the menu (additive, repeatable) |
| `scripts/vonage-phone-recording.sql` | Columns `phone_calls.call_recording_url`, `_seconds`, `_at` for call recordings (additive, repeatable) |
| `scripts/vonage-whatsapp.sql` | Tables `whatsapp_messages`, `whatsapp_media` (additive, repeatable) |
| `lib/phone/whatsapp.ts`, `lib/phone/whatsapp-webhook.ts`, `app/api/webhooks/vonage/messages/[hook]` | WhatsApp: reading Vonage's webhooks, keeping messages, sending replies |
| `app/api/mobile/admin/phone/whatsapp/*` | The app's WhatsApp API: inbox, a customer's messages and replies, photos and files |
| `public/phone/recording-notice.json` | What a customer we call hears when they answer (the connect's `onAnswer`) |
| `lib/phone/voip-push.ts` | VoIP pushes to the iPhones (APNs over HTTP/2) |
| `app/api/mobile/admin/phone/line/*` | The app's API: device, session, status, test ring, calls, voicemail audio (`calls/<id>/voicemail`, in the byte ranges the iPhone player asks for) |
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
| `PHONE_RING_STAFF` | Which staff SIMs also ring on every call: names, `all` or `none` (default) |
| `PHONE_APNS_KEY_ID`, `PHONE_APNS_TEAM_ID`, `PHONE_APNS_PRIVATE_KEY` | Only if the customer app's APNs key cannot be used (see above) |
| `PHONE_RING_SECONDS` | Seconds before voicemail, 10–40 (default 25) |
| `PHONE_ASSISTANT` | The ceiling for the AI receptionist: `off`, `test` (default; both: never) or `on` (the app's switch decides) |
| `ANTHROPIC_API_KEY` | Claude API key (Claude Console): switches the AI receptionist on in the assistant's place |
| `PHONE_AI` | `off` brings back the scripted assistant while the key stays |
| `PHONE_AI_MODEL` | Another Claude model for the receptionist (default `claude-opus-5-5`) |
| `DEEPGRAM_API_KEY` | Deepgram key: with the ElevenLabs and Claude keys, the live receptionist |
| `GOOGLE_TTS_API_KEY` | Google Cloud key limited to the Text-to-Speech API: the live receptionist's voice (Chirp 3 HD Aoede, the owner's pick of 19 Dec 2026), streamed; ElevenLabs speaks a sentence it cannot start and for the minute after |
| `PHONE_VOICE_GOOGLE` | Another British Chirp 3 HD voice (default `en-GB-Chirp3-HD-Aoede`) |
| `ELEVENLABS_API_KEY` | ElevenLabs key (Text to Speech access): the live receptionist's backup voice (its only voice without the Google key) |
| `PHONE_AI_LIVE` | `off` keeps the turn-based receptionist while the keys stay |
| `PHONE_AI_SPEED` | `standard` turns off Claude's fast mode on live calls (fast costs twice as much per token) |
| `PHONE_VOICE_ID`, `PHONE_VOICE_MODEL` | Another ElevenLabs voice or model (default George, `eleven_flash_v2_5`) |
| `PHONE_TEAM_NUMBER` | Who the live receptionist rings for a caller who wants a person (default Abdullah, 07423 262955; `off`: nobody, the team rings back) |

Without the first four the system is off: webhooks answer 503 and the panel page says
"not set up yet". `VONAGE_API_KEY`/`VONAGE_API_SECRET` are only used by the set-up script.

## Going live (each step needs the owner's yes)

1. Run `scripts/vonage-phone-calls.sql` (done 16 Dec 2026) and `scripts/vonage-phone-app.sql`
   on the production database.
2. Deploy the code. Nothing calls it yet, so nothing changes for customers.
3. `node scripts/vonage-phone-setup.mjs create-app` then `create-user`.
4. The owner adds the settings above in Vercel (secrets are pasted by the owner), redeploy.
5. `node scripts/vonage-phone-setup.mjs link-number`: calls to 0131 287 7618 now reach us.
6. Install the Assisted Chat build with the phone line, sign in, open More → Phone line and
   tap "Ring this iPhone". Then ring 0131 287 7618 from another phone and follow the test
   page: answer on the iPhone, let one go to voicemail, hang up early, call back from the app.
7. Rotate API secret 1 (it was shown on screen during sign-up).
8. The menu: run `scripts/vonage-phone-menu.sql` first, then deploy the code that plays
   it. The other order would break calls (the code needs the new columns); this order is
   safe, as code from before the menu keeps working with them. Going back to the code
   from before the menu is safe too, the columns can stay, but anyone at the menu at
   that moment is cut off.
9. Recording every call: run `scripts/vonage-phone-recording.sql` first, then deploy the
   code that records. The other order would stop the call lists loading and lose the
   recordings made meanwhile (the code reads the new columns); calls themselves keep
   working either way. Then one test call each way: an answered inbound call, a call we
   place to a mobile that answers, and one to a number that is busy or switched off
   (what the one calling hears: our ringing tone, not the network's busy tone).

10. WhatsApp: run `scripts/vonage-whatsapp.sql`, deploy, then give the application the
    Messages capability and link the WhatsApp number to it (above). Test: write to the
    number from a phone, see the push and the message in the app, and reply.

0131 287 7618 is the public number for calls and WhatsApp. The receptionist and the shared
parts of the site (`lib/config/site.ts`, the floating contact bar, schema.org data, the Google
Ads call tracking, the email brand) read it from `lib/config/business-contact.ts`
(`BUSINESS_PHONE_*`, `BUSINESS_WHATSAPP_DIGITS`). Many pages, emails and invoices (the
booking-invoice-sync INSERT too) carry it as a literal, so a number change greps for
`0131 287 7618`, `01312877618` and `441312877618`. No `NEXT_PUBLIC_` variable overrides it.
The customer app (`tyre-rescue/src/config.ts`, no `EXPO_PUBLIC_` override) and the driver app
(`driver-app/app/(tabs)/jobs/[ref].tsx`) keep their own copies and change only with a new build.
The staff "Today's calls" list counts rings on the phone line and on the old number, and a call
to the old number that bOnline forwards is counted once (`lib/calls/daily-callers.ts`).
0333 015 2519 (bOnline) is the old number: keep it forwarding to 0131 287 7618, passing on the
caller's number, while customers still have it, until the owner decides to port it (Vonage
dashboard → Numbers → Port your numbers) or let it go. bOnline still reports its calls, and
`BONLINE_LEGACY_LINE_*` keeps them from being taken for a customer.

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

## The receptionist's switch in the app

Owner, 19 December 2026: the AI receptionist is switched on and off from the
top of Phone line in Assisted Chat (`PUT /api/mobile/admin/phone/line/receptionist`
with `{ "on": true | false }`; the status route carries its state). It is a row
in `phone_settings` (`scripts/vonage-phone-switch.sql`), with who changed it and
when.

- `PHONE_ASSISTANT` on Vercel stays the ceiling. Only while it is `on` does the
  switch decide (owner, 19 December 2026: "عند تشغيله يرد على اي مكالمة و ليس
  فريق الدعم"):
  - **On:** the receptionist answers every call straight after the menu,
    whatever the caller pressed (1, 2, 3, 4 or nothing), and nothing rings. The
    menu adds "To talk to our virtual assistant, press 4." 1, 2 and 3 are kept
    as the section; 4 or no key is none. Landlines, withheld numbers and numbers
    abroad reach the live receptionist too: no text reaches them, so it takes
    details for a call back (a withheld caller is asked for a number, read back
    digit by digit). Customers are rung when their fitter sets off. A caller who
    hangs up before it took anything down is a "Missed call" alert, 15 s later.
    Calls it took are not in the app's Missed filter.
  - **Off, or never set:** the team's phones ring and an unanswered call goes to
    voicemail; the receptionist never answers, and 4 and 9 are keys not on the
    menu. No fitter-on-the-way calls. Switched on while a call rings: the
    receptionist takes it when the ringing stops, as before.
  - `test` or `off` on Vercel: the app shows it and cannot change it.
- Read once per signed Vonage webhook, by the live socket, the sweep and the
  fitter-on-the-way call (`lib/phone/receptionist-switch.ts`). If the database
  cannot be read: the switch as this server last read it, or else off.
