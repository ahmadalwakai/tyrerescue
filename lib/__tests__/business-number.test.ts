import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BONLINE_LEGACY_LINE_DISPLAY,
  BONLINE_LEGACY_LINE_E164,
  BUSINESS_PHONE_DISPLAY,
  BUSINESS_PHONE_E164,
  BUSINESS_PHONE_TEL,
  BUSINESS_WHATSAPP_DIGITS,
} from '@/lib/config/business-contact';

// Owner (20 Dec 2026): customers call and WhatsApp 0131 287 7618, the Vonage line.
// The old public number 0333 015 2519 (bOnline) only forwards there, and the old
// WhatsApp mobile 07423 262955 is the team's own phone.

const ROOT = process.cwd();
const SCANNED = ['app', 'components', 'lib', 'tyre-rescue/app', 'tyre-rescue/src', 'driver-app/app', 'driver-app/src', 'stock-app/src'];
const SKIPPED_DIRS = new Set(['node_modules', '.next', '__tests__', 'ios', 'android', 'dist', 'build']);
const EXTENSIONS = /\.(ts|tsx|js|jsx|json)$/;

function filesUnder(dir: string): string[] {
  const absolute = join(ROOT, dir);
  if (!existsSync(absolute)) return [];
  const out: string[] = [];
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(join(folder, entry.name));
      } else if (EXTENSIONS.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) {
        out.push(relative(ROOT, join(folder, entry.name)).replace(/\\/g, '/'));
      }
    }
  };
  walk(absolute);
  return out;
}

const FILES = [
  ...SCANNED.flatMap(filesUnder),
  'tyre-rescue/store.config.json',
  'stock-app/store.config.json',
].filter((file) => existsSync(join(ROOT, file)));
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

function filesMatching(pattern: RegExp): string[] {
  return FILES.filter((file) => pattern.test(read(file))).sort();
}

describe('the business number', () => {
  it('is the Vonage line in every form, and the old bOnline line is kept apart', () => {
    expect(BUSINESS_PHONE_DISPLAY).toBe('0131 287 7618');
    expect(BUSINESS_PHONE_TEL).toBe('01312877618');
    expect(BUSINESS_PHONE_E164).toBe('+441312877618');
    expect(BUSINESS_WHATSAPP_DIGITS).toBe('441312877618');
    expect(BONLINE_LEGACY_LINE_DISPLAY).toBe('0333 015 2519');
    expect(BONLINE_LEGACY_LINE_E164).toBe('+443330152519');
  });

  it('scans the site and the apps', () => {
    expect(FILES.length).toBeGreaterThan(500);
    expect(FILES).toContain('lib/config/site.ts');
    expect(FILES).toContain('tyre-rescue/src/config.ts');
  });

  it('shows the old 0333 number only where it means the old bOnline line', () => {
    expect(filesMatching(/(?:\+?44\s?(?:\(0\)\s?)?|0)333[\s-]?015[\s-]?2519/)).toEqual([
      // The constants that let bOnline's reports recognise its own line.
      'lib/analytics/website-calls.ts', // a comment: the Ads conversion action is still named after it
      'lib/config/business-contact.ts',
      // Kerbside Tyres is a separate business: its number is the owner's decision.
      'lib/config/message-brand.ts',
    ]);
  });

  it('never sends a customer to the old WhatsApp mobile, which stays the team transfer number', () => {
    expect(filesMatching(/(?:\+?44\s?(?:\(0\)\s?)?|0)7423[\s-]?262[\s-]?955/)).toEqual([
      'lib/analytics/website-calls.ts', // never taken for a Google forwarding number
      'lib/phone/config.ts', // the AI receptionist puts callers through to the team on it
    ]);
  });

  it('cannot be overridden by an environment variable, on the site or in the customer app', () => {
    const override = /process\.env(\.|\[['"])(NEXT_PUBLIC_(PHONE_NUMBER|WHATSAPP_NUMBER)|EXPO_PUBLIC_(PHONE_NUMBER|WHATSAPP_PHONE|SMS_PHONE))\b/;
    expect(filesMatching(override)).toEqual([]);
  });

  it('keeps the places that show it as a WhatsApp number out of the Google Ads number swap', () => {
    const contact = read('app/(public)/contact/ContactContent.tsx');
    expect(contact).toMatch(/label: 'WhatsApp',[\s\S]{0,400}keepNumber: true/);
    expect(contact).toContain("{...(method.keepNumber ? { [WEBSITE_CALL_SKIP_ATTR]: '' } : {})}");
    const privacy = read('app/(public)/privacy-policy/PrivacyContent.tsx');
    expect(privacy).toContain(`<Container maxW="4xl" {...{ [WEBSITE_CALL_SKIP_ATTR]: '' }}>`);
  });

  it('links every WhatsApp button to the business line', () => {
    const links = FILES.flatMap((file) => [...read(file).matchAll(/wa\.me\/(\d+)/g)].map((m) => `${file}: ${m[1]}`));
    expect(links.length).toBeGreaterThan(0);
    expect(links.filter((link) => !link.endsWith(`: ${BUSINESS_WHATSAPP_DIGITS}`))).toEqual([]);
  });
});
