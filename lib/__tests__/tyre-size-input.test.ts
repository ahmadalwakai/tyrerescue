import { describe, expect, it } from 'vitest';
import { displayTyreSize, parseTyreSizeInput } from '@/lib/tyre-size-input';

describe('a tyre size typed by a customer', () => {
  it.each([
    ['205/55 R16', '205/55/R16'],
    ['205/55R16', '205/55/R16'],
    ['205/55/R16', '205/55/R16'],
    ['205/55/16', '205/55/R16'],
    ['205 55 16', '205/55/R16'],
    ['2055516', '205/55/R16'],
    ['205-55-16', '205/55/R16'],
    ['  205/55 r16  ', '205/55/R16'],
    ['225/45ZR17', '225/45/R17'],
    ['225/45 ZR17 94W XL', '225/45/R17'],
    ['205/55R16 91V', '205/55/R16'],
    ['Size: 205/55 R16', '205/55/R16'],
    ['195/75R16C', '195/75/R16C'],
    ['195/75 R16C 107/105R', '195/75/R16C'],
    ['215/65 R16 C', '215/65/R16C'],
    ['215/65 R 16 C 109/107T', '215/65/R16C'],
    ['215 65 16 c', '215/65/R16C'],
    ['205/55 R16 Continental', '205/55/R16'],
    ['155R13', '155/R13'],
    ['155 R13', '155/R13'],
  ])('reads %j as %s', (input, size) => {
    expect(parseTyreSizeInput(input)).toMatchObject({ ok: true, size });
  });

  it.each([
    '',
    '   ',
    'I do not know',
    '205',
    '205/55',
    '15513',
    '205/55R1691V',
    '999/55 R16',
    '205/55 R99',
    'G1 1AA',
    `205/55 R16 ${'X'.repeat(30)}`,
  ])('rejects %j', (input) => {
    expect(parseTyreSizeInput(input)).toEqual({ ok: false });
  });

  it('rejects a value that is not text', () => {
    expect(parseTyreSizeInput(null)).toEqual({ ok: false });
    expect(parseTyreSizeInput(undefined)).toEqual({ ok: false });
  });

  it('shows the size the way it is printed on the tyre', () => {
    expect(parseTyreSizeInput('2055516')).toMatchObject({ display: '205/55 R16' });
    expect(displayTyreSize('205/55/R16')).toBe('205/55 R16');
    expect(displayTyreSize('195/75/R16C')).toBe('195/75 R16C');
    expect(displayTyreSize('155/R13')).toBe('155 R13');
    expect(displayTyreSize('not a size')).toBe('not a size');
  });
});
