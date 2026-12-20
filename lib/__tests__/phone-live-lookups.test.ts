import { describe, expect, it } from 'vitest';
import { WORKSHOP_ADDRESS } from '@/lib/config/business-contact';
import { areaAnswer, bookingsAnswer, postcodeIn, stockAnswer, tyreSizeParts, whenSaid } from '@/lib/phone/live/lookups';
import {
  LIVE_GREETING, LIVE_SYSTEM_PROMPT, NO_PRICE_OR_TIME, RECEPTIONIST_SYSTEM_PROMPT, soundsLikePriceOrTime,
  WHATSAPP_SYSTEM_PROMPT,
} from '@/lib/phone/receptionist';
import { RESPONSE_TIMES } from '@/lib/seo/response-time';

describe('what the receptionist knows about Tyre Rescue', () => {
  it('has the garage, its hours, contact details and the usual reach times from the site', () => {
    for (const prompt of [LIVE_SYSTEM_PROMPT, RECEPTIONIST_SYSTEM_PROMPT, WHATSAPP_SYSTEM_PROMPT]) {
      expect(prompt).toContain(`10 Gateside Street, Parkhead, Glasgow ${WORKSHOP_ADDRESS.postalCode}`);
      expect(prompt).toContain('Open 8am to midnight, every day');
      expect(prompt).toContain('between 10am and 6pm');
      expect(prompt).toContain('phone and WhatsApp on the same number, 0131 287 7618');
      expect(prompt).not.toContain('07423');
      expect(prompt).not.toContain('0333');
      expect(prompt).toContain('tyrerescue dot uk');
      for (const area of Object.values(RESPONSE_TIMES)) {
        expect(prompt).toContain(area.areaLabel);
        expect(prompt).toContain(area.label);
      }
    }
  });

  it('never quotes a price: the team confirms every one (the owner, 18 Dec)', () => {
    expect(LIVE_SYSTEM_PROMPT).toContain('Never give a price, a quote or a discount, not even a rough idea');
    expect(LIVE_SYSTEM_PROMPT).toContain('the team confirms every price on the link page');
  });

  it('greets like a receptionist, still saying it is an AI', () => {
    expect(LIVE_GREETING).toContain('AI receptionist');
    expect(LIVE_GREETING).toContain('How can I help?');
    expect(LIVE_SYSTEM_PROMPT).toContain('Never claim to be a person');
    // The owner's test call (19 Dec 2026) heard "that's you booked in" before any price was confirmed.
    for (const prompt of [LIVE_SYSTEM_PROMPT, RECEPTIONIST_SYSTEM_PROMPT]) {
      expect(prompt).toContain("Never tell the caller they're booked, booked in, or all sorted");
      expect(prompt).not.toMatch(/booked it in|you're booked|that's you booked/);
    }
  });
});

describe('the last check on what is said', () => {
  it('lets the usual reach times and the cancellation window through, said either way', () => {
    for (const text of [
      'Around Glasgow a fitter usually takes thirty to sixty minutes.',
      'Usually 30–60 minutes in Greater Glasgow.',
      'In Edinburgh it is usually sixty to ninety minutes.',
      'In Ayrshire usually one to two hours, and two to three hours up in Aberdeen.',
      "Cancel more than two hours before and it's a full refund.",
      'Mid-range tyres take 2 to 3 working days.',
    ]) expect([text, soundsLikePriceOrTime(text)]).toEqual([text, false]);
  });

  it('lets the usual times through said the other ways people say them', () => {
    for (const text of [
      'Usually between thirty and sixty minutes round Glasgow.', 'Usually half an hour to an hour.',
      'An hour to an hour and a half in Edinburgh.', 'Up there it takes an hour or two.', 'Between two and three hours.',
      "Usually thirty to sixty minutes to get to you, though I can't promise when they'll arrive.",
      'A text with a link is on its way.', "We're open from eight in the morning till midnight.",
      'Your booking is for tomorrow at ten.', 'Mid-range tyres cost more and take two to three working days.',
      // Second review: what the brief says must get through.
      "Call 999 if anyone's in danger, and stay behind the barrier until the fitter arrives.",
      'One of our fitters usually reaches you in thirty to sixty minutes.',
      "G thirty-one's Greater Glasgow, so a fitter usually gets there in thirty to sixty minutes.",
      "Book a time between ten and six so it's ready when you arrive.", 'Premium tyres usually arrive in two or three days.',
      'It should be with you in a few seconds.', "That'll be with you in a sec.", 'The text should arrive in a minute.',
      'The team will confirm the price for two oh five fifty-five sixteens on the link.',
      'No callout charge if you book a slot between ten and six.', "In Glasgow it'll be round the clock.",
      'Cancel at least two hours before for a full refund.', "We're open twenty-four hours in Glasgow.",
      'The islands need forty-eight hours notice.', 'Can we get all four fitted for you?',
    ]) expect([text, soundsLikePriceOrTime(text)]).toEqual([text, false]);
    // Not part of a bigger number.
    expect(soundsLikePriceOrTime('About 130 to 60 minutes.')).toBe(true);
  });

  it('stops arrival times and prices said without a unit or a pound sign (review, 18 Dec)', () => {
    for (const text of [
      "He'll be with you by three o'clock.", "They'll be there at about half four.", 'It costs sixty-five each, fitted.',
      'The fitter should arrive around ten.', 'The van is en route.', 'They can be there shortly.', "That's 70 each.",
      'The fee is twenty for the callout.',
      // A promise to be there, even with no time in it.
      "Don't worry, we'll be with you as fast as we can.", 'Someone should be there before long.',
      // Second review: hyphenated and small numbers, day parts, a curly apostrophe, a split price.
      "We'll have someone out to you in twenty-five minutes.", 'A fitter will arrive this afternoon.', 'He\u2019ll be with you today.', 'He\u2019ll be with you as fast as he can.',
      'A fitter can get to you, hopefully, by half three.', 'The price for those, I think, is seventy.', 'About five minutes.',
      'A couple of hours.', "It'll arrive in thirty minutes.",
    ]) expect([text, soundsLikePriceOrTime(text)]).toEqual([text, true]);
    expect(soundsLikePriceOrTime('Your fitter is en route now.', { onTheWay: true })).toBe(false);
  });

  it('still stops any other time, any price, and "on the way" unless their booking shows it', () => {
    for (const text of [
      'A fitter can be there in forty minutes.', 'About twenty minutes.', 'Thirty to forty minutes.', 'In 2 hours.',
      'That would be about £80.', 'A fitter is on the way.', 'Usually thirty to sixty minutes, so about £60.',
    ]) expect([text, soundsLikePriceOrTime(text)]).toEqual([text, true]);
    expect(soundsLikePriceOrTime('Your fitter is on the way now.', { onTheWay: true })).toBe(false);
    expect(soundsLikePriceOrTime('Your fitter is on the way, about £60.', { onTheWay: true })).toBe(true);
    expect(soundsLikePriceOrTime(NO_PRICE_OR_TIME)).toBe(false);
  });
});

describe('checking an area on the call', () => {
  it('finds a postcode in what was said', () => {
    expect(postcodeIn('G31 1PD')).toBe('G31 1PD');
    expect(postcodeIn('it is g31')).toBe('G31');
    expect(postcodeIn('PA34 4AB')).toBe('PA34 4AB');
    expect(postcodeIn('Paisley')).toBeNull();
  });

  it('gives the area and the usual time, as the site does', () => {
    expect(areaAnswer('G31 1PD')).toContain('Greater Glasgow');
    expect(areaAnswer('G31 1PD')).toContain('usually takes 30–60 minutes');
    expect(areaAnswer('G31 1PD')).toContain('round the clock');
    expect(areaAnswer('EH1')).toContain('Edinburgh and the Central Belt');
    expect(areaAnswer('KA7')).toContain('night callouts by arrangement');
    expect(areaAnswer('HS1')).toContain('a fitter usually reaches you within 24 hours');
    expect(areaAnswer('HS1')).not.toContain('48');
    expect(areaAnswer('Paisley')).toContain('Greater Glasgow');
    expect(areaAnswer('East Kilbride')).toContain('Greater Glasgow');
  });

  it('says so for a whole postcode outside Scotland or a place it does not know', () => {
    expect(areaAnswer('CA1 1AA')).toContain("isn't a Scottish postcode");
    // Half a postcode could be misheard: never "outside" on that alone.
    expect(areaAnswer('CA1')).not.toContain('outside');
    expect(areaAnswer('somewhere near the big Tesco')).toContain('Ask for the postcode');
  });

  it('never reads a road or a junction as a postcode outside the area', () => {
    for (const road of ['M8', 'A82', 'M74 junction 4', 'J15', 'the M80 near Cumbernauld slip road']) {
      expect(postcodeIn(road)).toBeNull();
      expect([road, areaAnswer(road)]).not.toEqual([road, expect.stringContaining('outside')]);
    }
    expect(areaAnswer('M8')).toContain('is a road');
    expect(postcodeIn('on the M8 near G31')).toBe('G31');
    // An ordinal is not the second half of a postcode.
    expect(postcodeIn('A77 1st exit')).toBeNull();
    expect(areaAnswer('A77 1st exit')).not.toContain('outside');
    expect(areaAnswer('on the M8 near G31')).toContain('Greater Glasgow');
  });
});

describe('checking tyre stock on the call', () => {
  it('reads a size written or said', () => {
    expect(tyreSizeParts('205/55 R16')).toEqual({ width: 205, aspect: 55, rim: 16 });
    expect(tyreSizeParts('205 55 16')).toEqual({ width: 205, aspect: 55, rim: 16 });
    expect(tyreSizeParts('225/40ZR18')).toEqual({ width: 225, aspect: 40, rim: 18 });
    expect(tyreSizeParts('a flat tyre')).toBeNull();
    expect(tyreSizeParts('999/99 R99')).toBeNull();
  });

  const size = { width: 205, aspect: 55, rim: 16 };

  it('budget summer tyres on the shelf can be fitted today; others are ordered in', () => {
    const answer = stockAnswer(size, [
      { stockNew: 3, season: 'summer', tier: 'budget' },
      { stockNew: 2, season: 'summer', tier: 'premium' },
    ]);
    expect(answer).toContain('205/55 R16: budget tyres on the shelf now (3 in stock)');
    expect(answer).toContain('fitted today, emergencies included');
    expect(answer).toContain('2 to 3 working days');
    expect(answer).not.toMatch(/£|pound/i);
  });

  it('none on the shelf, or not a size we list: the team confirms', () => {
    expect(stockAnswer(size, [{ stockNew: 0, season: 'summer', tier: 'budget' }])).toContain('none on the shelf right now');
    expect(stockAnswer(size, [{ stockNew: 4, season: 'winter', tier: 'budget' }])).toContain('none on the shelf right now');
    expect(stockAnswer(size, [])).toContain('not a size on our list');
  });
});

describe("checking the caller's bookings on the call", () => {
  const now = new Date('2026-12-18T13:30:00Z');

  it('says where each booking and texted link is up to, in UK time', () => {
    const found = bookingsAnswer([
      { ref: 'TYR-2026-ABCD', status: 'en_route', createdAt: new Date('2026-12-18T12:00:00Z'), scheduledAt: null, quantity: 1, tyreSize: '205/55R16' },
    ], [
      { status: 'location_received', createdAt: new Date('2026-12-18T13:10:00Z') },
    ], now);
    expect(found.enRoute).toBe(true);
    expect(found.text).toContain('Booking TYR-2026-ABCD, made today at 12:00 (1 tyre, size 205/55R16): the fitter is on the way to them now.');
    expect(found.text).toContain('A booking link was texted today at 13:10: they shared where they are, and the team is checking the price.');
  });

  it('nothing found: it may have been booked from another number', () => {
    const found = bookingsAnswer([], [], now);
    expect(found.enRoute).toBe(false);
    expect(found.text).toContain('another number');
  });

  it('says days the way people do', () => {
    expect(whenSaid(new Date('2026-12-17T09:05:00Z'), now)).toBe('yesterday at 09:05');
    expect(whenSaid(new Date('2026-12-19T10:00:00Z'), now)).toBe('tomorrow at 10:00');
    expect(whenSaid(new Date('2026-12-22T10:00:00Z'), now)).toBe('Tue 22 Dec at 10:00');
    // British Summer Time is an hour ahead of UTC.
    expect(whenSaid(new Date('2026-07-01T09:00:00Z'), new Date('2026-07-01T12:00:00Z'))).toBe('today at 10:00');
  });
});
