import type { AssistedChatServiceType } from '../types/assisted-chat';
import { getBookingScheduleError, getLondonDateString, londonSlotToIso } from './booking-schedule';
import { CALL_ISSUE_PATTERN, CALL_NEGATED_ISSUE_PATTERN, findTyreSizeCandidates, normalizeDigits } from './call-booking-draft';
import { formatUkPostcode } from './mapbox';
import { normalizeContactPhone, normalizeEmailAddress } from './money';

/**
 * Quick entry parser. Local regular expressions and heuristics only: no LLM,
 * no external inference and no network access. Pure and deterministic for a
 * given `now`. It never decides coordinates or prices; the pipeline resolves
 * the location with the geocoder and the price with /api/admin/quick-book.
 */

export const MAX_QUICK_ENTRY_LENGTH = 2000;

export interface QuickEntryTyre {
  /** Canonical size, such as '205/55/R16'. */
  size: string;
  /** Raw 1-99, NOT clamped. The draft builder refuses totals over 10. */
  quantity: number;
  quantityExplicit: boolean;
  uncertain: boolean;
  raw: string;
}

export type QuickEntryTiming =
  | { kind: 'none' }
  | { kind: 'asap'; raw: string }
  | { kind: 'scheduled'; date: string; time: string; iso: string; raw: string }
  | { kind: 'unclear'; raw: string; reason: 'vague' | 'conflict' | 'out_of_range' | 'invalid' };

export interface QuickEntryParse {
  name: string | null;
  /**
   * How the name was found. 'explicit' (label or title) and 'before_phone' are
   * reliable. 'after_phone', 'after_address' (right after a street with no
   * town, so it may hold town words), 'first_segment' and 'leftover_single'
   * (the only free run of words left anywhere in the text) are guesses: show '(check)'.
   */
  nameSource: 'explicit' | 'before_phone' | 'after_phone' | 'after_address' | 'first_segment' | 'leftover_single' | null;
  phone: string | null;
  email: string | null;
  tyres: QuickEntryTyre[];
  alternativeSizes: string[];
  rejectedSizes: string[];
  /** A size-like token ('205/55/1') that could not be read. Blocks pricing older tyre lines. */
  unreadableSize: string | null;
  loadSpeed: string | null;
  postcode: string | null;
  outwardPostcode: string | null;
  streetText: string | null;
  townText: string | null;
  serviceType: AssistedChatServiceType | null;
  problem: string | null;
  mentionsLockingNut: boolean;
  timing: QuickEntryTiming;
  registration: string | null;
  leftover: string[];
  warnings: string[];
}

const SEGMENT_SEPARATOR = /\n|[,;]|\s-\s|\.(?:\s|$)/g;
const ARABIC_LETTERS = 'ء-يً-ْ';
const LETTER_WORD = new RegExp(`^(?:[A-Za-z][A-Za-z'’-]*|[${ARABIC_LETTERS}]+)$`);

const STOP_WORDS = new Set([
  'asap', 'now', 'urgent', 'urgently', 'emergency', 'today', 'tonight', 'tomorrow', 'tmrw', 'tmr', 'morning', 'afternoon', 'evening', 'next', 'week',
  'mon', 'monday', 'tue', 'tues', 'tuesday', 'wed', 'wednesday', 'thu', 'thur', 'thurs', 'thursday', 'fri', 'friday', 'sat', 'saturday', 'sun', 'sunday',
  'puncture', 'punctured', 'flat', 'tyre', 'tyres', 'tire', 'tires', 'nail', 'screw', 'leak', 'blowout', 'burst', 'sidewall', 'repair', 'fit', 'fitting',
  'replace', 'replacement', 'new', 'used', 'budget', 'premium', 'check', 'inspect', 'locking', 'nut', 'wheel', 'front', 'rear', 'left', 'right', 'both',
  'pair', 'please', 'customer', 'caller', 'name', 'reg', 'registration', 'car', 'van', 'address', 'postcode', 'at', 'in', 'on', 'and', 'the', 'a', 'x',
  'maybe', 'size', 'mr', 'mrs', 'ms', 'miss', 'dr',
  // Labels and filler that are never a name (small extension of the plan's list).
  'or', 'not', 'no', 'is', 'it', "it's", 'it’s', 'its', 'of', 'for', 'to', 'with', 'my', 'need', 'needs', 'just', 'also', 'perhaps', 'possibly',
  'unsure', 'sure', 'might', 'could', 'think', 'email', 'phone', 'tel', 'mob', 'mobile', 'number', 'call',
  // Contact verbs before a number ('call back on 0770…') are never a name.
  'back', 'ring', 'text', 'txt', 'contact', 'reach', 'whatsapp',
  'مقاس', 'بنشر', 'الآن', 'حالا', 'طوارئ', 'مستعجل', 'اطار', 'إطار', 'كفر', 'عنوان', 'رقم',
  // Arabic labels and filler.
  'الرقم', 'جوال', 'الجوال', 'موبايل', 'هاتف', 'الهاتف', 'تلفون', 'ايميل', 'الإيميل', 'الايميل', 'في', 'على', 'من', 'الى', 'إلى', 'عند', 'و', 'او', 'أو',
]);

/*
 * Words that are never a customer name but are kept for the note (Extra):
 * tyre brands, car makes and models, and common filler in free text. They are
 * not stop words, so 'Michelin please' or 'Ford Focus' still reach the leftover.
 * Surnames that are also brands or models (Cooper, Swift, Romeo, Leon) are left out.
 */
const TYRE_BRANDS = [
  'michelin', 'bridgestone', 'continental', 'pirelli', 'goodyear', 'dunlop', 'hankook', 'kumho', 'nexen', 'falken', 'toyo', 'yokohama', 'avon',
  'firestone', 'bfgoodrich', 'uniroyal', 'nokian', 'vredestein', 'maxxis', 'kleber', 'laufenn', 'landsail', 'davanti', 'sailun', 'linglong', 'nankang',
  'accelera', 'rotalla', 'roadstone', 'westlake', 'goodride', 'ميشلان', 'بريدجستون', 'كونتيننتال', 'بيريلي', 'هانكوك', 'دنلوب', 'يوكوهاما',
];
const VEHICLE_WORDS = [
  'ford', 'focus', 'fiesta', 'kuga', 'puma', 'mondeo', 'galaxy', 'transit', 'ranger', 'vw', 'volkswagen', 'golf', 'polo', 'passat', 'tiguan', 'touran',
  'caddy', 'bmw', 'audi', 'vauxhall', 'corsa', 'astra', 'insignia', 'mokka', 'zafira', 'vivaro', 'toyota', 'yaris', 'corolla', 'prius', 'aygo', 'chr',
  'auris', 'hilux', 'nissan', 'qashqai', 'juke', 'micra', 'note', 'kia', 'sportage', 'ceed', 'picanto', 'niro', 'hyundai', 'tucson', 'kona', 'mercedes',
  'merc', 'benz', 'sprinter', 'vito', 'peugeot', 'partner', 'citroen', 'berlingo', 'renault', 'clio', 'megane', 'captur', 'kangoo', 'trafic', 'skoda',
  'octavia', 'fabia', 'superb', 'kodiaq', 'honda', 'civic', 'fiat', 'panda', 'ducato', 'mini', 'land', 'range', 'rover', 'evoque', 'discovery',
  'defender', 'volvo', 'seat', 'ibiza', 'ateca', 'mazda', 'tesla', 'jaguar', 'lexus', 'suzuki', 'vitara', 'dacia', 'sandero', 'duster', 'mitsubishi',
  'outlander', 'subaru', 'porsche', 'jeep', 'cupra', 'mg', 'byd', 'polestar', 'iveco', 'man', 'daf', 'scania', 'motorbike', 'motorcycle', 'suv', '4x4',
  'تويوتا', 'نيسان', 'هوندا', 'هيونداي', 'كيا', 'مرسيدس', 'فورد', 'سيارة', 'السيارة',
];
/** Free-text filler that is not a stop word (stop words would drop a note) but is never a name. */
const FILLER_WORDS = [
  'yes', 'yeah', 'ok', 'okay', 'thanks', 'thank', 'cheers', 'hi', 'hello', 'he', 'she', 'they', 'him', 'her', 'them', 'his', 'their', 'our', 'we', 'i',
  'you', 'your', 'me', 'wants', 'want', 'wanted', 'would', 'like', 'needed', 'asked', 'says', 'said', 'will', 'can', 'cannot', "can't", 'cant', 'be',
  'was', 'are', 'were', 'has', 'have', 'had', 'got', 'get', 'go', 'going', 'come', 'coming', 'went', 'there', 'here', 'this', 'that', 'these', 'those',
  'what', 'where', 'when', 'which', 'who', 'wrong', 'broken', 'stuck', 'missing', 'spare', 'slow', 'losing', 'lost', 'air', 'keeps', 'keep', 'low',
  'pressure', 'warning', 'light', 'side', 'driver', 'passenger', 'nearside', 'offside', 'damaged', 'damage', 'cut', 'bulge', 'worn', 'bald', 'soon',
  'later', 'asap', 'am', 'pm', 'outside', 'behind', 'near', 'opposite', 'beside', 'by', 'from', 'next', 'floor', 'flat', 'house', 'home', 'work',
  'office', 'shop', 'garage', 'station', 'airport', 'hospital', 'school', 'college', 'university', 'retail', 'centre', 'center', 'city', 'town',
  'motorway', 'tesco', 'asda', 'aldi', 'lidl', 'sainsbury', "sainsbury's", 'morrisons', 'costco', 'ikea', 'mcdonalds', "mcdonald's", 'only', 'same',
  'other', 'another', 'one', 'two', 'three', 'four', 'all', 'set', 'any', 'cheap', 'cheapest', 'good', 'best', 'quality', 'brand', 'mid', 'range',
  'cash', 'card', 'pay', 'paid', 'paying', 'price', 'quote', 'cost', 'how', 'much', 'many', 'payment', 'sorry', 'thx', 'pls', 'plz', 'cust', 'client',
  'يريد', 'يحتاج', 'نريد', 'اريد', 'أريد', 'نحتاج', 'محتاج', 'بدي', 'نبي', 'ابي', 'أبي', 'ابغى', 'أبغى', 'جديد', 'جديدة', 'مستعمل', 'رخيص', 'الإطار', 'الاطار', 'الكفر', 'الأمامي', 'الامامي',
  'الخلفي', 'يمين', 'يسار', 'اليمين', 'اليسار', 'العميل', 'الزبون', 'نعم', 'شكرا', 'شكراً', 'بسرعة', 'كاش', 'بطاقة',
];
/** Towns and areas the service covers. Never a name; still allowed as townText. Surnames such as Hamilton or Irvine are left out. */
const PLACE_WORDS = [
  'glasgow', 'edinburgh', 'paisley', 'motherwell', 'airdrie', 'coatbridge', 'kilbride', 'clydebank', 'renfrew', 'rutherglen', 'cambuslang', 'bearsden',
  'milngavie', 'dumbarton', 'kirkintilloch', 'cumbernauld', 'falkirk', 'wishaw', 'bellshill', 'uddingston', 'greenock', 'ayr', 'kilmarnock',
  'erskine', 'barrhead', 'giffnock', 'clarkston', 'bishopbriggs', 'lenzie', 'blantyre', 'larkhall', 'lanark', 'carluke',
  'shotts', 'linwood', 'bishopton', 'scotland', 'uk', 'غلاسكو', 'جلاسكو', 'ادنبره', 'إدنبرة',
];
const NOT_NAME_WORDS = new Set([...TYRE_BRANDS, ...VEHICLE_WORDS, ...FILLER_WORDS, ...PLACE_WORDS]);
/** Brand, vehicle and filler words end a town ('45 Main St Michelin please' has no town). Places do not. */
const NOT_TOWN_WORDS = new Set([...TYRE_BRANDS, ...VEHICLE_WORDS, ...FILLER_WORDS]);
/**
 * Words that bind the next word into a phrase ('at Tesco', 'is wrong', 'the
 * Gorbals'). A free run of words right after one of these is not a name,
 * unless it sits next to the phone.
 */
const PHRASE_GLUE = new Set([
  'is', 'are', 'was', 'were', 'it', 'its', "it's", 'the', 'a', 'an', 'of', 'to', 'with', 'my', 'his', 'her', 'their', 'our', 'your', 'not', 'no',
  'very', 'too', 'so', 'be', 'been', 'has', 'have', 'had', 'will', 'can', 'could', 'should', 'would', 'at', 'in', 'on', 'near', 'behind', 'outside',
  'opposite', 'beside', 'by', 'from', 'for', 'into', 'onto', 'off', 'via', 'past', 'than', 'what', 'which', 'some', 'any',
  'في', 'على', 'من', 'الى', 'إلى', 'عند',
]);

const STREET_SUFFIXES = new Set([
  'street', 'st', 'road', 'rd', 'avenue', 'ave', 'lane', 'ln', 'drive', 'dr', 'way', 'court', 'ct', 'place', 'pl', 'crescent', 'cres', 'terrace',
  'gardens', 'gdns', 'close', 'park', 'grove', 'square', 'sq', 'row', 'walk', 'view', 'hill', 'brae', 'wynd', 'parade', 'mews', 'green', 'quay',
  'gate', 'boulevard',
]);

const QUANTITY_WORDS: Record<string, number> = {
  one: 1, single: 1, a: 1, 'واحد': 1,
  two: 2, pair: 2, both: 2, couple: 2, 'اثنين': 2, 'اثنان': 2, 'زوج': 2,
  // Arabic dual forms already mean two tyres.
  'اطارين': 2, 'إطارين': 2, 'كفرين': 2, 'تايرين': 2,
  three: 3, 'ثلاثة': 3,
  four: 4, 'all four': 4, 'full set': 4, 'set of four': 4, 'أربعة': 4, 'اربعة': 4, 'اربع': 4,
};

const SUFFIX_QUANTITY = /^\s*(?:x|\*|عدد)\s*(\d{1,2})\b/i;
const PREFIX_TIMES = /(?:^|[^\w/])(\d{1,2})\s*(?:x|\*)\s*$/i;
const PREFIX_COUNT_TYRES = /(?:^|[^\w/])(\d{1,2})\s+(?:(?:new|used|budget|premium)\s+)?(?:tyres?|tires?|اطارات|إطارات|كفرات)\s*(?:of\s+|size\s+|مقاس\s*)?$/i;
// 'x2 205/55R16', 'tyres x2 205/55R16', 'qty 2 205/55R16', '2 of 205/55R16'.
const PREFIX_X = /(?:^|[^\w/])(?:(?:tyres?|tires?)\s*)?(?:x|\*)\s*(\d{1,2})\s+(?:of\s+|size\s+)?$/i;
const PREFIX_QTY = /\b(?:qty|qnty|quantity)\s*[:=]?\s*(\d{1,2})\s+(?:(?:tyres?|tires?)\s+)?(?:of\s+|size\s+)?$/i;
const PREFIX_OF = /(?:^|[^\w/])(\d{1,2})\s+of\s+(?:size\s+)?$/i;
// A count typed after the size ('205/55R16 pair', '… 2 new tyres', '… qty 2', '… tyres x2', '… need 2').
// Never a time or a duration ('need 2pm', 'two days ago').
const NOT_TIME_AFTER = String.raw`(?!\s*(?:am|pm|o'?clock|days?|weeks?|hours?|hrs?|mins?|minutes?)\b|[:./]\d)`;
const SUFFIX_PHRASES: Array<[RegExp, 'count' | 'word']> = [
  [new RegExp(String.raw`^\s*(?:tyres?|tires?|qty|qnty|quantity)\s*(?:[:=]|x|\*)?\s*(\d{1,2})\b${NOT_TIME_AFTER}`, 'i'), 'count'],
  [new RegExp(String.raw`^\s*(?:need|needs|want|wants)\s+(\d{1,2})\b${NOT_TIME_AFTER}`, 'i'), 'count'],
  [/^\s*(\d{1,2})\s+(?:(?:new|used|budget|premium)\s+)?(?:tyres?|tires?|اطارات|إطارات|كفرات)(?=[\s,;.!?]|$)/i, 'count'],
  [new RegExp(String.raw`^\s*(?:(?:front|rear|back)\s+)?(two|pair|both|three|four|all\s+four|full\s+set|set\s+of\s+four|اثنين|اثنان|زوج|ثلاثة|أربعة|اربعة|اربع|اطارين|إطارين|كفرين|تايرين)(?=[\s,;.!?]|$)${NOT_TIME_AFTER}`, 'i'), 'word'],
];
const PREFIX_WORD = /(?:^|[\s,])(one|single|a|two|pair|both|couple|three|four|all\s+four|full\s+set|set\s+of\s+four|واحد|اثنين|اثنان|زوج|ثلاثة|أربعة|اربعة|اربع|اطارين|إطارين|كفرين|تايرين)(?:\s+of)?\s+(?:(?:new|used)\s+)?(?:(?:tyres?|tires?|إطار|اطار|إطارات|اطارات|كفرات?)\s+)?(?:of\s+|size\s+|مقاس\s*)?$/i;
// Speed symbols exclude X, so a stray '10x' after a size is never read as a load index.
const LOAD_SPEED = /^\s*(\d{2,3}[HJKLMNPQRSTUVWYZ])\b/i;
const FALLBACK_COUNT = new RegExp([
  String.raw`(?:^|[^\w/])(\d{1,2})\s*(?:x\s*)?(?:(?:new|used|budget|premium)\s+)?(?:tyres?|tires?)\b`,
  String.raw`\b(?:tyres?|tires?)\s*(?:x|\*)\s*(\d{1,2})\b`,
  String.raw`\b(?:qty|qnty|quantity)\s*[:=]?\s*(\d{1,2})\b`,
  String.raw`\b(?:need|needs|want|wants)\s+(\d{1,2})\b${NOT_TIME_AFTER}(?!\s*\d)`,
].join('|'), 'i');
const FALLBACK_WORD = new RegExp([
  String.raw`\b(two|pair|both|three|four|all\s+four|full\s+set)\s+(?:(?:new|used|budget|premium)\s+)?(?:tyres?|tires?)\b`,
  String.raw`(?:^|[\s,])(اطارين|إطارين|كفرين|تايرين|pair|all\s+four|full\s+set|set\s+of\s+four|زوج|اثنين|اثنان)(?=[\s,;.!?]|$)`,
  String.raw`\b(both)\s+(?:front|rear|back)\b`,
].join('|'), 'i');
// Width/aspect left over after the size scan: a size was written but could not be read.
const UNREADABLE_SIZE = /(?<![\d/.])\d{3}\s*\/\s*\d{2,3}(?!\d)/;
const NEGATION_PREFIX = /(?:\b(?:not|isn't|isn’t|isnt|no)\s+(?:(?:the|a|size|tyre|tire)\s+)*|(?:ليس|ليست|مو|مش)\s*(?:(?:المقاس|مقاسه)\s*)?)$/i;

const PHONE = /(?:(?:\+|\b00)\s*44\s*(?:\(0\)\s*)?|\b0)(?:\d[\s-]?){8,10}\d\b/g;
const POSTCODE = /\b(?:GIR\s?0AA|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})\b/g;
const OUTWARD_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\b/;
const REGISTRATION = /\b([A-Z]{2})(\d{2})\s?([A-Z]{3})\b/i;
const REGISTRATION_LABEL = /\b(?:reg(?:istration)?|plate)\s*[:=-]?\s*$/i;

const ASAP = /\b(?:asap|a\.s\.a\.p|now|right\s+now|urgent(?:ly)?|emergency|straight\s+away|right\s+away|immediately|stranded)\b|(?:الآن|الان|حالا|حالاً|فورا|فوراً|طوارئ|مستعجل)/gi;
// 'wednes' and 'satur' are added so the full names Wednesday and Saturday match.
const DAY = /\b(today|tonight|tomorrow|tmrw|tmr|(?:next\s+)?(?:mon|tue|tues|wed|wednes|thu|thur|thurs|fri|sat|satur|sun)(?:day)?|(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}|\d{2}))?)\b|(اليوم|بكرة|بكره|غدا|غداً)/gi;
const TIME = /\b(?:at\s*)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b|\b([01]?\d|2[0-3])[:.]([0-5]\d)\b|\b(noon|midday)\b/gi;
// Vague phrases that make a typed time unreliable ('after 2pm' is not '2pm').
// Dates this parser does not resolve ('3rd july', 'on the 4th') and time
// ranges ('1-2pm') are never defaulted to today or to one end of the range.
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may(?!\s+(?:need|be|have|want|not|get|require|also|come))|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const VAGUE_STRONG = new RegExp([
  String.raw`\b(?:next\s+week|sometime|whenever)\b`,
  String.raw`\b(?:after|before|between|around)\s+\d{1,2}(?!\d)`,
  String.raw`الساعة\s*\d{1,2}`,
  String.raw`\b(?:on\s+)?(?:the\s+)?\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}\b`,
  String.raw`\b(?:on\s+)?${MONTH}\s+(?:the\s+)?\d{1,2}(?:st|nd|rd|th)?\b`,
  String.raw`\b(?:on\s+)?the\s+\d{1,2}(?:st|nd|rd|th)\b(?!\s+(?:floor|tyre|tire|wheel|one|left|right|front|rear))`,
  String.raw`\bon\s+\d{1,2}(?:st|nd|rd|th)\b`,
  String.raw`\b\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)?\s*(?:-|–|to|till|until)\s*\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)\b`,
].join('|'), 'gi');
const VAGUE_SOFT = /\b(?:this\s+(?:morning|afternoon|evening)|morning|afternoon|evening|later|no\s+rush|not\s+in\s+a\s+(?:rush|hurry))\b|(?:الصبح|الصباح|العصر|المساء|بعدين)/gi;
// 'not urgent', 'not an emergency', 'non-urgent', 'غير مستعجل' never mean ASAP.
const NEGATED_ASAP_PREFIX = /(?:\b(?:not|no|isn't|isnt|nothing)\s+(?:(?:an?|that|very|too|so|really)\s+)?|\bnon[\s-]?|(?:لا|مو|مش|ليس|ليست|غير)\s*)$/i;
// A numeric 'date' that is really a Glasgow flat ('Flat 2/1') or a house range ('2-4 Main Street').
const FLAT_BEFORE = /\b(?:flat|flt|unit|apt|apartment|no\.?|number|house|block)\s*$/i;
const STREET_AFTER = new RegExp(String.raw`^\s*(?:\d{1,4}[A-Z]?\s+)?(?:[A-Za-z'’.-]+\s+){0,4}?(?:${[...STREET_SUFFIXES].join('|')})\b`, 'i');

const EXPLICIT_PROBLEM = /(?:\b(?:problem|issue)\s*[:=-]\s*|(?:المشكلة|العطل)\s*[:=-]\s*)([^,;\n]+)/i;
const REPAIR = /\b(?:repair|patch|plug|fix\s+the\s+puncture)\b|تصليح|ترقيع|تلحيم/gi;
const LOCKNUT = /\block(?:ing)?\s*(?:wheel\s*)?nut\b|صامولة|مسمار\s+الأمان/gi;
const ASSESS = /\b(?:inspect(?:ion)?|assess|check\s+(?:it|the\s+(?:tyre|tire|wheel))|not\s+sure\s+what|don'?t\s+know\s+what)\b|فحص/gi;

const ADDRESS_MARKER = /(?:\b(?:address|location|addr)\s*[:=-]\s*|\b(?:my\s+address\s+is|i\s+am\s+at|i['’]m\s+at|we\s+are\s+at|located\s+at)\s+|(?:العنوان|الموقع)\s*[:=-]?\s*|أنا\s+(?:في|عند)\s+)/i;
const STREET = /\b(\d{1,4}[A-Z]?(?:-\d{1,4}[A-Z]?)?)\s+((?:[A-Za-z'’.-]+\s+){0,4}?(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|way|court|ct|place|pl|crescent|cres|terrace|gardens|gdns|close|park|grove|square|sq|row|walk|view|hill|brae|wynd|parade|mews|green|quay|gate|boulevard))\b\.?(?:\s+(?:north|south|east|west)(?!\s+kilbride\b))?/i;
const TOWN = /^\s*,?\s*([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,2})/;

const NAME_LABEL = /(?:\b(?:name|customer|cust|caller)\s*(?:is|[:=-])\s*|(?:الاسم|اسمه|اسمها|اسمي)\s*[:=-]?\s*)/i;
const NAME_TITLE = /\b(?:Mr|Mrs|Ms|Miss|Dr)\.?\s+[A-Za-z'’-]+(?:\s+[A-Za-z'’-]+)?/i;
const PHONE_LABEL = /^(?:tel|phone|mob|mobile|number|no|on|رقم|الرقم)[:.]?$/i;

interface Segment {
  start: number;
  end: number;
}

interface Token {
  text: string;
  start: number;
  end: number;
}

interface WorkingTyre extends QuickEntryTyre {
  index: number;
  end: number;
}

const WEEKDAYS: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, wednes: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6, satur: 6,
};

export function normalizeQuickEntryText(text: string): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

export function hasQuickEntryContent(p: QuickEntryParse): boolean {
  return Boolean(
    p.name || p.phone || p.email || p.tyres.length || p.alternativeSizes.length || p.postcode || p.streetText || p.problem
      || p.serviceType || p.registration || p.timing.kind !== 'none',
  );
}

function displaySize(size: string): string {
  return size.replace('/R', 'R');
}

function titleCaseWord(word: string): string {
  if (!/[A-Za-z]/.test(word)) return word;
  if (word !== word.toLowerCase() && word !== word.toUpperCase()) return word;
  return word.toLowerCase().replace(/(^|[-'’])([a-z])/g, (_match, lead: string, letter: string) => `${lead}${letter.toUpperCase()}`);
}

function isStopWord(word: string): boolean {
  return STOP_WORDS.has(word.toLowerCase());
}

function globalCopy(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function validDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const value = new Date(Date.UTC(year, month - 1, day, 12));
  if (value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day) return null;
  return value.toISOString().slice(0, 10);
}

/** Parses free text typed by the admin. Throws above MAX_QUICK_ENTRY_LENGTH. */
export function parseQuickEntry(text: string, now: Date = new Date()): QuickEntryParse {
  if ((text ?? '').length > MAX_QUICK_ENTRY_LENGTH) throw new Error('Quick entry must be 2,000 characters or fewer.');

  // 0. NORMALISE. Every replacement keeps the length except \r\n, which happens first.
  const src = normalizeDigits((text ?? '').replace(/\r\n?/g, '\n'))
    .replace(/،/g, ',')
    .replace(/؛/g, ';')
    .replace(/[×✕✖]/g, 'x')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\t/g, ' ');
  let masked = src;
  const consumed: boolean[] = new Array(src.length).fill(false);
  const mask = (start: number, end: number) => {
    const from = Math.max(0, start);
    const to = Math.min(masked.length, end);
    if (to <= from) return;
    masked = masked.slice(0, from) + ' '.repeat(to - from) + masked.slice(to);
    for (let index = from; index < to; index += 1) consumed[index] = true;
  };
  const upperAscii = () => masked.replace(/[a-z]+/g, (value) => value.toUpperCase());

  const segments: Segment[] = [];
  {
    let start = 0;
    for (const separator of src.matchAll(SEGMENT_SEPARATOR)) {
      const at = separator.index ?? 0;
      segments.push({ start, end: at });
      start = at + separator[0].length;
    }
    segments.push({ start, end: src.length });
  }
  const segmentAt = (offset: number): Segment => segments.find((segment) => offset >= segment.start && offset < segment.end)
    ?? segments.find((segment) => offset >= segment.start && offset <= segment.end)
    ?? { start: 0, end: src.length };

  const tokensIn = (start: number, end: number): Token[] => {
    const tokens: Token[] = [];
    for (const match of masked.slice(start, end).matchAll(/\S+/g)) {
      const raw = match[0];
      const lead = raw.match(/^["'(]*/)?.[0].length ?? 0;
      const trail = raw.match(/[.:!?"')]*$/)?.[0].length ?? 0;
      const word = raw.slice(lead, raw.length - trail);
      if (!word) continue;
      const tokenStart = start + (match.index ?? 0) + lead;
      tokens.push({ text: word, start: tokenStart, end: tokenStart + word.length });
    }
    return tokens;
  };
  const gapConsumed = (from: number, to: number) => consumed.slice(from, to).some(Boolean);

  const warnings: string[] = [];

  // 1. EMAIL
  let email: string | null = null;
  {
    const matches = [...masked.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi)];
    const distinct = [...new Set(matches.map((match) => normalizeEmailAddress(match[0])).filter(Boolean))];
    if (distinct.length === 1) email = distinct[0];
    else if (distinct.length > 1) warnings.push('Two email addresses found. Add the right one in Customer.');
    for (const match of matches) mask(match.index ?? 0, (match.index ?? 0) + match[0].length);
  }

  // 2. TYRES
  const working: WorkingTyre[] = [];
  const rejectedSizes: string[] = [];
  let loadSpeed: string | null = null;
  const sizeCandidates = findTyreSizeCandidates(masked);
  for (const [candidateIndex, candidate] of sizeCandidates.entries()) {
    if (candidate.negated) {
      if (!rejectedSizes.includes(candidate.size)) rejectedSizes.push(candidate.size);
      mask(candidate.index, candidate.end);
      const lookback = Math.max(0, candidate.index - 40);
      const negation = masked.slice(lookback, candidate.index).match(NEGATION_PREFIX);
      if (negation?.index != null) mask(lookback + negation.index, candidate.index);
      continue;
    }
    let quantity = 1;
    let quantityExplicit = false;
    let consumeStart = candidate.index;
    let consumeEnd = candidate.end;
    let cursor = candidate.end;
    const trySuffix = () => {
      const match = masked.slice(cursor, cursor + 16).match(SUFFIX_QUANTITY);
      const value = match ? Number(match[1]) : 0;
      if (!match || value < 1) return false;
      quantity = value;
      quantityExplicit = true;
      cursor += match[0].length;
      consumeEnd = cursor;
      return true;
    };
    const tryLoadSpeed = () => {
      const match = masked.slice(cursor, cursor + 16).match(LOAD_SPEED);
      if (!match) return false;
      loadSpeed ??= match[1].toUpperCase();
      cursor += match[0].length;
      consumeEnd = cursor;
      return true;
    };
    if (trySuffix()) tryLoadSpeed();
    else if (tryLoadSpeed()) trySuffix();

    if (!quantityExplicit) {
      const windowStart = Math.max(0, candidate.index - 30);
      const windowText = masked.slice(windowStart, candidate.index);
      const cut = Math.max(windowText.lastIndexOf(','), windowText.lastIndexOf(';'), windowText.lastIndexOf('\n'));
      const beforeStart = windowStart + cut + 1;
      const before = masked.slice(beforeStart, candidate.index);
      const attempts: Array<[RegExp, (value: string) => number]> = [
        [PREFIX_TIMES, Number],
        [PREFIX_COUNT_TYRES, Number],
        [PREFIX_X, Number],
        [PREFIX_QTY, Number],
        [PREFIX_OF, Number],
        [PREFIX_WORD, (value) => QUANTITY_WORDS[value.toLowerCase().replace(/\s+/g, ' ')] ?? 0],
      ];
      for (const [pattern, read] of attempts) {
        const match = before.match(pattern);
        if (!match || match.index == null) continue;
        const value = read(match[1]);
        if (!value) continue;
        quantity = value;
        quantityExplicit = true;
        // From the first word of the phrase, so 'qty' or 'tyres x' never reaches the note.
        consumeStart = beforeStart + match.index + Math.max(0, match[0].search(/[\p{L}\p{N}*]/u));
        break;
      }
    }
    if (!quantityExplicit) {
      // Typed after the size. Skipped when the count runs straight into the next size
      // ('205/55R16 2 tyres 225/45R17'): there it belongs to that size.
      const next = sizeCandidates[candidateIndex + 1];
      const tail = masked.slice(cursor, cursor + 40);
      for (const [pattern, kind] of SUFFIX_PHRASES) {
        const match = tail.match(pattern);
        if (!match) continue;
        const value = kind === 'count' ? Number(match[1]) : QUANTITY_WORDS[match[1].toLowerCase().replace(/\s+/g, ' ')] ?? 0;
        if (value < 1) continue;
        const end = cursor + match[0].length;
        if (next && /^\s*(?:(?:of|size)\s+)?$/i.test(masked.slice(end, next.index))) continue;
        quantity = value;
        quantityExplicit = true;
        consumeEnd = end;
        break;
      }
    }
    mask(consumeStart, consumeEnd);
    working.push({
      size: candidate.size, quantity, quantityExplicit, uncertain: candidate.uncertain,
      raw: src.slice(candidate.index, candidate.end), index: candidate.index, end: candidate.end,
    });
  }

  // Merge the same size. Explicit quantities add up ('front 2x … rear 2x …' = 4).
  // A repeated bare mention of a size is the same tyre, so it never inflates the count.
  const merged: QuickEntryTyre[] = [];
  for (const item of working) {
    const existing = merged.find((tyre) => tyre.size === item.size);
    if (!existing) {
      merged.push({ size: item.size, quantity: item.quantity, quantityExplicit: item.quantityExplicit, uncertain: item.uncertain, raw: item.raw });
      continue;
    }
    if (existing.quantityExplicit && item.quantityExplicit) existing.quantity += item.quantity;
    else if (item.quantityExplicit) existing.quantity = item.quantity;
    existing.quantityExplicit ||= item.quantityExplicit;
    existing.uncertain ||= item.uncertain;
  }

  if (merged.length === 1 && !merged[0].quantityExplicit) {
    const byCount = masked.match(FALLBACK_COUNT);
    const byWord = byCount ? null : masked.match(FALLBACK_WORD);
    const match = byCount ?? byWord;
    const word = match ? (match.slice(1).find((group) => group != null) ?? '') : '';
    if (match && match.index != null && word) {
      const value = byCount ? Number(word) : QUANTITY_WORDS[word.toLowerCase().replace(/\s+/g, ' ')] ?? 0;
      if (value >= 1) {
        merged[0].quantity = value;
        merged[0].quantityExplicit = true;
        const start = match.index + match[0].indexOf(word);
        mask(start, match.index + match[0].length);
      }
    }
  }

  let tyres = merged;
  let alternativeSizes: string[] = [];
  if (merged.length >= 2) {
    const anyUncertain = working.some((item) => item.uncertain);
    const ordered = [...working].sort((a, b) => a.index - b.index);
    const saysOr = ordered.slice(1).some((item, position) => /\bor\b|أو/i.test(src.slice(ordered[position].end, item.index)));
    if (anyUncertain || saysOr) {
      alternativeSizes = merged.map((tyre) => tyre.size);
      tyres = [];
      const listed = alternativeSizes.map(displaySize).join(' or ');
      warnings.push(`${alternativeSizes.length === 2 ? 'Two' : 'Several'} possible sizes (${listed}). Keep the right one and press again.`);
    }
  }
  if (tyres.some((tyre) => tyre.uncertain)) warnings.push('The size was marked as unsure. Check the sidewall, then tap “Size is correct”.');
  if (rejectedSizes.length && !tyres.length && !alternativeSizes.length) warnings.push('The mentioned size was ruled out. Add the correct size.');
  if (tyres.reduce((total, tyre) => total + tyre.quantity, 0) > 10) warnings.push('The pricing engine accepts at most 10 tyres per booking.');
  let unreadableSize: string | null = null;
  {
    const leftoverSize = masked.match(UNREADABLE_SIZE);
    if (leftoverSize && leftoverSize.index != null) {
      unreadableSize = leftoverSize[0].replace(/\s+/g, '');
      mask(leftoverSize.index, leftoverSize.index + leftoverSize[0].length);
      warnings.push(`A tyre size could not be read (${unreadableSize}). Fix it and press again.`);
    }
  }

  // 3. PHONE (UK only). The +44, 0044 or 0 prefix is required.
  let phone: string | null = null;
  // Every readable phone span, so the name can be found on either side of it.
  const phoneSpans: Array<[number, number]> = [];
  {
    const found: Array<{ value: string; canonical: string }> = [];
    for (const match of [...masked.matchAll(PHONE)]) {
      const start = match.index ?? 0;
      let raw = match[0];
      let value: string | null = null;
      // A trailing separate number ('07700 900123 2') can be swallowed by the
      // greedy pattern. Drop trailing groups until the number is valid.
      for (;;) {
        let digits = normalizeContactPhone(raw);
        if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
        if (/^0\d{9,10}$/.test(digits) || /^\+44\d{9,10}$/.test(digits)) {
          value = digits;
          break;
        }
        const shorter = raw.replace(/[\s-]+\d+$/, '');
        if (shorter === raw) break;
        raw = shorter;
      }
      if (!value) continue;
      phoneSpans.push([start, start + raw.length]);
      const canonical = value.startsWith('+') ? value.slice(1) : `44${value.slice(1)}`;
      if (!found.some((item) => item.canonical === canonical)) found.push({ value, canonical });
      mask(start, start + raw.length);
    }
    if (found.length === 1) phone = found[0].value;
    else if (found.length > 1) warnings.push('Two phone numbers found. Set the right one in Customer.');
  }

  // 4. POSTCODE
  let postcode: string | null = null;
  let outwardPostcode: string | null = null;
  {
    const matches = [...upperAscii().matchAll(POSTCODE)];
    const distinct = [...new Set(matches.map((match) => formatUkPostcode(match[0])))];
    if (distinct.length === 1) postcode = distinct[0];
    else if (distinct.length > 1) warnings.push('Two postcodes found. Keep only the right one.');
    for (const match of matches) mask(match.index ?? 0, (match.index ?? 0) + match[0].length);
    if (!matches.length) {
      const outward = upperAscii().match(OUTWARD_POSTCODE);
      // 'on the M8' is a road, not a postcode district.
      const road = outward?.index != null && /\b(?:the|on|off|near|via|junction)\s+$/i.test(masked.slice(Math.max(0, outward.index - 12), outward.index));
      if (outward && outward.index != null && !road) {
        outwardPostcode = outward[0];
        warnings.push(`The postcode looks incomplete (${outwardPostcode}). Add the full postcode.`);
        mask(outward.index, outward.index + outward[0].length);
      }
    }
  }

  // 5. REGISTRATION. Note only; it never becomes draft.vehicle.
  let registration: string | null = null;
  {
    const match = masked.match(REGISTRATION);
    if (match && match.index != null) {
      registration = `${match[1]}${match[2]} ${match[3]}`.toUpperCase();
      const lookback = Math.max(0, match.index - 20);
      const label = masked.slice(lookback, match.index).match(REGISTRATION_LABEL);
      mask(label?.index != null ? lookback + label.index : match.index, match.index + match[0].length);
    }
  }

  // 6. TIMING
  const timing = parseTiming(src, masked, mask, now);

  // 7. PROBLEM
  const serviceSource = masked;
  const problems: string[] = [];
  {
    for (const segment of segments) {
      const segmentText = masked.slice(segment.start, segment.end);
      const explicit = segmentText.match(EXPLICIT_PROBLEM);
      if (explicit && explicit.index != null) {
        const value = explicit[1].replace(/\s+/g, ' ').trim();
        if (value) problems.push(value);
        mask(segment.start + explicit.index, segment.start + explicit.index + explicit[0].length);
      }
    }
    for (const segment of segments) {
      const segmentText = masked.slice(segment.start, segment.end);
      if (!CALL_ISSUE_PATTERN.test(segmentText) || CALL_NEGATED_ISSUE_PATTERN.test(segmentText)) continue;
      for (const match of segmentText.matchAll(globalCopy(CALL_ISSUE_PATTERN))) {
        problems.push(match[0].replace(/\s+/g, ' ').toLowerCase());
        mask(segment.start + (match.index ?? 0), segment.start + (match.index ?? 0) + match[0].length);
      }
    }
  }
  const uniqueProblems: string[] = [];
  for (const value of problems) if (!uniqueProblems.some((item) => item.toLowerCase() === value.toLowerCase())) uniqueProblems.push(value);
  const problem = uniqueProblems.length ? uniqueProblems.join(', ').slice(0, 300) : null;

  // 8. SERVICE TYPE
  // A puncture with a typed size is priced as a replacement for Quick entry (business decision). Repair only when the text says repair.
  const sizeCount = tyres.length + alternativeSizes.length;
  const repairMatches = [...serviceSource.matchAll(REPAIR)];
  const lockNutMatches = [...serviceSource.matchAll(LOCKNUT)];
  const assessMatches = [...serviceSource.matchAll(ASSESS)];
  let serviceType: AssistedChatServiceType | null = null;
  if (repairMatches.length) serviceType = 'repair';
  else if (lockNutMatches.length && !sizeCount) serviceType = 'locking_nut';
  else if (assessMatches.length && !sizeCount) serviceType = 'assess';
  else if (sizeCount) serviceType = 'fit';
  else if (problem) serviceType = 'assess';
  const mentionsLockingNut = lockNutMatches.length > 0;
  for (const match of [...repairMatches, ...lockNutMatches, ...assessMatches]) mask(match.index ?? 0, (match.index ?? 0) + match[0].length);

  // A plain word: letters only and not a stop word. Right after a label or a title this is enough ('name: Ford').
  const isPlainWord = (token: Token) => LETTER_WORD.test(token.text) && !isStopWord(token.text);
  // A word that can be part of a name found without a label: also not a brand, vehicle, filler or place word.
  const isNameWord = (token: Token) => isPlainWord(token) && !NOT_NAME_WORDS.has(token.text.toLowerCase());
  const isFillerToken = (token: Token) => isStopWord(token.text) || PHONE_LABEL.test(token.text);
  /** From `from`, only name words, filler and masked text come before a phone in the same segment. */
  const wordsReachPhone = (from: number, segmentEnd: number) => {
    const phone = phoneSpans.find(([phoneStart]) => phoneStart >= from && phoneStart <= segmentEnd);
    return Boolean(phone) && tokensIn(from, phone![0]).every((token) => isFillerToken(token) || isNameWord(token));
  };

  // 9. STREET and TOWN
  let streetText: string | null = null;
  let townText: string | null = null;
  // End of the street when no town was taken after it. Words typed straight after it could be
  // the town ('12 Main Street Newton Mearns John Smith 0770…'), so a name found there is a guess.
  let bareStreetEnd = -1;
  {
    // streetFrom: where the address text starts (the street number, or right after 'address:').
    const takeStreet = (streetFrom: number, streetEnd: number) => {
      streetText = masked.slice(streetFrom, streetEnd).replace(/\s+/g, ' ').replace(/^[\s,:;.-]+/, '').trim().slice(0, 120);
      mask(streetFrom, streetEnd);
      const segment = segmentAt(streetFrom);
      const after = masked.slice(streetEnd, Math.max(streetEnd, segment.end));
      const town = after.match(TOWN);
      const townStart = town && town.index != null ? streetEnd + town.index + town[0].indexOf(town[1]) : -1;
      // A town follows the street directly. Words after a masked span ('45 Main Street G40 1QB Sarah')
      // belong to something else, so they are never the town.
      if (town && townStart >= 0 && !gapConsumed(streetEnd, townStart)) {
        const words: Token[] = [];
        for (const word of town[1].matchAll(/\S+/g)) {
          const start = townStart + (word.index ?? 0);
          const lower = word[0].toLowerCase();
          if (isStopWord(word[0]) || STREET_SUFFIXES.has(lower) || NOT_TOWN_WORDS.has(lower)) break;
          // Never read across a masked span ('Glasgow 205/55R16 Jim' is not 'Glasgow Jim').
          if (words.length && gapConsumed(words[words.length - 1].end, start)) break;
          words.push({ text: word[0], start, end: start + word[0].length });
        }
        // A known place ends the town ('Glasgow Jim Reid' is 'Glasgow'). Unknown words after a street
        // are only a town when there is no full postcode: the geocoder uses the town only without one,
        // and with one 'Main Street Jim Reid G11 6AA' is far more likely a name.
        const lastPlace = words.map((word) => PLACE_WORDS.includes(word.text.toLowerCase())).lastIndexOf(true);
        if (lastPlace >= 0) words.splice(lastPlace + 1);
        else if (postcode) words.length = 0;
        // Unknown words that run straight into the phone ('12 Main Street John Smith 0770…') are
        // the name typed after the address, not a town.
        else if (words.length && wordsReachPhone(townStart, segment.end)) words.length = 0;
        if (words.length) {
          townText = words.map((word) => titleCaseWord(word.text)).join(' ');
          mask(townStart, words[words.length - 1].end);
        }
      }
      if (!townText) bareStreetEnd = streetEnd;
    };

    const marker = masked.match(ADDRESS_MARKER);
    let markerTaken = false;
    if (marker && marker.index != null) {
      const segment = segmentAt(marker.index);
      const restStart = marker.index + marker[0].length;
      // The address ends at the first consumed span after it starts ('address: 12 High St G1 1AA John'
      // stops at the postcode), so details typed after it in the same segment are not swallowed.
      let restEnd = segment.end;
      const firstText = masked.slice(restStart, segment.end).search(/\S/);
      if (firstText >= 0) {
        for (let index = restStart + firstText; index < segment.end; index += 1) {
          if (consumed[index]) {
            restEnd = index;
            break;
          }
        }
      }
      const street = masked.slice(restStart, restEnd).match(STREET);
      if (street && street.index != null) {
        // A street after the marker ends where the street (and its town) ends, as without a marker,
        // so a name typed after it ('address: 12 Main St Glasgow john 0770…') stays the name.
        mask(marker.index, restStart);
        takeStreet(restStart, restStart + street.index + street[0].length);
        markerTaken = true;
      } else {
        // No street: drop a trailing run of name words that runs into the phone
        // ('location: Braehead Centre John 0770…'), unless it is all there is.
        const tokens = tokensIn(restStart, restEnd);
        if (phoneSpans.some(([phoneStart]) => phoneStart === restEnd)) {
          let cut = tokens.length;
          while (cut > 0 && isFillerToken(tokens[cut - 1])) cut -= 1;
          let nameStart = cut;
          while (nameStart > 0 && isNameWord(tokens[nameStart - 1]) && cut - nameStart < 4) nameStart -= 1;
          if (nameStart > 0 && nameStart < cut) restEnd = tokens[nameStart].start;
        }
        const rest = masked.slice(restStart, restEnd).replace(/\s+/g, ' ').replace(/^[\s,:;.-]+|[\s,:;.-]+$/g, '').trim().slice(0, 120);
        if (rest) {
          streetText = rest;
          mask(marker.index, restEnd);
          markerTaken = true;
        }
      }
    }
    if (!markerTaken) {
      const street = masked.match(STREET);
      if (street && street.index != null) takeStreet(street.index, street.index + street[0].length);
    }
  }

  // 10. NAME (first rule that matches wins)
  let name: string | null = null;
  let nameSource: QuickEntryParse['nameSource'] = null;
  const acceptName = (tokens: Token[], source: NonNullable<QuickEntryParse['nameSource']>, maskFrom?: number) => {
    if (!tokens.length) return false;
    const value = tokens.map((token) => titleCaseWord(token.text)).join(' ').slice(0, 80).trim();
    if (!value) return false;
    name = value;
    nameSource = source;
    mask(maskFrom ?? tokens[0].start, tokens[tokens.length - 1].end);
    return true;
  };
  /** The run starts straight after a street with no town taken, so it may hold town words. */
  const touchesBareStreet = (tokens: Token[]) => bareStreetEnd >= 0 && tokens.length > 0 && tokens[0].start >= bareStreetEnd
    && !gapConsumed(bareStreetEnd, tokens[0].start) && !/\S/.test(masked.slice(bareStreetEnd, tokens[0].start));
  /**
   * A run straight after a bare street is a guess. With three or more words the first ones are
   * most likely the area ('Newton Mearns John Smith'): keep the last two and leave the rest in the note.
   */
  const afterStreetName = (tokens: Token[]) => (tokens.length > 2 ? tokens.slice(-2) : tokens);
  const leadingRun = (tokens: Token[], max: number) => {
    const run: Token[] = [];
    for (const token of tokens) {
      if (run.length >= max || !(run.length ? isNameWord(token) : isPlainWord(token))) break;
      if (run.length && gapConsumed(run[run.length - 1].end, token.start)) break;
      run.push(token);
    }
    return run;
  };
  {
    // a. Explicit label or title, in any segment.
    const label = masked.match(NAME_LABEL);
    if (label && label.index != null) {
      const start = label.index + label[0].length;
      const segment = segmentAt(label.index);
      const tokens = tokensIn(start, segment.end);
      const run = tokens.length && !gapConsumed(start, tokens[0].start) ? leadingRun(tokens, 4) : [];
      acceptName(run, 'explicit', label.index);
    }
    if (!name) {
      const title = masked.match(NAME_TITLE);
      if (title && title.index != null) {
        const segment = segmentAt(title.index);
        const tokens = tokensIn(title.index, Math.min(segment.end, title.index + title[0].length));
        const run: Token[] = tokens.slice(0, 1);
        for (const token of tokens.slice(1)) {
          if (!(run.length === 1 ? isPlainWord(token) : isNameWord(token)) || gapConsumed(run[run.length - 1].end, token.start)) break;
          run.push(token);
        }
        if (run.length >= 2) acceptName(run, 'explicit');
      }
    }

    // Free runs: maximal sequences of name words inside one segment with nothing
    // consumed between them. Everything else (phone, sizes, postcode, street,
    // timing, problem) is already masked, so the order the admin typed the
    // details in does not matter.
    // intro: right after 'its', "it's", 'this is' or 'it is' ('…, its john smith, 0770…').
    interface NameRun { tokens: Token[]; segment: Segment; before: Token | null; after: Token | null; intro: boolean }
    const runs: NameRun[] = [];
    if (!name) {
      for (const segment of segments) {
        const tokens = tokensIn(segment.start, segment.end);
        let current: Token[] = [];
        let startIndex = 0;
        const flush = (endIndex: number) => {
          if (current.length) {
            const previous = tokens[startIndex - 1];
            const next = tokens[endIndex];
            const before = previous && !gapConsumed(previous.end, current[0].start) ? previous : null;
            const beforeThat = before ? tokens[startIndex - 2] : undefined;
            const word = before?.text.toLowerCase() ?? '';
            runs.push({
              tokens: current, segment,
              // Only a word directly next to the run (no masked span between) binds it into a phrase.
              before,
              after: next && !gapConsumed(current[current.length - 1].end, next.start) ? next : null,
              intro: word === 'its' || word === "it's"
                || (word === 'is' && Boolean(beforeThat) && !gapConsumed(beforeThat!.end, before!.start) && /^(?:this|it)$/i.test(beforeThat!.text)),
            });
          }
          current = [];
        };
        tokens.forEach((token, index) => {
          if (!isNameWord(token)) {
            flush(index);
            return;
          }
          if (current.length && gapConsumed(current[current.length - 1].end, token.start)) flush(index);
          if (!current.length) startIndex = index;
          current.push(token);
        });
        flush(tokens.length);
      }
    }
    // Between the run and the phone there may be masked spans, labels and stop words only.
    const onlyFiller = (from: number, to: number) => tokensIn(from, to).every((token) => isStopWord(token.text) || PHONE_LABEL.test(token.text));
    const inSegment = (run: NameRun, at: number) => at >= run.segment.start && at <= run.segment.end;

    // b. Next to the phone: the run right before it wins, then the run right after it.
    if (!name) {
      for (const [phoneStart] of phoneSpans) {
        const before = runs.filter((run) => inSegment(run, phoneStart) && run.tokens[run.tokens.length - 1].end <= phoneStart).pop();
        if (before && onlyFiller(before.tokens[before.tokens.length - 1].end, phoneStart)) {
          // Straight after a street with no town, the first words may be the town: a guess.
          if (touchesBareStreet(before.tokens)) acceptName(afterStreetName(before.tokens), 'after_address');
          else acceptName(before.tokens.slice(-4), 'before_phone');
          break;
        }
      }
    }
    if (!name) {
      for (const [, phoneEnd] of phoneSpans) {
        const after = runs.find((run) => inSegment(run, phoneEnd) && run.tokens[0].start >= phoneEnd);
        // Not a place phrase ('0770… at Braehead') and not the words straight after a street (town context).
        const placeLike = after && ((after.before && PHRASE_GLUE.has(after.before.text.toLowerCase())) || touchesBareStreet(after.tokens));
        if (after && !placeLike && onlyFiller(phoneEnd, after.tokens[0].start)) {
          acceptName(after.tokens.slice(0, 4), 'after_phone');
          break;
        }
      }
    }
    // c. Anywhere else: the only free run of 1-4 words. Not a street word, and not bound into a
    //    phrase by the word before it ('at Tesco', 'is wrong'). Two or more candidates: ask.
    if (!name) {
      let candidates = runs.filter((run) => run.tokens.length <= 4
        && !run.tokens.some((token) => STREET_SUFFIXES.has(token.text.toLowerCase()))
        && !(run.before && PHRASE_GLUE.has(run.before.text.toLowerCase()) && !(run.intro && !run.after))
        && !(run.after && /^(?:is|are|was|were|has|have|had|will|can|does|did|do)$/i.test(run.after.text)));
      // Words straight after a street with no town may be the town: any other run is preferred.
      const offStreet = candidates.filter((run) => !touchesBareStreet(run.tokens));
      if (offStreet.length > 0 && offStreet.length < candidates.length) candidates = offStreet;
      // With several candidates, one that touches the phone across separators only
      // ('Gorbals, John, 07700…') is preferred. It is still a guess.
      const fillerAcross = (from: number, to: number) => tokensIn(from, to).every((token) => {
        const word = token.text.replace(/^[,;-]+|[,;-]+$/g, '');
        return !/[\p{L}\p{N}]/u.test(word) || isStopWord(word) || PHONE_LABEL.test(word);
      });
      const touchingPhone = candidates.length > 1
        ? candidates.filter((run) => phoneSpans.some(([phoneStart, phoneEnd]) => {
          const runStart = run.tokens[0].start;
          const runEnd = run.tokens[run.tokens.length - 1].end;
          return runEnd <= phoneStart ? fillerAcross(runEnd, phoneStart) : runStart >= phoneEnd && fillerAcross(phoneEnd, runStart);
        }))
        : [];
      const chosen = candidates.length === 1 ? candidates[0] : touchingPhone.length === 1 ? touchingPhone[0] : null;
      if (chosen && touchesBareStreet(chosen.tokens)) {
        acceptName(afterStreetName(chosen.tokens), 'after_address');
      } else if (chosen) {
        const first = segments.find((segment) => src.slice(segment.start, segment.end).trim());
        const wholeFirst = candidates.length === 1 && first === chosen.segment && tokensIn(first.start, first.end).length === chosen.tokens.length;
        acceptName(chosen.tokens, wholeFirst ? 'first_segment' : 'leftover_single');
      } else if (candidates.length > 1) {
        warnings.push('Could not tell which words are the name. Check the name.');
      }
    }
  }

  // 11. LEFTOVER. Brand and tier wishes go to the note, never to tyre lines.
  const leftover: string[] = [];
  for (const segment of segments) {
    if (leftover.length >= 3) break;
    const segmentText = masked.slice(segment.start, segment.end);
    const meaningful = tokensIn(segment.start, segment.end).filter((token) => !isStopWord(token.text)).map((token) => token.text).join('');
    const letters = meaningful.match(new RegExp(`[A-Za-z${ARABIC_LETTERS}]`, 'g'))?.length ?? 0;
    if (letters < 3) continue;
    const value = segmentText.replace(/\s+/g, ' ').replace(/^[\s,:;.\-"']+|[\s,:;.\-"']+$/g, '').trim().slice(0, 120);
    if (value) leftover.push(value);
  }

  return {
    name, nameSource, phone, email, tyres, alternativeSizes, rejectedSizes, unreadableSize, loadSpeed, postcode, outwardPostcode, streetText, townText,
    serviceType, problem, mentionsLockingNut, timing, registration, leftover, warnings,
  };
}

function parseTiming(src: string, masked: string, mask: (start: number, end: number) => void, now: Date): QuickEntryTiming {
  const strongVague = [...masked.matchAll(VAGUE_STRONG)];
  const softVague: RegExpMatchArray[] = [...masked.matchAll(VAGUE_SOFT)];
  const asap: RegExpMatchArray[] = [];
  for (const match of masked.matchAll(ASAP)) {
    const start = match.index ?? 0;
    // A negated urgency word is a wish for later, so it counts as vague timing.
    const lookback = Math.max(0, start - 20);
    const negation = masked.slice(lookback, start).match(NEGATED_ASAP_PREFIX);
    if (negation?.index == null) {
      asap.push(match);
      continue;
    }
    const from = lookback + negation.index;
    softVague.push(Object.assign([masked.slice(from, start + match[0].length)], { index: from }) as RegExpMatchArray);
  }
  // Times first, so '10.30' is never read as a date.
  const times = [...masked.matchAll(TIME)];
  let afterTimes = masked;
  for (const match of times) {
    const start = match.index ?? 0;
    afterTimes = afterTimes.slice(0, start) + ' '.repeat(match[0].length) + afterTimes.slice(start + match[0].length);
  }
  const days = [...afterTimes.matchAll(DAY)].filter((match) => {
    if (!match[2]) return true;
    const start = match.index ?? 0;
    const end = start + match[0].length;
    return !FLAT_BEFORE.test(afterTimes.slice(Math.max(0, start - 14), start)) && !STREET_AFTER.test(afterTimes.slice(end, end + 60));
  });
  const all = [...asap, ...times, ...days, ...strongVague, ...softVague].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (!all.length) return { kind: 'none' };
  // Overlapping phrases ('after 2' and '2pm') are merged, so raw never repeats text.
  const spans: Array<[number, number]> = [];
  for (const match of all) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const last = spans[spans.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else spans.push([start, end]);
  }
  const raw = spans.map(([start, end]) => src.slice(start, end).trim()).join(' ').replace(/\s+/g, ' ');
  for (const [start, end] of spans) mask(start, end);

  const dayKey = (match: RegExpMatchArray) => match[0].toLowerCase().replace(/\s+/g, ' ');
  const distinctDays = [...new Set(days.map(dayKey))];
  const distinctTimes = [...new Set(times.map((match) => match[0].toLowerCase().replace(/^at\s*/, '').replace(/\s+/g, '')))];
  const isToday = (value: string) => value === 'today' || value === 'tonight' || value === 'اليوم';

  if (asap.length) {
    if (times.length || distinctDays.some((value) => !isToday(value))) return { kind: 'unclear', raw, reason: 'conflict' };
    return { kind: 'asap', raw };
  }
  if (distinctDays.length > 1 || distinctTimes.length > 1) return { kind: 'unclear', raw, reason: 'conflict' };
  if (strongVague.length) return { kind: 'unclear', raw, reason: 'vague' };
  if (!times.length) return { kind: 'unclear', raw, reason: 'vague' };

  const today = getLondonDateString(now);
  let date: string | null = today;
  if (days.length) date = resolveDay(days[0], today);
  const time = resolveTime(times[0]);
  if (!date || !time) return { kind: 'unclear', raw, reason: 'invalid' };
  const iso = londonSlotToIso(date, time);
  if (!iso) return { kind: 'unclear', raw, reason: 'invalid' };
  if (getBookingScheduleError({ bookingType: 'scheduled', scheduledAt: iso }, now)) return { kind: 'unclear', raw, reason: 'out_of_range' };
  return { kind: 'scheduled', date, time, iso, raw };
}

function resolveDay(match: RegExpMatchArray, today: string): string | null {
  const word = (match[1] ?? match[5] ?? '').toLowerCase().replace(/\s+/g, ' ');
  if (match[2]) {
    const day = Number(match[2]);
    const month = Number(match[3]);
    if (match[4]) {
      const year = match[4].length === 2 ? 2000 + Number(match[4]) : Number(match[4]);
      return validDate(year, month, day);
    }
    const thisYear = Number(today.slice(0, 4));
    const candidate = validDate(thisYear, month, day);
    if (!candidate) return null;
    return candidate < today ? validDate(thisYear + 1, month, day) : candidate;
  }
  if (word === 'today' || word === 'tonight' || word === 'اليوم') return today;
  if (['tomorrow', 'tmrw', 'tmr', 'بكرة', 'بكره', 'غدا', 'غداً'].includes(word)) return addDays(today, 1);
  const weekday = word.match(/^(next )?(mon|tues|tue|wednes|wed|thurs|thur|thu|fri|satur|sat|sun)(?:day)?$/);
  if (!weekday) return null;
  const target = WEEKDAYS[weekday[2]];
  const current = new Date(`${today}T12:00:00Z`).getUTCDay();
  let diff = (target - current + 7) % 7;
  if (weekday[1] && diff === 0) diff = 7;
  return addDays(today, diff);
}

function resolveTime(match: RegExpMatchArray): string | null {
  const pad = (value: number) => String(value).padStart(2, '0');
  if (match[6]) return '12:00';
  if (match[3]) {
    const hour = Number(match[1]);
    const minute = match[2] ? Number(match[2]) : 0;
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const pm = match[3].toLowerCase() === 'pm';
    const hour24 = hour === 12 ? (pm ? 12 : 0) : pm ? hour + 12 : hour;
    return `${pad(hour24)}:${pad(minute)}`;
  }
  if (match[4] != null && match[5] != null) return `${pad(Number(match[4]))}:${match[5]}`;
  return null;
}
