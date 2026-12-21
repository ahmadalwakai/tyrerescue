'use client';

import type { ReactNode } from 'react';
import { Box, Container, Heading, Link, Text } from '@chakra-ui/react';
import { Nav } from '@/components/ui/Nav';
import { Footer } from '@/components/ui/Footer';
import { colorTokens } from '@/lib/design-tokens';
import { anim } from '@/lib/animations';
import { Animated } from '@/components/ui/Animated';
import { BONLINE_LEGACY_LINE_DISPLAY, BUSINESS_PHONE_DISPLAY, LEGAL_ENTITY, WORKSHOP_ADDRESS_LABEL } from '@/lib/config/business-contact';
import { WEBSITE_CALL_SKIP_ATTR } from '@/lib/analytics/website-calls';

const colors = {
  bg: colorTokens.bg,
  textPrimary: colorTokens.text,
  textSecondary: colorTokens.muted,
  border: colorTokens.border,
  accent: colorTokens.accent,
};

/** Change whenever the policy text changes. */
export const PRIVACY_POLICY_UPDATED = '21 December 2026';

const SUPPORT_EMAIL = 'support@tyrerescue.uk';
const PHONE_LINE_DISPLAY: string = BUSINESS_PHONE_DISPLAY;

function P({ children }: { children: ReactNode }) {
  return (
    <Text fontSize="14px" color={colors.textSecondary} lineHeight="1.8" mb={4}>
      {children}
    </Text>
  );
}

function List({ items }: { items: ReactNode[] }) {
  return (
    <Box as="ul" pl={5} mb={4} color={colors.textSecondary} fontSize="14px" lineHeight="1.8" listStyleType="disc">
      {items.map((item, index) => (
        <Box as="li" key={index} mb={1}>
          {item}
        </Box>
      ))}
    </Box>
  );
}

function Strong({ children }: { children: ReactNode }) {
  return (
    <Box as="strong" color={colors.textPrimary} fontWeight="600">
      {children}
    </Box>
  );
}

function A({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} color={colors.accent} textDecoration="underline">
      {children}
    </Link>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Animated animation={anim.fadeUp('0.5s')}>
      <Box as="section" id={id}>
        <Heading as="h2" fontSize="20px" fontWeight="600" color={colors.textPrimary} mb={4} mt={10}>
          {title}
        </Heading>
        {children}
      </Box>
    </Animated>
  );
}

export function PrivacyContent() {
  return (
    <Box minH="100vh" display="flex" flexDirection="column" bg={colors.bg}>
      <Nav />
      <Box as="main" flex={1} py={{ base: 16, md: 24 }}>
        {/* A legal text says which number is ours: the Google Ads number swap leaves it alone
            (lib/analytics/website-calls.ts). The footer below still follows the swap. */}
        <Container maxW="4xl" {...{ [WEBSITE_CALL_SKIP_ATTR]: '' }}>
          <Heading
            as="h1"
            fontSize={{ base: '32px', md: '48px' }}
            fontWeight="900"
            color={colors.textPrimary}
            letterSpacing="-0.03em"
            mb={3}
            style={anim.fadeUp('0.5s')}
          >
            Privacy Policy
          </Heading>
          <Text fontSize="13px" color={colors.textSecondary} mb={8} style={anim.fadeUp('0.5s', '0.05s')}>
            Last updated {PRIVACY_POLICY_UPDATED}
          </Text>
          <Text
            fontSize="14px"
            color={colors.textSecondary}
            lineHeight="1.8"
            mb={4}
            style={anim.fadeUp('0.5s', '0.1s')}
          >
            This policy explains what personal information Tyre Rescue (&quot;we&quot;, &quot;us&quot;) collects when
            you use our website and apps, call us, message us on WhatsApp or book a fitting; what we do with it; who we
            share it with; how long we keep it; and the rights you have.
          </Text>

          <Section id="who-we-are" title="Who we are">
            <P>
              Tyre Rescue is a mobile tyre fitting and puncture repair service run by {LEGAL_ENTITY.name}, a company
              registered in Scotland (company number {LEGAL_ENTITY.companyNumber}) with its registered office at{' '}
              {LEGAL_ENTITY.registeredOffice}. Our workshop is at {WORKSHOP_ADDRESS_LABEL}. {LEGAL_ENTITY.name} decides
              how your information is used, so it is the controller under UK data protection law. You can reach us at{' '}
              <A href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</A> or on {BUSINESS_PHONE_DISPLAY}.
            </P>
          </Section>

          <Section id="what-we-collect" title="What we collect">
            <List
              items={[
                <>
                  <Strong>Booking and account details:</Strong> your name, email address, phone number, where your
                  vehicle is (an address or map position), your vehicle registration, make and model, tyre size, photos
                  of your tyres, notes you add, and your login if you create an account or sign in with Google.
                </>,
                <>
                  <Strong>Payments:</Strong> card payments are taken by Stripe. We see the amount, how you paid and the
                  last four digits of your card, never the full card number.
                </>,
                <>
                  <Strong>Location:</Strong> if we text you a link to share your location, we receive the position you
                  share or the address you type, and the tyre size you give. While a fitter is on the way to you, the
                  tracking page shows you the fitter&apos;s live position.
                </>,
                <>
                  <Strong>Calls and messages:</Strong> what is described under phone calls, the AI receptionist and
                  WhatsApp below, and anything you send through our contact form or chat.
                </>,
                <>
                  <Strong>Our apps:</Strong> if you use our app, the details needed to send you notifications about your
                  booking.
                </>,
                <>
                  <Strong>Visits to our website:</Strong> the pages you visit, the buttons you press and how long you
                  stay, the page or advert that brought you to us, your device type and browser, your approximate town
                  and country, and a scrambled (hashed) form of your internet address. A code linking the pages of one
                  visit, and a count of your visits, are kept in your browser only if you agree to analytics. If you arrive from a Google advert, we
                  keep that advert&apos;s click code with your booking. Analytics and advertising cookies are only used if
                  you agree to them (see Cookies below).
                </>,
                <>
                  <Strong>Other requests:</Strong> if you ask us to call you back, the number and time you give; and if
                  a fitter needs your permission to remove locking wheel nuts, your signature on that permission.
                </>,
              ]}
            />
          </Section>

          <Section id="phone-calls" title="Phone calls and recordings">
            <P>
              Calls to and from our phone number, {PHONE_LINE_DISPLAY}, run through Vonage. At the start of every call you
              hear &quot;Calls may be recorded for training and monitoring purposes&quot;, and when we call you from it,
              you hear a similar notice when you answer. Calls to our old number, {BONLINE_LEGACY_LINE_DISPLAY}, while it
              is still in use, are handled by bOnline, which tells our system the caller&apos;s number and the time of
              the call.
            </P>
            <List
              items={[
                <>
                  <Strong>What we record:</Strong> calls answered by our team (including calls the AI receptionist puts
                  through to them), calls we make to you, and voicemails. Vonage also writes out voicemails as text for
                  us.
                </>,
                <>
                  <Strong>What else we keep:</Strong> your number, the time and length of the call, the option you chose
                  in the menu and who on our team answered.
                </>,
                <>
                  <Strong>Why:</Strong> to train our team, check the quality of our service, see what was agreed if
                  there is a disagreement, and call you back.
                </>,
                <>
                  <Strong>Automated calls:</Strong> we may call you with a short automated message about your booking,
                  for example when your fitter is on the way.
                </>,
                <>
                  <Strong>How long:</Strong> recordings stay with Vonage, which deletes them automatically 30 days after
                  the call. Call details and voicemail transcripts are kept as set out under How long we keep it.
                </>,
              ]}
            />
          </Section>

          <Section id="ai-receptionist" title="Our AI receptionist">
            <P>
              When our team switches it on, our AI receptionist answers calls to {PHONE_LINE_DISPLAY} in place of a
              person. On WhatsApp it replies to your messages until someone from our team joins the chat. On a call it says straight away that it is the AI
              receptionist. On WhatsApp it uses the name Paul, and tells you it is an AI assistant if you ask. You can ask
              for a person at any time.
            </P>
            <List
              items={[
                <>
                  <Strong>What it does:</Strong> answers questions about our services and opening times, checks whether
                  we cover your area and have your tyre size, finds your booking from the number you call or message
                  from, sends you a link to share your location and book, and passes you to our team or asks them to
                  call you back.
                </>,
                <>
                  <Strong>What it never does:</Strong> it does not give prices or promise arrival times, and it does not
                  take payments. When it sends you a booking link, the price is normally confirmed there by someone on
                  our team.
                </>,
                <>
                  <Strong>How it works:</Strong> what you say on a call is turned into text by Deepgram (or by Vonage if
                  that connection fails); the reply is written by Claude, an AI model made by Anthropic; and it is
                  spoken by Google&apos;s text-to-speech service, with ElevenLabs or Vonage as backups. The voice
                  services receive the text of the receptionist&apos;s replies, not your voice. On
                  WhatsApp, voice notes are turned into text by Deepgram and Claude can read photos you send, for
                  example the size printed on a tyre. We have set Deepgram not to keep the audio or use it to train its
                  models.
                </>,
                <>
                  <Strong>What we keep:</Strong> a written record of the conversation and the notes it makes for our
                  team. Calls answered by the AI receptionist are not recorded as audio.
                </>,
              ]}
            />
          </Section>

          <Section id="whatsapp" title="WhatsApp">
            <P>
              Our WhatsApp Business number, {PHONE_LINE_DISPLAY}, runs through Vonage. When you message it we receive
              your WhatsApp profile name, your number and everything you send: text, photos, videos, voice notes,
              documents, contact cards and locations. We keep the messages and a copy of the files you send, because
              Vonage deletes its copy after two days. If you message our old WhatsApp number instead, you are chatting
              with our team directly in WhatsApp. WhatsApp itself is run by Meta under its own privacy policy.
            </P>
          </Section>

          <Section id="how-we-use-it" title="How we use your information, and why we are allowed to">
            <List
              items={[
                <>
                  <Strong>To give you the service you ask for</Strong> (our contract with you): quotes, bookings,
                  payments, sending a fitter, keeping you updated by text, email, app notification, WhatsApp or phone,
                  and invoices.
                </>,
                <>
                  <Strong>To run the business well</Strong> (our legitimate interests): answering calls and messages,
                  including with our AI receptionist; recording calls to train our team, check quality and settle
                  disagreements; preventing fraud and misuse; and understanding which parts of our website and
                  advertising work.
                </>,
                <>
                  <Strong>Because the law requires it</Strong> (legal obligation): keeping accounting and tax records.
                </>,
                <>
                  <Strong>Because you agreed</Strong> (consent): analytics and advertising cookies; giving Google your
                  email address and phone number in scrambled form, and details of a paid booking that came from a
                  Google advert, so we can measure our adverts; and showing a Google call-tracking number on our
                  website.
                </>,
              ]}
            />
            <P>We do not sell your information.</P>
          </Section>

          <Section id="who-we-share-it-with" title="Who we share it with">
            <P>
              We share your information only with the people and services that help us run Tyre Rescue, and only what
              each one needs:
            </P>
            <List
              items={[
                'our team and our fitters, to carry out your booking;',
                'Vonage: our phone line, call recordings, voicemail transcripts and WhatsApp;',
                'bOnline: our old number, ' + BONLINE_LEGACY_LINE_DISPLAY + ', while it is still in use;',
                'Voodoo SMS: the text messages we send you;',
                'ZeptoMail, with Resend as a backup: our emails;',
                'Stripe: card payments;',
                'Deepgram: turning speech and voice notes into text for the AI receptionist (it does not keep them);',
                'Anthropic (Claude): the AI that writes the AI receptionist’s replies;',
                'Google Cloud: the voice of the AI receptionist (it receives the text of the replies, not your voice);',
                'ElevenLabs: a backup voice for the AI receptionist;',
                'Groq: an AI service that sorts messages sent through our contact form and helps our team with admin tasks;',
                'Mapbox: maps, addresses and driving routes;',
                'postcodes.io: checking whether we cover your postcode;',
                'OpenWeatherMap: the weather where your vehicle is, which can affect the price and timing of a job;',
                'the DVLA: looking up your vehicle from its registration;',
                'Vercel: hosting our website and storing photos you upload;',
                'Neon: our database;',
                'Upstash: protecting our website from too many requests;',
                'Apple, Google (Firebase) and Expo: delivering app notifications;',
                'Google: sign-in with Google, the Google tag described under Cookies, and Google Analytics and Google Ads measurement;',
                'Microsoft Clarity and Meta: only if you agree to analytics or marketing cookies;',
                'Trustpilot: showing our reviews on the website;',
                'the police, courts or regulators, if the law requires it.',
              ]}
            />
          </Section>

          <Section id="outside-the-uk" title="Information sent outside the UK">
            <P>
              Some of these providers, such as Vercel, Neon, Anthropic, Deepgram, Groq, Stripe, Google and Mapbox,
              handle information in the United States or elsewhere outside the UK. When that happens, the information is
              protected by safeguards that UK law recognises, such as the UK–US data bridge or the standard contract
              terms approved for UK transfers.
            </P>
          </Section>

          <Section id="how-long-we-keep-it" title="How long we keep it">
            <List
              items={[
                'Call recordings: 30 days, then Vonage deletes them.',
                'Bookings, payments and invoices: at least as long as UK law requires us to keep accounting records, normally six years.',
                'Call details, voicemail transcripts, AI receptionist notes, WhatsApp messages and files, location you share, call-back requests and website visit records: we do not yet delete these automatically. We keep them to deal with your bookings and questions, and you can ask us to delete them at any time.',
                'Your account: until you delete it in our app or ask us to. Deleting it removes your details from the account itself. Your past bookings, which also hold your name, contact details, address and vehicle, are kept for our accounts; you can ask us to remove anything in them we do not need.',
                'Fitters’ location history: 7 days.',
              ]}
            />
          </Section>

          <Section id="your-rights" title="Your rights">
            <P>Under UK data protection law you can ask us to:</P>
            <List
              items={[
                'give you a copy of the information we hold about you;',
                'correct information that is wrong or incomplete;',
                'delete your information, unless we have to keep it, for example for our accounts;',
                'limit how we use it, or stop using it where we rely on our legitimate interests, including call recording;',
                'send you the information you gave us in a format you can take elsewhere;',
                'stop using it for anything you agreed to, such as analytics or marketing cookies. This does not affect what we did before you changed your mind.',
              ]}
            />
            <P>
              To use any of these rights, email <A href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</A>. We reply within
              one month. If you are unhappy with how we handle your information, you can complain to the Information
              Commissioner&apos;s Office at <A href="https://ico.org.uk/make-a-complaint/">ico.org.uk</A> or on 0303 123
              1113, but we would like the chance to put it right first.
            </P>
          </Section>

          <Section id="cookies" title="Cookies">
            <P>
              Our website uses cookies that it needs to work, and, only if you agree, analytics and marketing cookies.
              Google&apos;s tag runs on every page: until you agree, it sets no cookies and sends Google only limited
              signals, such as that a page was viewed or that a booking was paid, with its value and reference. You can
              change your choice at any time with Cookie Settings at the bottom of every page. The{' '}
              <A href="/cookie-policy">Cookie Policy</A> lists them.
            </P>
          </Section>

          <Section id="changes" title="Changes to this policy">
            <P>
              We update this policy when we change how we use your information. The date at the top shows when it last
              changed.
            </P>
          </Section>

          <Section id="contact" title="Contact">
            <P>
              For anything about your information, email <A href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</A>, call{' '}
              {BUSINESS_PHONE_DISPLAY} or write to {LEGAL_ENTITY.name}, {LEGAL_ENTITY.registeredOffice}.
            </P>
          </Section>
        </Container>
      </Box>
      <Footer />
    </Box>
  );
}
