import { describe, expect, it } from 'vitest';
import { findTyreSizeCandidates } from '../../stock-app/src/tyre-size-scan';

describe('stock sidewall size recognition', () => {
  it.each([
    'MICHELIN\n205/55 R16 91V\nRADIAL TUBELESS',
    'P205/55R16 91H',
    '205/55/ZR16',
    '205/\n55 R16',
    '２０５／５５ Ｒ１６',
    '205⁄55 R16',
  ])('reads %s into a canonical stock search', (text) => {
    expect(findTyreSizeCandidates(text)).toEqual([{ label: '205/55 R16', search: '205/55/R16' }]);
  });

  it('keeps compact sizes and the commercial suffix visible in the search', () => {
    expect(findTyreSizeCandidates('155R13\n175/R16C\nLT225/75R16 C 118/116R\n225/75 R16CP')).toEqual([
      { label: '155 R13', search: '155/R13' },
      { label: '175 R16C', search: '175/R16C' },
      { label: '225/75 R16C', search: '225/75/R16C' },
      { label: '225/75 R16CP', search: '225/75/R16CP' },
    ]);
  });

  it('deduplicates alternate spellings and preserves distinct readings for confirmation', () => {
    expect(findTyreSizeCandidates('225/75R16 205/55 R16 225/75/R16C 225/75 ZR16')).toEqual([
      { label: '225/75 R16', search: '225/75/R16' },
      { label: '205/55 R16', search: '205/55/R16' },
      { label: '225/75 R16C', search: '225/75/R16C' },
    ]);
  });

  it.each([
    undefined, {}, '2O5/55 R16', '205/5S R16', '205/55 RI6', '205/55', '205 55 16',
    '205/55 B16', '205/55 R16.5', '205/55 R16,5', '205/55 R160', '205/55 R16ABC',
    'X205/55R16', '31x10.50R15', '7.50 R16', '205\nR16', 'MAX PRESS 350 KPA',
  ])('rejects incomplete or nonmetric markings in %s', (text) => {
    expect(findTyreSizeCandidates(text)).toEqual([]);
  });

  it('does not read the start of the next word as a commercial suffix', () => {
    expect(findTyreSizeCandidates('205/55 R16 COLD PRESSURE')).toEqual([
      { label: '205/55 R16', search: '205/55/R16' },
    ]);
  });
});
