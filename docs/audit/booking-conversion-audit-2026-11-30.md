# تدقيق هندسي عكسي لمسار الحجز الإلكتروني — Tyre Rescue

**التاريخ:** 2026-11-30
**الكود المُدقَّق:** الفرع `redesign/customer-app` عند `20395246`. هذا هو نفسه رأس `origin/master` الذي يُنشر تلقائياً إلى الإنتاج، فالتقرير يصف الكود الذي يعمل الآن على `www.tyrerescue.uk`.
**النطاق:** الرحلة من إعلان Google حتى حجز مدفوع ومؤكَّد، وما يحدث بعده في الإدارة والسائق.

## مفتاح الأدلة

| الرمز | المعنى |
|---|---|
| ✅ | تحقّقتُ منه بنفسي: قرأت الكود، أو شغّلته، أو رصدته على الموقع الحي |
| 🔎 | وجده وكيل فرعي بقراءة الكود، ولم أُعِد فحص كل سطر منه |
| ❓ UNVERIFIED | لا دليل كافٍ، والسبب مذكور بجانبه |

## ما فعلته وما لم أفعله

- **قرأت الكود:** معالج الحجز (`components/booking/*`)، و`/api/bookings/{quote,create,confirm,validate-location}`، و`/api/stripe/webhook`، و`lib/payments/stripe-webhook-store.ts`، و`lib/inventory/stock-service.ts`، و`lib/availability.ts`، و`/success/[ref]`. أكمل ثلاثة وكلاء فرعيين قراءة التتبّع، والمزامنة، والأمان.
- **شغّلت مجموعة الاختبارات** (`vitest`) مع توجيه `DATABASE_URL` و`STRIPE_SECRET_KEY` إلى عناوين ميتة، فلم يصل أي شيء إلى الإنتاج. النتيجة: 3,487 نجح و**17 فشل**.
- **فحصت الموقع الحي** بمتصفح، بقراءة فقط، على مقاسي سطح المكتب والجوال (375×812):
  - فتحت `/book` بمعاملات UTM.
  - قطعت الخطوتين 1 و2 حتى إدخال الرمز البريدي G31 1PD.
  - **توقفت قبل خطوة السعر**، لأن طلب عرض السعر يكتب صفّ `quotes` وحجزَ مخزون في قاعدة الإنتاج.
- **لم أُنشئ** أي حجز أو PaymentIntent، ولم أرسل أي SMS أو بريد، ولم أغيّر أي إعداد إعلاني.
- **رُفض استعلام القراءة فقط على قاعدة الإنتاج** من مُصنِّف الصلاحيات، فلم أنفّذه. لذلك كل الأرقام الفعلية في هذا التقرير (نسب التحويل، عدد الحجوزات المتروكة، نسبة `gclid`) **UNVERIFIED**.
  - السكربت جاهز في مجلد المسودات لديّ، ويعمل داخل `BEGIN READ ONLY` ويطبع أعداداً مجمّعة فقط دون بيانات شخصية.
  - يمكن تشغيله إن وافقتَ.

---

## 1. خريطة معمارية النظام

```mermaid
flowchart LR
  subgraph Client["المتصفح / تطبيقات الجوال"]
    ADS[إعلان Google<br/>utm_campaign=book-online-glasgow] --> BOOK["/book<br/>BookingWizard (client)"]
    BOOK --> SUCC["/success/[ref]<br/>SuccessContent"]
    BOOK -. gtag / Consent Mode .-> GADS[(Google Ads<br/>AW-18601270933)]
    SUCC -. conversion .-> GADS
    CAPP[تطبيق العميل<br/>tyre-rescue/] --> API
    DAPP[تطبيق السائق<br/>driver-app/] --> API
    AAPP[تطبيق الإدارة<br/>admin-app/] --> API
  end
  subgraph Vercel["Vercel — Next.js 16 (proxy.ts = middleware)"]
    API["/api/bookings/*<br/>quote · create · confirm · validate-location"]
    WH["/api/stripe/webhook"]
    CRON["Vercel Crons<br/>reconcile-payments · release-reservations<br/>admin-booking-operations · booking-reminders …"]
    ADMIN["/admin (لوحة الإدارة)"]
    PARTNER["/api/integrations/*/bookings<br/>مواقع الشركاء"]
  end
  API --> DB[(Neon Postgres<br/>bookings · quotes · inventory_reservations<br/>payments · payment_events · availability_slots)]
  WH --> DB
  CRON --> DB
  ADMIN --> DB
  PARTNER --> DB
  API --> STRIPE[(Stripe PaymentIntents)]
  STRIPE --> WH
  API --> MAPBOX[(Mapbox: geocode + distance)]
  API --> WEATHER[(Weather API → surcharge)]
  API --> REDIS[(Upstash Redis → rate limit)]
  API --> NOTIF[(Email · VoodooSMS · Expo push · Web push)]
  WH --> NOTIF
```

**ملاحظات معمارية** ✅

- **منطق الحجز** موزّع على ثلاث طبقات:
  - المتصفح يحسم نوع الخدمة واختيار الإطار الطارئ تلقائياً.
  - `quote` يحسب السعر ويحجز المخزون حجزاً ليّناً.
  - `create` يُنشئ الحجز وPaymentIntent.
- **مصدر الحقيقة للسعر** هو `quotes.breakdown` على الخادم، ولا يُقبل سعر من العميل. هذا تصميم سليم.
- **الوصول إلى قاعدة البيانات** مزدوج: `drizzle` عبر `@/lib/db`، و`Pool` خام يُنشأ ثم يُغلق في كل طلب (`quote` و`create` والـ webhook store).
- **حالة المعالج** تُحفظ في `localStorage` (`tyrerescue_booking_draft`، صالحة 24 ساعة). أما UTM و`gclid` ففي `sessionStorage` (`tr_utm`).

---

## 2. مخطط تسلسل الحجز من البداية إلى النهاية

```mermaid
sequenceDiagram
  autonumber
  actor C as العميل (زائر إعلان)
  participant W as BookingWizard
  participant Q as POST /api/bookings/quote
  participant K as POST /api/bookings/create
  participant S as Stripe
  participant F as POST /api/bookings/confirm
  participant H as Stripe webhook
  participant DB as Postgres
  participant G as Google Ads

  C->>W: يفتح /book?utm_…&gclid=…
  W->>W: useUtmCapture → sessionStorage tr_utm (first-touch)
  C->>W: نوع الخدمة → الموقع (validate-location) → تفاصيل الإطار → اختيار إطار → الموعد
  W->>Q: lat,lng,bookingType,serviceType,tyreSelections,scheduledAt
  Q->>DB: validateScheduledSlotForBooking (يعدّ awaiting_payment كإشغال)
  Q->>DB: BEGIN · FOR UPDATE SKIP LOCKED على tyre_products · INSERT inventory_reservations (تنتهي بعد 15 د) · INSERT quotes · COMMIT
  Q-->>W: quoteId, breakdown, expiresAt (+ distanceMetadata/debug يحويان selectedDriverId)
  C->>W: الاسم/البريد/الهاتف → "Continue to payment"
  W->>K: quoteId + بيانات العميل + utm/gclid
  K->>DB: BEGIN · SELECT quote FOR UPDATE · فحص الموعد/الانتهاء/المخزون
  K->>DB: INSERT bookings(status=awaiting_payment) · booking_tyres · ربط الحجوزات
  K->>S: createPaymentIntent (داخل المعاملة المفتوحة)
  K->>DB: UPDATE quotes used=true · COMMIT
  K-->>W: bookingId, refNumber, clientSecret
  K-)C: (after) push + إشعار إداري "booking created — awaiting payment"
  C->>S: confirmPayment (redirect: if_required)
  alt بدون إعادة توجيه (أغلب البطاقات)
    S-->>W: paymentIntent.status = succeeded
    W->>F: {bookingId: ref, paymentIntentId}
    F->>S: retrieve PI · مطابقة المبلغ/الهوية
    F->>DB: persistStripeWebhook → payments(succeeded) + bookings(paid)
    F->>DB: commitReservationsForBooking (خصم المخزون)
    F-->>W: paymentConfirmed + conversion payload
    W->>G: gtag conversion (transaction_id=ref)
    W->>C: /success/ref
  else مع إعادة توجيه (3DS خارجي / طرق دفع أخرى)
    S-->>C: /success/ref?payment_intent=…&redirect_status=…
    C->>F: SuccessContent يستدعي confirm
    Note over C,G: الصفحة تُحدَّث كل 3 ث لمدة ~3 د؛ إن لم يُؤكَّد خلالها لا يُرسل التحويل أبداً
  end
  S->>H: payment_intent.succeeded (غير متزامن)
  H->>DB: persistStripeWebhook (dedupe) · commitReservationsForBooking
  H-)C: بريد التأكيد/الإيصال + إشعارات الإدارة/السائق (فقط إن كان أول من كتب)
```

---

## 3. آلة حالات الحجز وخريطة تدفق البيانات

المصدر المرجعي للحالات هو `lib/state-machine.ts:15-53`. العمود في قاعدة البيانات `text` بلا enum ✅.

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment: create (العميل)
  awaiting_payment --> paid: webhook / confirm / cron
  awaiting_payment --> deposit_paid: webhook (عربون)
  awaiting_payment --> cancelled: إدارة
  awaiting_payment --> awaiting_payment: لا انتهاء تلقائي ⚠️ (يبقى للأبد ويشغل الموعد)
  paid --> driver_assigned: إسناد يدوي من الإدارة
  deposit_paid --> driver_assigned
  driver_assigned --> paid: رفض السائق / إلغاء الإسناد
  driver_assigned --> en_route: السائق
  en_route --> arrived
  arrived --> in_progress
  in_progress --> completed
  paid --> cancelled: override إداري بلا استرداد ⚠️
  paid --> cancelled_refund_pending
  cancelled_refund_pending --> refunded
  cancelled_refund_pending --> refunded_partial
  completed --> [*]
```

### 3.1 تدفق البيانات الحرجة

| المعلومة | أين تُلتقط | أين تُخزَّن | تصل إلى الحجز؟ |
|---|---|---|---|
| السعر | `quote` على الخادم | `quotes.breakdown` ثم `bookings.price_snapshot/total_amount` | ✅ نعم، من الخادم فقط |
| الموعد | المتصفح يحوّل `date+time` محلياً إلى ISO (`StepPricing.tsx:276-279`) | `quotes.scheduled_at` ثم `bookings.scheduled_at` | ✅ |
| مقاس الإطار والمركبة | `StepTyreDetails` | حالة المعالج فقط | ❌ لا تُرسل في `create`، فـ`tyre_size_display` و`vehicle_make/model` فارغة دائماً (الخلل D-09) |
| `utm_*` و`gclid` | `useUtmCapture` | `sessionStorage` ثم `bookings.utm_*`/`gclid` | ✅ داخل نفس التبويب فقط |
| `gbraid` و`wbraid` | `useUtmCapture` | لا يحفظها `create` ولا أعمدة لها في الـ schema | ❌ (D-16) |
| حجز المخزون | `quote` | `inventory_reservations` (15 د) | يُربط بالحجز في `create`، ويُخصم عند الدفع |

---

## 4. العيوب المكتشفة

الترتيب حسب الخطورة على التحويل والتشغيل.

### حرجة

#### D-01 ✅ الحجوزات المتروكة تحجز المواعيد إلى الأجل غير المسمّى

- **أين:**
  - `lib/availability.ts:5-13`: `SLOT_OCCUPANCY_STATUSES` تتضمّن `awaiting_payment` و`pricing_ready`.
  - `lib/availability.ts:173`: هذه الحالات تُحتسب في إشغال الموعد.
- **السبب:** لا يوجد cron يُنهي حجوزات `awaiting_payment` (🔎، قرأ الوكيل `vercel.json` وكل الـ crons). و`release-reservations` يحرّر المخزون فقط.
- **الأثر:** كل زائر يملأ بياناته ثم لا يدفع يستهلك مقعداً من سعة ذلك الموعد نهائياً.
  - يعمل `validateScheduledSlotForBooking` في `quote` (`quote/route.ts:254`) وفي `create` (`create/route.ts:233,246`) بالعدّ نفسه.
  - مع حركة إعلانية ونسبة تخلٍّ عادية عند الدفع، تمتلئ المواعيد الأقرب بـ"أشباح".
  - النتيجة: يرى الزوار الجدد مواعيد أقل، أو يحصلون على `SLOT_UNAVAILABLE`.
- **ملاحظة مرافقة:** `deposit_paid` **غير موجودة** في قائمة الإشغال، وهذا خطر حجز زائد (overbooking) في الاتجاه المعاكس.
- **الحجم الفعلي:** ❓ UNVERIFIED، لأن الاستعلام على الإنتاج رُفض. الاستعلام الجاهز يعدّ حجوزات `awaiting_payment` ذات الموعد المستقبلي.

#### D-02 ✅ حجز مدفوع قد يبقى "بانتظار الدفع" دون إصلاح تلقائي

- **أين:** `app/api/cron/reconcile-payments/route.ts:24-27` يمسح جدول `payments` حيث `status='pending'` فقط.
- **السبب:** المسار العام لا يكتب صفاً في `payments` قبل النجاح.
  - `create` يسجّل `payment_events` فقط (`create/route.ts:606`).
  - صف `payments` يُكتب لحظة النجاح أو الفشل فقط (`stripe-webhook-store.ts:192-200`).
- **الأثر:** إذا أغلق العميل التبويب قبل `/confirm`، وفشل الـ webhook نهائياً (خطأ إعداد، أو 5xx متكرر لأكثر من نافذة إعادة المحاولة في Stripe)، يبقى الحجز المدفوع `awaiting_payment`.
  - لا يصل بريد، ولا إشعار للإدارة، ولا يأتي سائق.
  - ثم يعدّ D-01 الحجز "متروكاً" لو أُضيف cron انتهاء ساذج. يجب أن يتحقق أي cron انتهاء من Stripe أولاً.

#### D-03 ✅ فشل خصم المخزون يمنع إشعارات الحجز المدفوع للأبد

- **أين:** `app/api/stripe/webhook/route.ts:54-70`.
- **الآلية:**
  1. `persistStripeWebhook` يحفظ `paid` أولاً.
  2. ثم `commitReservationsForBooking`، فإن فشل يرمي استثناءً ويعيد 500.
  3. في إعادة محاولة Stripe تكون الحالة `duplicate`، فيصبح `isNew=false` ولا تُرسل إشعارات الإدارة والسائق أبداً (`:134`).
- **متى يفشل الخصم** (`stock-service.ts:396-414`)، شرطه `stock_new >= qty`:
  - إطارات الطلب المسبق، لأن `isPreOrder = !isLocalStock` (`quote/route.ts:488`)، وتُدرج مع ذلك في `booking_tyres` (`create/route.ts:446-467`). قيمة `stock_new` لها في الإنتاج ❓ UNVERIFIED.
  - بيع آخر إطار لعميل آخر بعد انتهاء الحجز الليّن (D-05).
- **الأثر:** عميل دفع، والإدارة لم تُنبَّه عبر الـ webhook. إن كان `/confirm` قد نجح من المتصفح فهو يتجاهل فشل المخزون ويرسل الإشعارات (`confirm/route.ts:140-151`). لكن مسار الـ webhook وحده (إعادة توجيه وإغلاق التبويب) يبقى صامتاً.

#### D-04 ✅ صفحة النجاح تكشف بيانات العميل لأي شخص يخمّن المرجع

- **أين:** `app/(public)/success/[ref]/page.tsx:43-133` يجلب الحجز بـ`refNumber` بلا أي تحقق، ويمرّر للصفحة:
  - الاسم، البريد، العنوان، الموعد، المبلغ، والإطارات.
- **ضعف المرجع:** `generateRefNumber()` في `lib/utils.ts:9-13` يولّد `TYR-<year>-<5 digits>` عبر `Math.random`. هذه 90,000 قيمة فقط في السنة.
- **تحقق حي:** `/success/TYR-2026-00000` يعيد 200 ✅. لم أجرّب مراجع حقيقية عمداً.
- **الأثر:** خطر خصوصية وGDPR، وثقة.

### عالية

#### D-05 ✅ مسار "استئناف" عرض السعر يتجاوز فحص الانتهاء والموعد

- **أين:** `create/route.ts:185-218`. يحدث ذلك عندما يكون `quote.used` مُعلَّماً.
- **الأثر:**
  - يمكن دفع حجز `awaiting_payment` بعد أيام، على موعد مضى أو امتلأ.
  - الحجز الليّن للمخزون انتهى بعد 15 دقيقة، فقد بيع الإطار لغيره، ثم يحدث D-03.

#### D-06 ✅ الطوارئ: طلب "استبدال" يُسعَّر ويُسجَّل كـ"إصلاح" بصمت

- **أين:** `components/booking/StepPricing.tsx:225-254`. يحدث في الحالتين:
  - لم يجد `findCheapestMatchingTyre` إطاراً مطابقاً.
  - لم يُدخل العميل المقاس.
- **ما يحدث:** يُرسل الطلب بـ`serviceType:'repair'` و`tyreSelections: []`.
- **النتيجة:**
  - يدفع العميل سعر الإصلاح.
  - يُخزَّن `bookings.service_type='repair'`.
  - يصل السائق بلا إطار، فتفشل الخدمة أو يُعاد التسعير يدوياً.
- **التفاقم:** واجهة السعر لا تخبر العميل أن الإطار غير مشمول (`StepPricing.tsx:705-713`). يُضاف أن الاختيار التلقائي يعتمد `stockNew` الفيزيائي، ويتجاهل الحجوزات القائمة (`:51-55`).

#### D-07 ✅ روابط الشروط والخصوصية عند لحظة الالتزام تقود إلى صفحة تسجيل الدخول

- **أين:** `StepCustomerDetails.tsx:347-353` تشير إلى `/terms` و`/privacy`، والمسارات الحقيقية هي `/terms-of-service` و`/privacy-policy`.
- **تحقق حي:**

  ```
  /terms   → 307 → /login?callbackUrl=%2Fterms
  /privacy → 307 → /login?callbackUrl=%2Fprivacy
  ```

- **الأثر:** الزائر الحذِر الذي ينقر "Terms" قبل الدفع يجد شاشة دخول، فيخرج من المعالج. هذه أرخص خسارة تحويل يمكن إصلاحها.

#### D-08 ✅ تتبّع التحويل في المتصفح فقط، بلا مسار خادم احتياطي

- **أين يُرسل:** `gtag` من مكانين فقط:
  - `StepPayment.tsx:123-125`.
  - `SuccessContent.tsx:136-148`، وهي تُحدّث كل 3 ثوانٍ لمدة 60 محاولة كحد أقصى (`:125-134`).
- **ما ينقص:** الـ webhook لا يرسل شيئاً لـGoogle، ولا يوجد رفع تحويلات أوفلاين ولا Enhanced Conversions for Leads. القيمة المحفوظة `bookings.gclid` غير مستخدمة (🔎).
- **الأثر:** إغلاق التبويب أثناء 3DS، أو تأكيد متأخر بعد 3 دقائق، يعني تحويلاً لن يُسجَّل.
  - وفق Consent Mode بقيم رفض افتراضية (✅ رصدته في `dataLayer`)، تصل التحويلات كإشارات بلا كوكيز في أحسن الأحوال.
  - عند الانتقال إلى Maximise Conversions (المخطط له بعد ~30 تحويلاً) سيتعلّم المزايد من بيانات ناقصة.

#### D-09 ✅ مقاس الإطار والمركبة لا يُحفظان مع الحجز

- **أين:** `StepCustomerDetails.tsx:111-124` لا يرسل `tyreSizeDisplay` ولا `vehicleMake` ولا `vehicleModel`، مع أن الـ API يقبلها (`create/route.ts:48-51,414-417`).
- **الأثر:** حجوزات الإصلاح لا تحوي `booking_tyres`، فلا يعرف السائق ولا الإدارة المقاس ولا السيارة.

#### D-10 ✅ حدّ معدّل صارم: 3 حجوزات لكل IP كل 10 دقائق

- **أين:** `lib/security/rate-limit.ts:225`.
- **ما يُحتسب:** كل محاولة `create` تُحتسب، حتى المرفوضة بخطأ تحقق، وحتى مسار الاستئناف.
- **الأثر:**
  - مستخدمو الجوال خلف CGNAT، أو عائلة أو مكتب، قد يرون 429 عند "Continue to payment".
  - مسار الشركاء الذي يستدعي `create` من الخادم يتشارك IP الخادم (🔎، تفاصيل `x-forwarded-for` ❓ UNVERIFIED).

#### D-11 🔎 تسريب بيانات السائقين في واجهات عامة

- **عبر `quote`:** يعيد `distanceMetadata` كاملاً و`debug.selectedDriverId` (`quote/route.ts:451,463,678,690`). ومن `lib/mapbox.ts:423-430`، قيم `originLat` و`originLng` فيه هي **موقع GPS الحي للسائق** ✅.
- **عبر `validate-location`:** يعيد `selectedDriverId` والمسافة إليه.
  - تحقق حي ✅: `{"distanceSource":"driver","selectedDriverId":"d3b7…","distanceMiles":0}`.
  - مسموح 30 طلباً في الدقيقة، وهذا يكفي للتثليث (triangulation).

#### D-12 ✅ اصطدام رقم المرجع يُسقط الحجز بخطأ 500

- **أين:** `create/route.ts:383` بلا فحص تكرار، و`ref_number` فريد في الـ schema.
- **الأثر:** الاصطدام يقع في `catch` العام، فيُعاد `INTERNAL_ERROR`.
- **الاحتمال:** لكل حجز ≈ (عدد حجوزات السنة ÷ 90,000)، مثلاً ~1.1% عند 1,000 حجز في السنة. عدد الحجوزات الفعلي ❓ UNVERIFIED.

#### D-13 🔎 إلغاء إداري لحجز مدفوع بلا استرداد، وسباقات حالة

- **الإلغاء الإداري:** `app/api/admin/bookings/[ref]/route.ts` (~:816) يكتب `status` مباشرة، دون حارس على الحالة الحالية ودون استرداد ✅، وقرأت سطر الـ override بنفسي.
- **`executeTransition`:** في `lib/state-machine.ts:210-275` يقرأ ثم يحدّث، بلا معاملة وبلا شرط `WHERE status = old`.
- **مسار السائق:** `driver/jobs/[ref]/status` يحدّث بلا حارس، فقد يكتب فوق إلغاء.

### متوسطة

#### D-14 ✅ انتهاء عرض السعر (15 د) لا يُعالَج تلقائياً عند الإنشاء

- **الحالة:** `create` يعيد `QUOTE_EXPIRED`.
- **ما يحدث في الواجهة:** `StepCustomerDetails` يعرض النص فقط، ولا يعيد العميل إلى خطوة السعر ولا يطلب عرضاً جديداً تلقائياً.
- **ما يكشفه العدّاد:** "Quote expires in" (`StepPricing.tsx:649-664`) يضغط زمنياً على العميل.

#### D-15 ✅ مسودة المعالج لا تُمسح عند الدفع بإعادة توجيه

- **أين:** `clearBookingDraft` يُستدعى فقط في `handlePaymentSuccess` (`BookingWizard.tsx:600-603`).
- **الأثر:**
  - إعادة تحميل الصفحة في خطوة الدفع تعرض "Missing payment information" (`:705-713`)، لأن `clientSecret` لا يُحفظ.
  - زيارة `/book` لاحقاً خلال 24 ساعة قد تعيد خطوة الدفع لحجز مدفوع.

#### D-16 ✅ `gbraid` و`wbraid` تُقبل ثم تُرمى

- **أين:** `create/route.ts:66-67` مقابل `:434-442`، ولا أعمدة لها في `lib/db/schema.ts`.
- **الأثر:** نقرات iOS لا يمكن مطابقتها لاحقاً. يُضاف أن UTM في `sessionStorage` تضيع عند العودة في تبويب أو جلسة جديدة.

#### D-17 🔎 الإشعارات تختلف حسب من يكتب أولاً

| من يكتب أولاً | ما لا يُرسل |
|---|---|
| الـ webhook | SMS للعميل، Push للعميل |
| `/confirm` | Push للإدارة |

- البريد قد يتكرر، لأن `sendBookingEmailOnce` يفحص ثم يرسل بلا قفل ذرّي.
- cron التسوية لا يرسل شيئاً.

#### D-18 ✅🔎 الإدارة تُنبَّه على كل حجز غير مدفوع

- **أين:** `create/route.ts:551-603` يرسل Push عاجلاً وإشعاراً داخلياً قبل الدفع.
- **التصعيد:** cron `admin-booking-operations` (كل دقيقة) يعدّ `awaiting_payment` "نشطاً" (🔎).
- **الأثر:** ضجيج تنبيهات يغطّي الحجوزات المدفوعة الحقيقية. ويمكن لأي زائر انتحال `sourceApp` لشريك لرفع درجة الاستعجال (🔎).

#### D-19 ✅ استدعاء Stripe داخل معاملة قاعدة بيانات مفتوحة تمسك أقفالاً

- **أين:** `create/route.ts:333,242,506`.
- **الأثر:** عميل آخر يطلب الإطار نفسه في تلك اللحظة يحصل على "currently being reserved by another customer"، لأن `quote` يستعمل `SKIP LOCKED` (`quote/route.ts:507-517`).

#### D-20 ✅ تجربة الجوال على `/book` (لقطات من الموقع الحي على 375×812)

- **زر المتابعة مخفي:** في الخطوة 1، زر "CONTINUE" تحت حافة الشاشة، فاختيار الخدمة لا يكفي ويحتاج المستخدم إلى التمرير.
- **شريط الاتصال الثابت يتغلّب على الحجز:** شريط "CALL NOW" البرتقالي هو أبرز زر على صفحة الحجز نفسها، ويغطّي قائمة اقتراحات العنوان في الخطوة 2.
- **مؤشر الخطوات مزدحم:** 8 خطوات للمسار المجدول، وفي الجوال يلتفّ المؤشر على 3 أسطر.
- **عنوان الصفحة مكرّر:** "… | Tyre Rescue | Tyre Rescue".

### منخفضة ومعلوماتية

- **D-21 ✅** حزم JS ثقيلة: `/book` يحمّل 17 ملف JS بحجم ~739 KB منقولة (~828 KB إجمالاً). TTFB 86ms، وDOMContentLoaded 380ms على اتصال سطح المكتب. الجوال الحقيقي على 4G ❓ UNVERIFIED.
- **D-22 ✅** طلبات مكرّرة عند التحميل: `api/auth/session` مرتين، `cookie-settings` 3 مرات، و`visitors/track` عدة مرات.
- **D-23 🔎** `/api/bookings/confirm` بلا rate limit، ويُصدر `bookingAccessToken` لمن يملك المرجع ومعرّف PI ناجحاً. ويكشف `pi.status`.
- **D-24 🔎** تحليل القمع شبه معدوم: حدث `start_booking` فقط، ولا أحداث لكل خطوة. لا يمكن معرفة أين يترك الزوار المعالج.

### صحّة الاختبارات وCI ✅

- **نتيجة `vitest run`:** 17 اختباراً فاشلاً في 6 ملفات.
- **أخطرها `booking-creation-push.test.ts`، فيه 7 إخفاقات:**
  - الـ mock يوفّر `auth`، بينما المسار يستورد `authMobile`، فكل الطلبات تعيد 500.
  - أي أن **سلوك إنشاء الحجز وإشعاراته بلا اختبار انحدار يعمل حالياً**.
- **إخفاقات أخرى:**
  - `paid-landing-invariants.test.ts` (5): نصوص "24/7" و"day or night" ما زالت في `app/layout.tsx` ومدونة الطوارئ. ورأيت بنفسي "day or night" في بطاقة الطوارئ على `/book`، وهذا يتعارض مع سياسة نص الإعلان المحفوظة.
  - `seo-priority` و`final-payable-consistency` وملفّا `assisted-chat`.
- **لا CI يشغّل الاختبارات:** `.github/workflows/` يحوي `assisted-chat-app.yml` فقط، وVercel ينشر من master دون تشغيل `vitest`.

---

## 5. تحليل خسارة التحويل مرتّباً حسب الأثر المالي

### أساس الحساب

| البند | القيمة |
|---|---|
| الإنفاق | £55/يوم ≈ **£1,650/شهر** |
| أقصى CPC | £3، أي ≥18 نقرة/يوم |
| متوسط قيمة الحجز | ❓ UNVERIFIED، وأستعمل افتراضاً صريحاً £90–£150 للتوضيح فقط |
| عدد الحجوزات الفعلي ونسب التخلّي | ❓ UNVERIFIED (الاستعلام رُفض) |

النسب في الجدول تقديرات هندسية مبنية على آلية الخلل، وليست قياسات.

| # | العيب | من يتأثر | آلية الخسارة | تقدير الأثر |
|---|---|---|---|---|
| 1 | D-01 أشباح المواعيد | كل زائر للمسار المجدول (المسار الافتراضي لـ`/book`) | مواعيد تبدو ممتلئة أو `SLOT_UNAVAILABLE` | **الأعلى وتراكمي**: يزداد كل يوم إعلاني. لو تخلّى 50% عند الدفع، فكل حجزين مكتملين يقابلهما مقعد ميت دائم |
| 2 | D-08 تتبّع ناقص | كل التحويلات | خسارة إشارة، لا خسارة حجز. يضلّل Smart Bidding | قد يُسجَّل 50–80% فقط من التحويلات مع رفض الكوكيز وإغلاق التبويب. الخطر الأكبر عند التحويل إلى Max Conversions |
| 3 | D-07 روابط الشروط إلى `/login` | الزوار الحذرون في خطوة البيانات | خروج من المعالج في لحظة الالتزام | 1–3% من الواصلين لخطوة البيانات، **والإصلاح دقائق** |
| 4 | D-06 طوارئ تُسعَّر كإصلاح | طوارئ استبدال بلا إطار مطابق أو بلا مقاس | خدمة فاشلة واسترداد وسمعة | كل حجز من هذا النوع شبه خاسر بالكامل، مع تكلفة سائق وتقييم سلبي |
| 5 | D-02 + D-03 + D-17 مدفوع بلا إشعار | المدفوع عبر إعادة توجيه، أو إطار طلب مسبق | العميل دفع ولم يأتِ أحد: استرداد + chargeback + سمعة | نادر لكن تكلفته 100% من الحجز وأكثر |
| 6 | D-20 تجربة الجوال | غالبية زوار البحث المدفوع (جوال) | احتكاك في كل خطوة، و"CALL NOW" يسحب الحجز إلى مكالمة | يحوّل جزءاً من الحجوزات الإلكترونية إلى مكالمات (ليست خسارة كاملة)، وتعذّر قياسه بلا أحداث خطوات (D-24) |
| 7 | D-14 انتهاء العرض | من يتأخر أكثر من 15 د قبل الدفع | رسالة خطأ ثم رجوع يدوي | منخفض إلى متوسط |
| 8 | D-10 حد 3 محاولات / 10 د | CGNAT، ومن يكرر المحاولة بعد خطأ | 429 عند الدفع | منخفض، لكنه عند أغلى نقطة في القمع |
| 9 | D-12 اصطدام المرجع | ~1% من الحجوزات عند 1,000/سنة | 500 عند الدفع | منخفض ويتزايد مع الحجم |
| 10 | D-15 مسودة عالقة | العائدون خلال 24 س بعد دفع بإعادة توجيه | شاشة "Missing payment information" | منخفض |

### الخلاصة المالية

- العيوب 1 و3 و4 و5 تمسّ حجوزات حقيقية مباشرة.
- العيب 2 لا يُفقد حجوزات اليوم، لكنه سيُهدر الإنفاق عند الانتقال إلى المزايدة الآلية.
- العيب 1 تحديداً يجعل الإعلان أقل كفاءة كلما نجح في جلب زوار.

---

## 6. تدقيق تتبّع Google Ads والإسناد

| البند | الحالة | الدليل |
|---|---|---|
| تحميل gtag على `/book` و`/success` | ✅ يعمل | رصدت `config AW-18255235286` و`config AW-18601270933` في `dataLayer` الحي |
| Consent Mode v2 | ✅ رفض افتراضي لكل شيء (advanced mode) | `consent default denied` في `dataLayer`؛ `app/layout.tsx:136-145` |
| `url_passthrough` / `ads_data_redaction` | ❌ غير مضبوط | 🔎 لا ذكر لها في الكود |
| شرط إطلاق التحويل | ✅ دفع مؤكَّد من الخادم فقط | `StepPayment.tsx:117-125`؛ `success/[ref]/page.tsx:96-105` |
| `transaction_id` | ✅ مرجع الحجز | منع تكرار Google |
| منع التكرار محلياً | ⚠️ `sessionStorage` لكل تبويب | 🔎 `gtag.ts:236-301` |
| مسار خادم احتياطي (أوفلاين أو API) | ❌ غير موجود | D-08 |
| حساب الحجز | Tyre Rescue → `AW-18601270933` فقط | 🔎 `gtag.ts:215`. `AW-18255235286` لا يتلقى تحويل حجز |
| تحويل يذهب للعلامة الخطأ | ⚠️ `?sourceApp=duke_street_tyres` على نطاق Tyre Rescue ينقل التحويل لحساب Duke | ✅ `book/page.tsx:144` |
| حفظ `gclid` | ✅ في `bookings.gclid`، من نفس التبويب فقط | تحقق حي: `tr_utm` يحوي `gclid` بعد الهبوط |
| `gbraid`/`wbraid` | ❌ تُرمى | D-16 |
| Enhanced Conversions | ⚠️ البريد فقط، وبموافقة فقط | 🔎 `gtag.ts:161-179` |
| أحداث خطوات القمع | ❌ لا توجد | D-24 |
| تعارض التسميات | ⚠️ لا حارس يمنع أن تساوي تسمية المكالمة تسمية الحجز إذا أُخطئ في env | 🔎 `gtag.ts:71-84` |

**ملاحظة بيئة الفحص:** في متصفحي كانت موافقة سابقة مخزّنة برفض كل شيء (`tyrerescue_consent_v2`)، لذلك لم يظهر شريط الكوكيز. هذا ليس عيباً.

**المخاطرة الأهم:** القرار المسجَّل هو الانتقال إلى Maximise Conversions بعد ~30 تحويلاً مدفوعاً. مع D-08 سيصل هذا الرقم متأخراً ومشوّهاً.

**المطلوب قبل التحويل:**
1. رفع تحويلات أوفلاين أو server-side بالـ `gclid` المحفوظ، أو Enhanced Conversions بالبريد والهاتف المجزّأين من الخادم.
2. مقارنة أسبوعية بين حجوزات `utm_campaign=book-online-glasgow` المدفوعة في قاعدة البيانات وما يعرضه Google Ads.

---

## 7. تقييم الأمن والموثوقية

### ما هو سليم (✅/🔎)

- **سلامة السعر:** المبلغ المدفوع من `quote.breakdown` على الخادم، وPI يُطابق المبلغ، والعرض أحادي الاستخدام تحت `FOR UPDATE`.
- **Webhook Stripe:**
  - يتحقق من التوقيع على النص الخام وmeta `livemode`.
  - يعيد جلب PI، ويطابق المبلغ والعملة والهوية.
  - يمنع التكرار بـ`event id`، ولا يعيد الحالة إلى الخلف.
- **الإرسال المزدوج:** النقر المزدوج على "Continue to payment" يستأنف الحجز نفسه وPI نفسه، مع مفاتيح idempotency في Stripe.
- **التتبّع:** API التتبّع محمي بتوكن موقّع أو جلسة.

### ما يحتاج إصلاحاً

| الخطورة | البند |
|---|---|
| حرج | D-04 كشف بيانات العملاء في `/success/[ref]` مع مراجع قابلة للتخمين |
| حرج | D-11 موقع السائق الحي ومعرّفه في `quote` و`validate-location` |
| عالٍ | D-13 كتابة حالات بلا حراس تزامن، وإلغاء مدفوع بلا استرداد |
| متوسط | انتحال `sourceApp` لشريك، و`linkExistingBooking` يعيد ربط أي حجز، وسرّ تكامل مشترك احتياطي (🔎 `lib/integrations/project-auth.ts:12-17`) |
| متوسط | rate limit يعود إلى ذاكرة كل instance عند غياب Redis (🔎 `rate-limit.ts:191-214`) |
| منخفض | `debug` ورسائل المخزون التفصيلية في استجابات عامة. `confirm` بلا rate limit. توكنات وصول في query string صالحة 7 أيام (🔎) |
| موثوقية | D-02، D-03، D-05، D-19، وغياب اختبارات إنشاء الحجز العاملة وCI |

---

## 8. خطة الإصلاح بالأولوية

لم يُنفَّذ أي إصلاح، وكلها تنتظر موافقتك.

### P0: هذا الأسبوع (تحمي الإعلان الجاري مباشرة)

1. **D-07:** تصحيح الرابطين إلى `/terms-of-service` و`/privacy-policy`، أو إضافة redirect دائم في `next.config.ts`. الجهد دقائق.
2. **D-01 (انتهاء الحجوزات المتروكة):**
   - cron كل 5–10 دقائق يجلب حجوزات `awaiting_payment` الأقدم من (انتهاء العرض + هامش، مثلاً 30 د).
   - **يسأل Stripe أولاً** عن حالة PI؛ إن نجح الدفع يُطبّق عبر `persistStripeWebhook` (يعالج D-02).
   - وإلا يلغي PI وينقل الحجز إلى `cancelled` بسبب "expired_unpaid".
   - كحماية فورية: احتساب `awaiting_payment` في الإشغال فقط إذا كان `created_at` أحدث من 30 دقيقة.
   - إضافة `deposit_paid` إلى `SLOT_OCCUPANCY_STATUSES`.
3. **D-06:** في الطوارئ عند عدم وجود إطار مطابق أو مقاس، لا تُسعَّر كإصلاح بصمت. اعرض "سنؤكد سعر الإطار هاتفياً" مع رسوم استدعاء فقط مُعلنة، أو امنع المتابعة واطلب المقاس، وخزّن `serviceType` الصحيح.
4. **D-03:** فصل فشل خصم المخزون عن الإشعارات. سجّل `needs_stock_review` وأرسل الإشعارات، ولا تعيد 500 لحدث مدفوع بالفعل. استثنِ أسطر الطلب المسبق من الخصم.
5. **D-04 وD-11:**
   - حماية `/success/[ref]` بكوكي `bookingAccessToken` الموجود أصلاً، وإلا اعرض حالة عامة بلا بيانات شخصية.
   - حذف `distanceMetadata` و`debug` و`selectedDriverId` من الاستجابات العامة.

### P1: خلال أسبوعين (دقة الإعلان والتشغيل)

6. **D-08:** رفع تحويلات أوفلاين يومي (Google Ads API أو ملف CSV مجدول) بالـ `gclid`، أو إرسال من الـ webhook بالـ Measurement Protocol / Enhanced Conversions. تفعيل `url_passthrough: true`.
7. **D-16:** إضافة أعمدة `gbraid` و`wbraid`، ونقل `tr_utm` إلى `localStorage` بصلاحية 90 يوماً (last non-direct click).
8. **D-09:** إرسال `tyreSizeDisplay` و`vehicleMake` و`vehicleModel` من المعالج، والأفضل اشتقاقها في `quote` وتخزينها في لقطة العرض.
9. **D-12:** مرجع عشوائي تشفيري أطول (مثل `TYR-` + 8 أحرف base32 من `crypto.randomUUID`) مع إعادة محاولة عند التعارض.
10. **D-05 وD-14:**
    - مسار الاستئناف يعيد فحص انتهاء العرض والموعد والمخزون.
    - عند `QUOTE_EXPIRED` في `create`، يُطلب عرض جديد تلقائياً ويعود العميل إلى خطوة السعر بالسعر الجديد.
11. **D-10:** رفع حد `bookingCreate` إلى ~10 / 10 د، وعدم احتساب الاستئناف وأخطاء التحقق 4xx.
12. **D-24:** أحداث GA4 لكل خطوة (`booking_step_view`, `booking_step_error` مع الكود) لقياس القمع.

### P2: خلال الشهر

13. **D-20 (تجربة الجوال):**
    - زر المتابعة ثابت في الأسفل.
    - على `/book` يكون الشريط الثابت "متابعة الحجز" مع اتصال ثانوي، وفق تفضيل "الحجز أولاً" المسجَّل.
    - مؤشر خطوات مختصر ("الخطوة 2 من 8").
    - رفع قائمة الاقتراحات فوق الشريط.
14. **D-13:** `executeTransition` داخل معاملة مع `WHERE status = $expected`. منع override لإلغاء حجز مدفوع دون مسار استرداد.
15. **D-17 وD-18:**
    - توحيد الإشعارات في دالة واحدة idempotent تُستدعى من أول كاتب.
    - قفل ذرّي للبريد (`INSERT … ON CONFLICT`).
    - إيقاف التنبيه العاجل على الحجوزات غير المدفوعة، أو تحويله إلى قائمة "استرداد سلة" منفصلة.
16. **D-19:** إنشاء PaymentIntent بعد COMMIT (أو قبل BEGIN مع idempotency key) لتقصير زمن الأقفال.
17. **الاختبارات وCI:**
    - إصلاح `booking-creation-push.test.ts` (mock `authMobile` و`customer-booking-access`).
    - إصلاح أو تحديث الإخفاقات الـ17.
    - إضافة GitHub Action يشغّل `vitest` و`tsc` على كل push إلى master.
18. **النصوص:** إزالة "day or night" و"24/7" المتعارضة مع سياسة الإعلان (يكشفها `paid-landing-invariants`).

---

## 9. خطة الاختبار الآلي لرحلة الحجز كاملة

**البيئة المقترحة:**
- فرع Neon معزول (branch) لكل تشغيل، أو PGlite (موجود في devDependencies) لاختبارات التكامل.
- Stripe test mode مع `stripe listen --forward-to` للـ webhook.
- Mapbox وطقس مُموَّهان (mock).
- `NEXT_PUBLIC_GOOGLE_ADS_*` بقيم اختبار، مع اعتراض `gtag` في Playwright.

### 9.1 تكامل الـ API (Vitest + PGlite)

| # | السيناريو | التوقع |
|---|---|---|
| A1 | quote مجدول على موعد ممتلئ | 409 `SLOT_UNAVAILABLE` |
| A2 | quote طوارئ بلا مقاس أو بلا إطار مطابق | **لا** يُسعَّر كـ repair صامت (يغطي D-06) |
| A3 | create مرتين بنفس `quoteId` (نقر مزدوج) | حجز واحد، وPI واحد |
| A4 | create بعد انتهاء العرض | `QUOTE_EXPIRED` + إطلاق الحجز الليّن |
| A5 | create استئناف بعد انتهاء الموعد أو المخزون | رفض (يغطي D-05) |
| A6 | create مع اصطدام مرجع مُفتعل | إعادة محاولة ونجاح (يغطي D-12) |
| A7 | create يرسل مقاس الإطار والمركبة | محفوظة في `bookings` (يغطي D-09) |
| A8 | `gclid` و`gbraid` و`wbraid` و`utm_*` | محفوظة كلها (يغطي D-16) |
| A9 | rate limit: 4 محاولات خلال 10 د مع أخطاء 4xx | لا 429 على المحاولة الصحيحة (يغطي D-10) |
| A10 | `/success/[ref]` بلا توكن | لا بيانات شخصية (يغطي D-04) |
| A11 | استجابات quote وvalidate-location | لا `selectedDriverId` ولا `originLat/Lng` (يغطي D-11) |

### 9.2 الدفع والتسوية

| # | السيناريو | التوقع |
|---|---|---|
| P1 | confirm ثم webhook | `paid` مرة واحدة، مخزون مخصوم مرة، بريد مرة، إشعار إدارة مرة |
| P2 | webhook ثم confirm | النتيجة نفسها، مع SMS وPush للعميل (يغطي D-17) |
| P3 | webhook فقط (التبويب مُغلق) | `paid` + كل الإشعارات + تحويل خادم (يغطي D-08) |
| P4 | فشل خصم المخزون (طلب مسبق `stock_new=0`) | الحجز `paid`، الإشعارات أُرسلت، علامة مراجعة مخزون، الـ webhook يعيد 200 (يغطي D-03) |
| P5 | الـ webhook لا يصل أبداً | cron الانتهاء أو التسوية يكتشف PI ناجحاً ويطبّقه (يغطي D-02) |
| P6 | حجز `awaiting_payment` عمره ساعة | يُلغى ويحرّر الموعد (يغطي D-01) |
| P7 | دفع على حجز ملغى | `needs_checking` + تنبيه للإدارة + مسار استرداد |
| P8 | سباق: إلغاء إداري متزامن مع webhook ناجح | لا يُكتب فوق `paid` بصمت (يغطي D-13) |

### 9.3 E2E (Playwright، جوال 375×812 + سطح مكتب)

| # | السيناريو |
|---|---|
| E1 | هبوط إعلاني `/book?utm…&gclid=…` → مجدول (تركيب في الموقع) → دفع ببطاقة `4242…` → `/success` → تحويل `gtag` بالقيمة و`transaction_id`، و`gclid` محفوظ على الحجز |
| E2 | نفس E1 ببطاقة 3DS `4000 0027 6000 3184`، مع إغلاق الصفحة بعد التحقق → الحجز `paid` عبر الـ webhook، والتحويل من الخادم |
| E3 | طوارئ → إصلاح → دفع |
| E4 | طوارئ → استبدال بمقاس غير موجود → سلوك صريح (لا سعر إصلاح) |
| E5 | التأخر 16 دقيقة في خطوة البيانات → طلب عرض جديد تلقائي |
| E6 | إعادة التحميل في كل خطوة → استئناف صحيح؛ وفي خطوة الدفع لا شاشة مسدودة |
| E7 | روابط الشروط والخصوصية → 200 بلا تسجيل دخول (يغطي D-07) |
| E8 | رفض الكوكيز ثم الحجز → إشارات Consent Mode صحيحة، والتحويل يصل خادمياً |
| E9 | جوال: زر المتابعة مرئي دون تمرير، واقتراحات العنوان غير مغطاة |
| E10 | ميزانية أداء: LCP < 2.5s و JS < 500KB على Moto G Power / Slow 4G |

### 9.4 مراقبة الإنتاج المستمرة

- **تنبيه يومي** عند:
  - حجوزات `awaiting_payment` أقدم من ساعة ذات PI ناجح في Stripe.
  - حجوزات `paid` بلا بريد مُرسَل.
- **مقارنة أسبوعية:** حجوزات مدفوعة بحملة `book-online-glasgow` مقابل التحويلات في Google Ads.
- **Synthetic check** كل ساعة: `/book` و`/terms-of-service` و`/privacy-policy` تعيد 200.

---

## 10. درجة جاهزية نظام الحجز

| المحور | الوزن | الدرجة /10 | السبب |
|---|---|---|---|
| سلامة السعر والدفع | 20% | 8 | تسعير خادمي، webhook محكم، idempotency |
| موثوقية إكمال القمع | 20% | 5 | D-05، D-07، D-10، D-12، D-14، D-15 |
| التوافر والمخزون | 10% | 3 | D-01 تراكمي، `deposit_paid` خارج الإشغال، D-03، D-05 |
| تتبّع التحويل والإسناد | 15% | 4 | متصفح فقط، `sessionStorage`، `gbraid`/`wbraid` تُرمى، لا أحداث قمع |
| الأمن والخصوصية | 10% | 4 | D-04، D-11 |
| تشغيل ما بعد الحجز | 10% | 5 | D-02، D-03، D-13، D-17، D-18 |
| تجربة الجوال والأداء | 10% | 6 | يعمل بسرعة، لكن احتكاك في كل خطوة، وشريط اتصال يتصدّر |
| الاختبارات وCI | 5% | 3 | 17 فاشلاً، اختبار الإنشاء معطّل، لا CI |

## **الدرجة الإجمالية: 52 / 100**

**التفسير:**

- **قلب الدفع سليم:** لن يُخصم من عميل مبلغ خاطئ، ولن يُعلَّم حجز غير مدفوع كمدفوع.
- **ما ينقص للإعلان المدفوع على نطاق أوسع:**
  1. الأشباح تأكل المواعيد (D-01).
  2. الإشارة الإعلانية ناقصة (D-08).
  3. ثلاث نقاط تؤدي إلى خدمة فاشلة أو عميل دفع بلا متابعة (D-03، D-06، D-02).
  4. كشف بيانات العملاء والسائقين (D-04، D-11).
- **بعد P0** يُتوقع أن ترتفع الدرجة إلى ~70. **وبعد P1** إلى ~80.

## بنود UNVERIFIED تحتاج قراراً منك

1. **أرقام الإنتاج الفعلية:** عدد حجوزات `awaiting_payment` التي تحجز مواعيد مستقبلية، ونسبة الإنشاء إلى الدفع، ونسبة امتلاء `gclid`، وعدد حجوزات الحملة منذ 2026-11-28. السكربت جاهز (قراءة فقط، أعداد مجمّعة)، ويحتاج موافقتك لتشغيله.
2. **`stock_new` لإطارات الطلب المسبق** في الإنتاج: يحدد هل D-03 يحدث فعلاً لكل طلب مسبق.
3. **ربط حساب الحملة بالتحويل:** وفق سجلات جلسة 2026-11-28، الحملة في الحساب 313-440-0807 وتحويله `AW-18601270933`، وهو ما يستهدفه الكود. لكن لم يُسجَّل بعد أي تحويل حجز حقيقي يثبت الربط من طرف لطرف.
4. **أداء الجوال الحقيقي على شبكة خلوية:** قيس على 375×812 فقط من اتصال سطح مكتب.
