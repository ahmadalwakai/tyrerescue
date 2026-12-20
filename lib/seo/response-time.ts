/**
 * Public response-time copy, by region. Live booking and driver ETAs use
 * dispatch data; this is only what pages promise.
 *
 * The figures are the owner's, agreed on 16 Dec 2026 against the real
 * en-route -> arrived times of past emergency jobs (median 32 min around
 * Glasgow, 68 min Edinburgh and the Central Belt, about 83 min Ayrshire,
 * about 2.5 h Tayside/Aberdeen). Highlands are same day; ferry islands are
 * pre-booked, and a fitter reaches them within 24 hours (the owner, 19 Dec
 * 2026). Round-the-clock cover is Glasgow and the
 * Central Belt only; elsewhere customers call to confirm.
 *
 * Every phrase a page needs comes from here so a region's promise changes in
 * one place.
 */

export type ResponseRegion =
  | 'glasgow'
  | 'central'
  | 'southwest'
  | 'northeast'
  | 'highlands'
  | 'islands';

export interface RegionResponseTime {
  readonly region: ResponseRegion;
  /** Who the figure is for, e.g. "Greater Glasgow". */
  readonly areaLabel: string;
  /** Noun phrase that reads after "within" or "is": "30–60 minutes", "the same day". */
  readonly label: string;
  /** Table cell / compact form: "30–60 min", "1–2 hrs", "Same day". */
  readonly short: string;
  /** Adjective before "response": "30–60-minute", "same-day". */
  readonly adjective: string;
  /** One plain sentence a page can use as it is. */
  readonly sentence: string;
  /** Fragment for meta descriptions and cards: "30–60 min response", "Pre-booked, within 24 hours". */
  readonly tagline: string;
  /** True only where fitters go out round the clock (Glasgow and the Central Belt). */
  readonly roundTheClock: boolean;
}

export const RESPONSE_TIMES: Readonly<Record<ResponseRegion, RegionResponseTime>> = {
  glasgow: {
    region: 'glasgow',
    areaLabel: 'Greater Glasgow',
    label: '30–60 minutes',
    short: '30–60 min',
    adjective: '30–60-minute',
    sentence: 'A fitter usually reaches you within 30–60 minutes.',
    tagline: '30–60 min response',
    roundTheClock: true,
  },
  central: {
    region: 'central',
    areaLabel: 'Edinburgh and the Central Belt',
    label: '60–90 minutes',
    short: '60–90 min',
    adjective: '60–90-minute',
    sentence: 'A fitter usually reaches you within 60–90 minutes.',
    tagline: '60–90 min response',
    roundTheClock: true,
  },
  southwest: {
    region: 'southwest',
    areaLabel: 'Ayrshire, Dumfries & Galloway and the Borders',
    label: '1–2 hours',
    short: '1–2 hrs',
    adjective: '1–2-hour',
    sentence: 'A fitter usually reaches you within 1–2 hours. Call to confirm your time.',
    tagline: '1–2 hour response',
    roundTheClock: false,
  },
  northeast: {
    region: 'northeast',
    areaLabel: 'Tayside, St Andrews and Aberdeen',
    label: '2–3 hours',
    short: '2–3 hrs',
    adjective: '2–3-hour',
    sentence: 'A fitter usually reaches you within 2–3 hours, or the same day. Call to confirm your time.',
    tagline: '2–3 hour response',
    roundTheClock: false,
  },
  highlands: {
    region: 'highlands',
    areaLabel: 'the Highlands, Moray and Argyll',
    label: 'the same day',
    short: 'Same day',
    adjective: 'same-day',
    sentence: 'We aim to reach you the same day and confirm the time by phone.',
    tagline: 'Same-day response',
    roundTheClock: false,
  },
  islands: {
    region: 'islands',
    areaLabel: 'the ferry islands',
    label: 'within 24 hours',
    short: 'Within 24 hrs',
    adjective: 'pre-booked',
    sentence: 'Island visits are pre-booked, because the tyres travel by ferry, and a fitter reaches you within 24 hours.',
    tagline: 'Pre-booked, within 24 hours',
    roundTheClock: false,
  },
};

/** Default promise for copy that is not about one place: the Glasgow base. */
export const BASE_RESPONSE = RESPONSE_TIMES.glasgow;

/**
 * Site-wide line for national pages: the fastest regions and an honest
 * "longer further out", never one figure for all of Scotland.
 */
export const NATIONAL_RESPONSE_SENTENCE =
  'Around Glasgow a fitter usually reaches you within 30–60 minutes, and in Edinburgh and the Central Belt within 60–90 minutes; further out it takes longer, and we confirm your time when you call.';

/** Short national phrase: "30–60 minutes around Glasgow". */
export const NATIONAL_RESPONSE_SHORT = '30–60 minutes around Glasgow';

/** Where round-the-clock cover applies, for "24/7" copy. */
export const ROUND_THE_CLOCK_AREA = 'Glasgow and the Central Belt';

const CITY_REGION: Readonly<Record<string, ResponseRegion>> = {
  glasgow: 'glasgow',
  paisley: 'glasgow',
  hamilton: 'glasgow',
  'east-kilbride': 'glasgow',
  motherwell: 'glasgow',
  cumbernauld: 'glasgow',
  greenock: 'glasgow',
  edinburgh: 'central',
  livingston: 'central',
  falkirk: 'central',
  stirling: 'central',
  kirkcaldy: 'central',
  dunfermline: 'central',
  'east-lothian': 'central',
  kilmarnock: 'southwest',
  ayr: 'southwest',
  irvine: 'southwest',
  dumfries: 'southwest',
  galashiels: 'southwest',
  dundee: 'northeast',
  perth: 'northeast',
  'st-andrews': 'northeast',
  arbroath: 'northeast',
  pitlochry: 'northeast',
  aberdeen: 'northeast',
  inverness: 'highlands',
  dingwall: 'highlands',
  elgin: 'highlands',
  'fort-william': 'highlands',
  oban: 'highlands',
  wick: 'highlands',
  'isle-of-skye': 'highlands',
  stornoway: 'islands',
  lerwick: 'islands',
};

/** Region for a service city slug; undefined for a slug we do not serve. */
export function responseRegionForCity(citySlug: string): ResponseRegion | undefined {
  return CITY_REGION[citySlug];
}

/**
 * Region for a UK postcode or postcode district ("G31 1PD", "PA34", "KW15").
 * Argyll, Bute, St Andrews and the ferry islands share postcode areas with
 * other regions, so those districts are split out by number.
 */
export function responseRegionForPostcode(postcode: string): ResponseRegion | undefined {
  const match = /^\s*([A-Za-z]{1,2})(\d{1,2})/.exec(postcode);
  if (!match) return undefined;
  const area = match[1].toUpperCase();
  const district = Number(match[2]);
  switch (area) {
    case 'G':
    case 'ML':
      return 'glasgow';
    case 'PA':
      if (district <= 19) return 'glasgow';
      if (district === 20 || (district >= 41 && district <= 49) || (district >= 60 && district <= 78)) {
        return 'islands';
      }
      return 'highlands';
    case 'EH':
      // EH43-46: Walkerburn, Innerleithen, Peebles, West Linton (Borders).
      return district >= 43 && district <= 46 ? 'southwest' : 'central';
    case 'FK':
      // FK18-21: Strathyre, Lochearnhead, Crianlarich, Killin (rural Perthshire edge).
      return district >= 18 ? 'northeast' : 'central';
    case 'KY':
      // KY9-10 East Neuk, KY15 Cupar, KY16 St Andrews: north-east Fife.
      return district === 9 || district === 10 || district === 15 || district === 16 ? 'northeast' : 'central';
    case 'KA':
      return district === 27 || district === 28 ? 'islands' : 'southwest';
    case 'DG':
    case 'TD':
      return 'southwest';
    case 'DD':
    case 'AB':
      return 'northeast';
    case 'PH':
      if (district >= 42 && district <= 44) return 'islands';
      return district >= 19 ? 'highlands' : 'northeast';
    case 'IV':
      return 'highlands';
    case 'KW':
      return district >= 15 && district <= 17 ? 'islands' : 'highlands';
    case 'HS':
    case 'ZE':
      return 'islands';
    default:
      return undefined;
  }
}

/** Response copy for a service city; the Glasgow base for an unknown slug. */
export function responseTimeForCity(citySlug: string): RegionResponseTime {
  return RESPONSE_TIMES[CITY_REGION[citySlug] ?? 'glasgow'];
}

/** Response copy for a region. */
export function responseTime(region: ResponseRegion): RegionResponseTime {
  return RESPONSE_TIMES[region];
}

/** Response copy for a city by its display name ("East Kilbride", "Isle of Skye"). */
export function responseTimeForCityName(cityName: string): RegionResponseTime {
  return responseTimeForCity(cityName.trim().toLowerCase().replace(/\s+/g, '-'));
}

/** Response copy for a place: its postcode decides, then its city, then the Glasgow base. */
export function responseTimeForPlace(place: {
  readonly postcode?: string;
  readonly citySlug?: string;
}): RegionResponseTime {
  const byPostcode = place.postcode ? responseRegionForPostcode(place.postcode) : undefined;
  if (byPostcode) return RESPONSE_TIMES[byPostcode];
  return responseTimeForCity(place.citySlug ?? 'glasgow');
}

/**
 * Short availability tag for titles: "24/7" only where fitters go out round
 * the clock, otherwise what is true there.
 */
export function availabilityTag(rt: RegionResponseTime): string {
  if (rt.roundTheClock) return '24/7';
  return rt.region === 'islands' ? 'Pre-Booked' : 'Same Day';
}

/**
 * Answer to "can you come at night?" for a place outside the round-the-clock
 * area. Callers keep their own wording where `rt.roundTheClock` is true.
 */
export function outOfHoursAnswer(placeName: string, rt: RegionResponseTime): string {
  if (rt.region === 'islands') {
    return `Visits to ${placeName} are pre-booked, and a fitter reaches you ${rt.label}, including weekends where the ferry timetable allows. Call 0131 287 7618 to arrange a time.`;
  }
  return `We cover ${placeName} seven days a week, days and evenings. Night callouts are by arrangement, so call 0131 287 7618 and we will tell you honestly when a fitter can reach you.`;
}

/** Hours phrase for running copy: "24/7" or the honest alternative. */
export function availabilityPhrase(rt: RegionResponseTime): string {
  if (rt.roundTheClock) return '24/7';
  if (rt.region === 'islands') return 'by pre-booked visit, within 24 hours';
  return 'days and evenings, with night cover by arrangement';
}
