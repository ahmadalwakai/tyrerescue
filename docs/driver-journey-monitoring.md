# Admin confirmation of inferred driver journeys

The server compares fresh, identified Online driver GPS with today's open
bookings in Europe/London. All booking origins and types participate, including
unassigned bookings and administrator-created bookings. No observation changes
payment, price, stock, booking status, assignment, or customer tracking.

## Operator flow

1. The driver remains Online and permits location sharing. A booking reference
   is not required for native background uploads.
2. Repeated location evidence suggests a driver is approaching a booking or is
   already nearby. What happens next depends on the booking's assignment:
   - **Assigned to this driver:** assigning him already answers the question, so
     the journey is monitored at once, with no question to answer (the near and
     stopped alerts below still come). This needs
     the job to be his *target*: the job he marked en route in the driver app
     after it was assigned to him (a job handed over already en route does not count),
     or else his only job that is due now. A job is due when it is ASAP, marked
     en route, or its slot is no more than 90 minutes away. With two due jobs
     and neither marked en route, nothing is monitored until he marks one.
     He must be seen approaching it; passing within 500 m is not enough.
   - **Assigned to another driver:** never asked about, never monitored for him.
   - **No driver assigned** (dispatched by phone, say): the server stores a
     proposal and sends an iPhone push, as below. Not while the driver has
     marked one of his own jobs en route: he has said where he is going.
3. Opening the notification fetches the authenticated current event and opens
   Assisted Chat's **Driver journeys** popup. The admin answers **Yes** or **No**.
4. Yes enables admin-only journey monitoring. No suppresses that driver/booking
   pair for the rest of the London service day, unless the admin later assigns
   him the booking. Assigning him while the question is open answers it.
   Multiple admins cannot save conflicting answers. Old, stale or cancelled
   proposals cannot be confirmed, nor can a booking another driver now has.
5. A confirmed journey can produce a push when road ETA is five minutes or less
   and when a continuous stop exceeds two minutes. The feed retains the event
   and displays current GPS/ETA information. Monitoring ends on arrival, work
   starting, cancellation, completion or the next London service day. It also
   ends when another driver gets the booking or the driver marks a different job
   en route. Monitoring started by the assignment also ends when he no longer
   has the job (declined or unassigned) or is 5 km farther from it than his
   closest approach; it starts again if he heads back towards it, but not once
   he has reached it that day. Giving him a second job does not end it.

The feed is separate from existing booking alerts. Notification content selects
an event ID; it never authorises a decision or supplies trusted booking details.

## Evidence and limits

- Candidate evidence spans at least 30 seconds. Approach proposals require
  meaningful progress and heading alignment within 20 km. Moving nearby
  proposals are within 500 m. Stationary nearby proposals require tighter
  accuracy (25 m), stability and a distance of 150 m or less.
- Inference requires genuine, increasing GPS sample timestamps, age no more
  than 60 seconds and accuracy of 50 m or better. Implausible jumps are rejected.
- Road ETA comes from the existing Mapbox driving service, at most once per
  minute per confirmed journey. Two genuine ETA checks at or below 300 seconds
  are needed. A missing route never becomes a straight-line ETA estimate.
- Stops require previous travel, continuous samples no more than 60 seconds
  apart, a stable 25 m area and low/unknown speed. Arrival within 75 m suppresses
  stop alerts, and no stop alert is sent within 300 m of the pin (a pin from a
  postcode alone can sit well away from the car). The near alert is sent once
  per driver, job and day. Missing GPS is never evidence that a driver has stopped.
- Native requests ask for stationary updates every 20 seconds. iOS/Android
  control actual background delivery. Force quit, missing permissions, battery
  restrictions or connectivity may interrupt evidence and delay/miss an alert.
- Suggestions expire after ten minutes. Unanswered expired suggestions can be
  proposed again after a 15-minute cooldown, using a new immutable event ID.
  An explicit No remains suppressed for that day while the booking has no
  driver.
- Every write rechecks the assignment in SQL, so a reassignment that lands
  between reading the bookings and writing cannot start, confirm or update a
  journey for the wrong driver.
- Durable driver leases, observation revisions and unique event keys prevent
  duplicate inference/events across server instances. External sends have
  durable claims, bounded transport waits and up to three attempts when no
  iPhone relay ticket was accepted. Retries require the condition still to be
  current. Partial success is not broadcast again to already accepted devices.
  Relay acceptance does not prove APNs/device delivery.

## Release status and remaining device checks

The authorised 21 October 2026 release applied `0029_driver_journey_monitor.sql`
to production, deployed the server evaluator/routes, and delivered Assisted Chat
1.0.12 (46) to internal TestFlight. The new server is live on www.tyrerescue.uk;
see [the release record](releases/tyrerescue-production-2026-10-21.md).
The corresponding driver native app was not built by this release. Driver
background GPS changes require that app update if the installed driver version
does not already report Online unassigned-driver GPS.

For subsequent deployments and physical verification:

- Apply `0029_driver_journey_monitor.sql` to the target environment using the
  normal migration process. It adds three admin-only tables and indexes.
- Deploy the server routes and evaluator, with the existing protected Mapbox
  credentials and admin iOS push registration configured.
- Release updated Assisted Chat and driver apps. Driver native permission
  descriptions changed; existing installed binaries do not gain that wording.
- Verify on physical iPhones with isolated driver/admin accounts and synthetic
  bookings: locked admin phone, Online unassigned driver, Maps in foreground,
  Yes/No, cancellation, approach, stop, resumed travel, lost GPS and Offline.

No customer mutation or real push was performed during development or release
verification. Local checks include 289 Vitest
tests, 19 native-module VM tests and ten in-memory PostgreSQL scenarios with
Mapbox and notification transports replaced. Both apps and the scoped server
TypeScript program pass. Actual phone delivery remains unverified.
