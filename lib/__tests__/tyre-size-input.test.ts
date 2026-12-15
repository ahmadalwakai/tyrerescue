import { describe, expect, it } from 'vitest';
import { displayTyreSize, parseTyreSizeInput, suggestTyreSizes } from '@/lib/tyre-size-input';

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

describe('size suggestions while the customer types', () => {
  // Most stocked first, as /api/tyres/size-list sends them.
  const sizes = ['205/55/R16', '205/55/R17', '205/60/R16', '235/65/R16C', '225/45/R17', '195/R14C', '205/50/R17'];

  it('offers the sizes that start with what is typed, in stock order, at most six', () => {
    expect(suggestTyreSizes('205', sizes)).toEqual(['205/55 R16', '205/55 R17', '205/60 R16', '205/50 R17']);
    expect(suggestTyreSizes('205/55', sizes)).toEqual(['205/55 R16', '205/55 R17']);
    expect(suggestTyreSizes('205 5', sizes)).toEqual(['205/55 R16', '205/55 R17', '205/50 R17']);
    expect(suggestTyreSizes('205', Array.from({ length: 10 }, (_, i) => `205/${40 + i}/R16`))).toHaveLength(6);
  });

  it('offers nothing for under three digits or a size we sell typed in full', () => {
    expect(suggestTyreSizes('20', sizes)).toEqual([]);
    expect(suggestTyreSizes('', sizes)).toEqual([]);
    expect(suggestTyreSizes('205/55 R16', sizes)).toEqual([]);
    expect(suggestTyreSizes('2055516', sizes)).toEqual([]);
    expect(suggestTyreSizes('205/55R16 91V', sizes)).toEqual([]);
  });

  it('offers the van tyre when the size was typed without its C', () => {
    expect(suggestTyreSizes('235/65 R16', sizes)).toEqual(['235/65 R16C']);
    expect(suggestTyreSizes('235/65 r16 100T', sizes)).toEqual(['235/65 R16C']);
    expect(suggestTyreSizes('19514', sizes)).toEqual(['195 R14C']);
  });

  it('never offers a car tyre for a van size typed with its C', () => {
    const carOnly = ['235/65/R16', '195/R14', '205/55/R16'];
    expect(suggestTyreSizes('235/65 R16C', carOnly)).toEqual([]);
    expect(suggestTyreSizes('235/65 r16c', carOnly)).toEqual([]);
    expect(suggestTyreSizes('195 R14C', carOnly)).toEqual([]);
    expect(suggestTyreSizes('2356516C', carOnly)).toEqual([]);
    // A whole car size we do not sell offers no other car size either.
    expect(suggestTyreSizes('205/55 R17', carOnly)).toEqual([]);
  });

  it('offers nothing when no size we sell matches', () => {
    expect(suggestTyreSizes('315/35 R21', sizes)).toEqual([]);
  });
});
