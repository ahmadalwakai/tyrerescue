# Driver routes

Planning scheduled jobs by day: the office groups a day's scheduled bookings into
routes, orders the stops, and assigns a whole route to a driver. Added on branch
`feat/admin-routes` (2 December 2026).

## What it does

**Admin app (assisted-chat), More > Routes**

- Pick a day (today, tomorrow, or step by day). The screen lists that day's
  scheduled bookings that are not on a route, and the routes already built.
- Select bookings and create a route, or add them to an existing route.
- On a route: choose or change the driver, move stops up and down, remove a stop,
  ask for a suggested order, see the stops on a map, assign the route, delete it.
- Each stop shows the two-hour arrival window, the planned arrival, and a warning
  when the plan reaches it after the window. A late stop has "Text new time",
  which sends the customer an SMS after a confirmation.
- Assigning a route assigns every stop to the driver through the normal
  assignment path: the customer gets the usual "driver assigned" email, a previous
  driver is told the job has gone, and the new driver gets one push for the route.
  Stops that cannot be assigned (cancelled, completed) are reported and skipped.

**Booking type colours (admin app)**

Emergency is red and scheduled is orange, on a tag that shimmers while the booking
is live. The shimmer stops for settled bookings and when the device asks for
reduced motion. Used in Routes, All bookings (list and detail), Active jobs and
Today's bookings, with a matching coloured left edge on the card.

**All bookings filters and badges**

New filters for booking type and visit day (today, tomorrow, next 7 days), Kerbside
Tyres in the project filter, and badges for payment state, special order and the
advert source.

**Driver app, Jobs > Today's route**

The assigned route for today or tomorrow in the office's order, with the window,
address, tyres and planned arrival for each stop, Navigate for each open stop and
a link to the job. The route push and the Alerts entry open this screen.

## Data

Migration `0046_driver_routes` adds two tables and changes nothing existing:

- `driver_routes`: one route for a day, optionally with a driver. A driver has at
  most one route per day (unique partial index). Status is `draft` or `assigned`.
- `driver_route_stops`: `booking_id` is the primary key, so a booking is on at most
  one route. Deleting a route or a booking removes its stops.

The migration was rehearsed on a Neon branch and then applied to production on
2 December 2026, with its record in `drizzle.__drizzle_migrations`. The tables are
empty and unused until this branch is deployed.

## API

| Route | Use |
| --- | --- |
| `GET /api/mobile/admin/routes?date=` | The day: bookings, routes with plans, drivers |
| `POST /api/mobile/admin/routes` | Create a route `{date, driverId?, bookingIds?}` |
| `PATCH /api/mobile/admin/routes/[id]` | Set the stop order and/or the driver |
| `DELETE /api/mobile/admin/routes/[id]` | Delete a route (bookings keep their driver) |
| `POST /api/mobile/admin/routes/[id]/suggest` | Suggested stop order and its plan |
| `POST /api/mobile/admin/routes/[id]/assign` | Assign every stop to the driver |
| `GET /api/driver/day-route?date=` | The driver's own assigned route |

`GET /api/mobile/admin/bookings` gained `bookingType`, `scheduledFrom` and
`scheduledTo`, and each item carries `specialOrder`, `adSource` and the payment
label. `GET /api/admin/active-jobs` items carry `bookingType`.

## How the plan is estimated

`lib/routes/plan.ts` is pure and has no map service behind it. Distance is the
straight line times 1.3, speed is 25 mph, time on site is 15 minutes plus 10 per
tyre (75 at most), and the arrival window is two hours from the booked time. A
route starts from the driver's last known position when that is recent, otherwise
from the garage. These numbers order stops and flag likely lateness; they are not
a promise to the customer. Up to eight stops are ordered exhaustively, larger
routes by nearest neighbour and 2-opt. Stops already under way keep their place.

Each route carries two sets of timings (3 December 2026):

- `schedule`, the fixed timetable: every stop in the saved order, out from the
  garage in time for the first window and back. It depends only on the bookings
  and their order, so it reads the same whenever it is loaded. The screen's
  "planned" time comes from here, and a finished stop keeps it next to the time
  the job was completed.
- `plan`, the live one: the stops still to do from where the van is now. A job
  under way is timed first, wherever it sits in the saved order. When a stop's
  live arrival is five minutes or more away from its planned one, the screen adds
  "now expected". Waits and lateness come from the live plan, and every wait is
  shown.

Both end with the drive back to the garage (`returnMiles`, `returnMinutes`,
`backAtMs`). That leg is reported on its own: `totalMiles` and
`totalDriveMinutes` still cover the stops only, and the order suggested for a
route does not take it into account. The route line on the screen adds it in and
shows "back at the garage about".

## Auto-plan

`lib/routes/auto-plan.ts`. Two ways to run the same planner; both only make draft
routes without a driver. Choosing a driver and assigning stays a person's step,
because assigning emails the customers.

- **On demand**: the "Auto-plan" button on the Routes screen,
  `POST /api/mobile/admin/routes/auto-plan` with `{ date }`.
- **Automatic**: the switch on the same screen
  (`GET`/`PUT /api/mobile/admin/routes/settings`, off by default). When on, the cron
  `/api/cron/auto-plan-routes` (18:00 UTC daily, `vercel.json`) drafts the next
  London day once and creates a `routes.drafted` admin notification. A retried
  cron does nothing: the day it last planned is stored.

How it splits the day: one group per 8 stops, grouped by area (k-means with
farthest-point seeds, no randomness), each ordered by the existing `suggestOrder`.
While a route cannot keep every arrival window, its late stops move to a route of
their own, up to 6 driverless drafts per day. Left out and counted in the result:
garage fittings, bookings without a map position, bookings that already have a
driver, and jobs under way or finished. Existing routes are never changed, so
running it again only picks up bookings that are still unrouted.

Migration `0047_route_planner_settings` adds the one-row settings table. It must be
applied before the server is deployed: the settings endpoints and the cron read it.

## Releasing

- Server: deploy this branch. Both apps tolerate the old server (new fields are
  optional), but the Routes and Today's route screens need the new endpoints.
- Admin app: `ci/assisted-ios62-codemagic` pins the 1.0.18 (62) sources by hash.
  A build with these changes needs a new release folder and manifest and a new
  build number.
- Driver app: needs a new build number above 1.3.1 (5).

## Not verified

The new screens pass typecheck, lint and the app test suites, but have not been
run on a device or against a deployed server.
