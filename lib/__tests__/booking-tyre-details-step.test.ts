import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { load, type CheerioAPI } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PopularSizeChips,
  StepTyreDetails,
  TyreSizeGuide,
  TyreSizeHelp,
} from '@/components/booking/StepTyreDetails';
import {
  editTyreSizeBox,
  initialWizardState,
  isSameTyreSize,
  tyreDetailsBlocker,
  tyreSizeBoxText,
  tyreSizeFromLabel,
  tyreSizeText,
  type ConditionAssessment,
  type SelectedTyre,
  type TyreSize,
  type TyreSizeBox,
  type WizardState,
} from '@/components/booking/types';
import { trackCallClick, trackWhatsAppClick } from '@/lib/analytics/gtag';
import { BUDGET_SIZES } from '@/lib/budget-inventory';
import {
  BUSINESS_PHONE_DISPLAY,
  BUSINESS_PHONE_TEL,
  BUSINESS_WHATSAPP_DIGITS,
} from '@/lib/config/business-contact';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';
import { system } from '@/lib/theme';

vi.mock('@/lib/analytics/gtag', () => ({ trackCallClick: vi.fn(), trackWhatsAppClick: vi.fn() }));

type RenderedButton = { children?: ReactNode; onClick?: () => void; disabled?: boolean; h?: string };

const chakraButtons = vi.hoisted(() => ({ rendered: [] as RenderedButton[] }));

// There is no DOM to click in. This stand-in for Chakra's Button keeps the props the step gave
// it, so a test can press Continue and read what the step saves. Everything else is Chakra's own.
vi.mock('@chakra-ui/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chakra-ui/react')>();
  const { createElement: element } = await import('react');
  return {
    ...actual,
    Button: (props: RenderedButton) => {
      chakraButtons.rendered.push(props);
      return element('button', { type: 'button', disabled: props.disabled }, props.children);
    },
  };
});

afterEach(() => {
  chakraButtons.rendered.length = 0;
  vi.mocked(trackCallClick).mockReset();
  vi.mocked(trackWhatsAppClick).mockReset();
});

const ROOT = resolve(__dirname, '../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const STEP_SOURCE = read('components/booking/StepTyreDetails.tsx');
const TYPES_SOURCE = read('components/booking/types.ts');

const CAR: TyreSize = { width: '205', aspect: '55', rim: '16' };
const VAN: TyreSize = { width: '195', aspect: '75', rim: '16', commercial: true };
const BOXES: TyreSizeBox[] = ['width', 'aspect', 'rim'];
const CONDITIONS: (ConditionAssessment | null)[] = [null, 'repair', 'replacement', 'not_sure'];

// ── Rendering ──

// The provider's props type asks for children; createElement takes them as its third argument.
const theme = { value: system } as ComponentProps<typeof ChakraProvider>;

const markup = (node: ReactElement) => renderToStaticMarkup(createElement(ChakraProvider, theme, node));

/** The page without the style sheets Chakra writes into it, so text() is the words alone. */
function render(node: ReactElement): CheerioAPI {
  const $ = load(markup(node));
  $('style').remove();
  return $;
}

type StepHandlers = {
  updateState?: (updates: Partial<WizardState>) => void;
  goToNext?: () => void;
};

function stepElement(state: Partial<WizardState> = {}, handlers: StepHandlers = {}): ReactElement {
  return createElement(StepTyreDetails, {
    state: { ...initialWizardState, bookingType: 'emergency', ...state },
    updateState: handlers.updateState ?? (() => {}),
    goToNext: handlers.goToNext ?? (() => {}),
    goToPrev: () => {},
  });
}

const renderStep = (state: Partial<WizardState> = {}, handlers: StepHandlers = {}) =>
  render(stepElement(state, handlers));

/** Renders the step and presses Continue. Gives back what the step saved and whether it moved on. */
function pressContinue(state: Partial<WizardState>) {
  const updateState = vi.fn<(updates: Partial<WizardState>) => void>();
  const goToNext = vi.fn<() => void>();
  chakraButtons.rendered.length = 0;
  renderStep(state, { updateState, goToNext });
  const buttons = chakraButtons.rendered.filter((button) => button.children === 'Continue');
  expect(buttons).toHaveLength(1);
  buttons[0].onClick?.();
  return { updateState, goToNext, disabled: buttons[0].disabled === true };
}

// ── Clicking, without a DOM ──
// The three small components use no hooks, so calling one gives its element tree, handlers included.

type AnyProps = { children?: ReactNode; [prop: string]: unknown };

function elementsIn(node: ReactNode): ReactElement<AnyProps>[] {
  if (Array.isArray(node)) return node.flatMap(elementsIn);
  if (!isValidElement<AnyProps>(node)) return [];
  return [node, ...elementsIn(node.props.children)];
}

function click(element: ReactElement<AnyProps> | undefined): void {
  expect(element).toBeDefined();
  expect(element!.props.onClick).toBeTypeOf('function');
  (element!.props.onClick as () => void)();
}

const stock = (...labels: string[]) => labels.map((size, index) => ({ size, count: 10 - index }));

// ── A size picked from stock ──

describe('a size picked from a chip or a search result', () => {
  it('fills the three boxes from a car size and leaves the van flag out', () => {
    expect(tyreSizeFromLabel('205/55/R16')).toStrictEqual(CAR);
  });

  it('fills the boxes with the digits of a van size and sets the van flag', () => {
    expect(tyreSizeFromLabel('195/75/R16C')).toStrictEqual(VAN);
  });

  it('reads the size however the label is written', () => {
    for (const label of ['195/75 R16C', '195/75r16c', '  195/75/R16C  ', '1957516C', '195/75 R16C 107/105R']) {
      expect(tyreSizeFromLabel(label), label).toStrictEqual(VAN);
    }
    for (const label of ['205/55 R16', '205/55R16 91V', '2055516', '205/55/r16']) {
      expect(tyreSizeFromLabel(label), label).toStrictEqual(CAR);
    }
  });

  it('gives nothing for a label the boxes cannot hold', () => {
    for (const label of ['155/R13', '175/R16C', '', '   ', 'abc', '205/55', '999/55/R16', '205/55/R99']) {
      expect(tyreSizeFromLabel(label), label).toBeNull();
    }
    expect(tyreSizeFromLabel(undefined as unknown as string)).toBeNull();
    expect(tyreSizeFromLabel(20555 as unknown as string)).toBeNull();
  });

  it('shows the chosen size back with its C', () => {
    expect(tyreSizeText(tyreSizeFromLabel('195/75/R16C')!)).toBe('195/75/R16C');
    expect(tyreSizeText(tyreSizeFromLabel('195/75 R16C')!)).toBe('195/75/R16C');
    expect(tyreSizeText(tyreSizeFromLabel('205/55/R16')!)).toBe('205/55/R16');
  });

  it('shows no size until all three boxes have something in them', () => {
    expect(tyreSizeText({ width: '', aspect: '', rim: '' })).toBeNull();
    expect(tyreSizeText({ width: '205', aspect: '55', rim: '' })).toBeNull();
    expect(tyreSizeText({ width: '', aspect: '', rim: '16', commercial: true })).toBeNull();
  });
});

describe('the sizes on the stock sheet', () => {
  // All a chip or a search result could be before van sizes worked.
  const BEFORE = /^(\d+)\/(\d+)\/R(\d+)$/i;
  const VAN_LABEL = /^(\d+)\/(\d+)\/R(\d+)C$/;
  const carLabels = BUDGET_SIZES.filter((label) => BEFORE.test(label));
  const vanLabels = BUDGET_SIZES.filter((label) => VAN_LABEL.test(label));

  it('has both car sizes and van sizes to check', () => {
    expect(carLabels.length).toBeGreaterThan(0);
    expect(vanLabels.length).toBeGreaterThan(0);
  });

  it('fills every car size exactly as it did before', () => {
    for (const label of carLabels) {
      const [, width, aspect, rim] = label.match(BEFORE)!;
      expect(tyreSizeFromLabel(label), label).toStrictEqual({ width, aspect, rim });
    }
  });

  it('fills every van size, which did nothing before, and shows it back unchanged', () => {
    for (const label of vanLabels) {
      const [, width, aspect, rim] = label.match(VAN_LABEL)!;
      const picked = tyreSizeFromLabel(label);
      expect(picked, label).toStrictEqual({ width, aspect, rim, commercial: true });
      expect(tyreSizeText(picked!), label).toBe(label);
    }
  });

  it('never fills a box with anything but digits', () => {
    for (const label of BUDGET_SIZES) {
      const picked = tyreSizeFromLabel(label);
      if (!picked) continue;
      expect(`${picked.width}|${picked.aspect}|${picked.rim}`, label).toMatch(/^\d{3}\|\d{2,3}\|\d{2}$/);
    }
  });
});

// ── A box edited by hand ──

describe('a size box edited by hand', () => {
  it('clears the flag a C chip set, whichever number is retyped', () => {
    const picked = tyreSizeFromLabel('195/75/R16C')!;
    expect(picked.commercial).toBe(true);

    expect(editTyreSizeBox(picked, 'width', '205')).toStrictEqual({ width: '205', aspect: '75', rim: '16' });
    expect(editTyreSizeBox(picked, 'aspect', '65')).toStrictEqual({ width: '195', aspect: '65', rim: '16' });
    expect(editTyreSizeBox(picked, 'rim', '15')).toStrictEqual({ width: '195', aspect: '75', rim: '15' });
  });

  it('clears the flag even when the number typed is the one already there', () => {
    expect(editTyreSizeBox(VAN, 'width', '195')).toStrictEqual({ width: '195', aspect: '75', rim: '16' });
  });

  it('clears the flag when the C is deleted from the rim box', () => {
    expect(editTyreSizeBox(VAN, 'rim', '16')).toStrictEqual({ width: '195', aspect: '75', rim: '16' });
    expect(editTyreSizeBox(VAN, 'rim', '1')).toStrictEqual({ width: '195', aspect: '75', rim: '1' });
  });

  it('leaves no C behind in an emptied rim box', () => {
    expect(editTyreSizeBox(VAN, 'rim', '')).toStrictEqual({ width: '195', aspect: '75', rim: '' });
    expect(editTyreSizeBox(VAN, 'rim', 'C')).toStrictEqual({ width: '195', aspect: '75', rim: '' });
  });

  it('keeps the flag while a C still follows the rim number, and sets it when one is typed', () => {
    for (const typed of ['16C', '16c', '16 C']) {
      expect(editTyreSizeBox(VAN, 'rim', typed), typed).toStrictEqual(VAN);
      expect(editTyreSizeBox({ ...CAR, rim: '' }, 'rim', typed), typed).toStrictEqual({ ...CAR, commercial: true });
    }
    expect(editTyreSizeBox(VAN, 'rim', '15C')).toStrictEqual({ ...VAN, rim: '15' });
    // A digit typed after the C, which is where the cursor sits once the 6 of 16C is deleted.
    expect(editTyreSizeBox({ ...VAN, rim: '1' }, 'rim', '1C6')).toStrictEqual(VAN);
  });

  it('takes a C for the van mark only in the rim box, and only after a digit', () => {
    expect(editTyreSizeBox(CAR, 'width', '20C')).toStrictEqual({ ...CAR, width: '20' });
    expect(editTyreSizeBox(CAR, 'aspect', '5C')).toStrictEqual({ ...CAR, aspect: '5' });
    expect(editTyreSizeBox(CAR, 'rim', 'C16')).toStrictEqual(CAR);
    expect(editTyreSizeBox(CAR, 'rim', '16 inch')).toStrictEqual(CAR);
  });

  it('keeps digits only, as many as each box holds', () => {
    expect(editTyreSizeBox(CAR, 'width', 'a2b0c5d9').width).toBe('205');
    expect(editTyreSizeBox(CAR, 'aspect', '5 5 5').aspect).toBe('55');
    expect(editTyreSizeBox(CAR, 'rim', 'R165').rim).toBe('16');
    expect(editTyreSizeBox(CAR, 'rim', '165C')).toStrictEqual({ ...CAR, commercial: true });
  });

  it('changes only the box that was edited and not the size it was given', () => {
    const before = Object.freeze({ ...VAN });
    const after = editTyreSizeBox(before, 'aspect', '70');
    expect(before).toStrictEqual(VAN);
    expect(after).not.toBe(before);
    expect(after).toStrictEqual({ width: '195', aspect: '70', rim: '16' });
  });

  it('a car size picked after a van size carries no flag', () => {
    expect(tyreSizeFromLabel('195/75/R16C')).toHaveProperty('commercial', true);
    expect(tyreSizeFromLabel('205/55/R16')).not.toHaveProperty('commercial');
  });
});

describe('what each size box shows', () => {
  it('shows the digits, with the C of a van size in the rim box', () => {
    expect(BOXES.map((box) => tyreSizeBoxText(CAR, box))).toEqual(['205', '55', '16']);
    expect(BOXES.map((box) => tyreSizeBoxText(VAN, box))).toEqual(['195', '75', '16C']);
  });

  it('shows no C on its own in an empty rim box', () => {
    expect(tyreSizeBoxText({ width: '195', aspect: '75', rim: '', commercial: true }, 'rim')).toBe('');
  });

  it('gives the same size back when what the rim box shows is typed again', () => {
    const sizes: TyreSize[] = [CAR, VAN, { width: '', aspect: '', rim: '' }, { width: '195', aspect: '', rim: '1' }];
    for (const size of sizes) {
      expect(editTyreSizeBox(size, 'rim', tyreSizeBoxText(size, 'rim'))).toStrictEqual(size);
    }
  });

  it('gives a car size back when what its width or profile box shows is typed again', () => {
    expect(editTyreSizeBox(CAR, 'width', tyreSizeBoxText(CAR, 'width'))).toStrictEqual(CAR);
    expect(editTyreSizeBox(CAR, 'aspect', tyreSizeBoxText(CAR, 'aspect'))).toStrictEqual(CAR);
  });
});

describe('telling a van size from the car size with the same numbers', () => {
  const sameNumbers: TyreSize = { width: '195', aspect: '75', rim: '16' };

  it('treats them as different tyres', () => {
    expect(isSameTyreSize(VAN, sameNumbers)).toBe(false);
    expect(isSameTyreSize(sameNumbers, VAN)).toBe(false);
  });

  it('treats a size as itself, flag or no flag', () => {
    expect(isSameTyreSize(VAN, { ...VAN })).toBe(true);
    expect(isSameTyreSize(CAR, { ...CAR })).toBe(true);
    expect(isSameTyreSize(sameNumbers, { ...sameNumbers, commercial: false })).toBe(true);
    expect(isSameTyreSize(sameNumbers, { ...sameNumbers, commercial: undefined })).toBe(true);
  });

  it('sees a change in any one number', () => {
    for (const box of BOXES) {
      expect(isSameTyreSize(CAR, { ...CAR, [box]: '99' }), box).toBe(false);
    }
  });
});

// ── What the step requires ──

describe('what blocks Continue, with the van flag', () => {
  it('accepts a complete van size for a replacement, an assessment and a repair', () => {
    expect(tyreDetailsBlocker(VAN, 'replacement')).toBeNull();
    expect(tyreDetailsBlocker(VAN, 'not_sure')).toBeNull();
    expect(tyreDetailsBlocker(VAN, 'repair')).toBeNull();
  });

  it('answers the same with the flag as without it, for every size and need', () => {
    const sizes: TyreSize[] = [
      { width: '', aspect: '', rim: '' },
      { width: '205', aspect: '', rim: '' },
      { width: '20', aspect: '55', rim: '16' },
      { width: '205', aspect: '55', rim: '1' },
      CAR,
    ];
    for (const size of sizes) {
      for (const condition of CONDITIONS) {
        const label = `${JSON.stringify(size)} ${condition}`;
        expect(tyreDetailsBlocker({ ...size, commercial: true }, condition), label).toBe(
          tyreDetailsBlocker(size, condition),
        );
        expect(tyreDetailsBlocker({ ...size, commercial: false }, condition), label).toBe(
          tyreDetailsBlocker(size, condition),
        );
      }
    }
  });

  it('still asks for the rest of a van size that is not finished', () => {
    expect(tyreDetailsBlocker({ width: '195', aspect: '75', rim: '1', commercial: true }, 'replacement')).toMatch(
      /tyre size/,
    );
  });
});

describe('the van flag in a saved booking', () => {
  it('is an optional field of the tyre size', () => {
    expect(TYPES_SOURCE).toMatch(/export interface TyreSize \{[^}]*\bcommercial\?: boolean;[^}]*\}/);
  });

  it('is not in a new booking, so a draft saved before it existed has the same shape', () => {
    expect(initialWizardState.tyreSize).toStrictEqual({ width: '', aspect: '', rim: '' });
  });

  it('comes back from a saved draft', () => {
    const draft = JSON.parse(JSON.stringify({ ...initialWizardState, tyreSize: VAN })) as WizardState;
    expect(draft.tyreSize).toStrictEqual(VAN);
    expect(JSON.parse(JSON.stringify(CAR))).not.toHaveProperty('commercial');
  });
});

// ── The step on the page ──

describe('the tyre details step, as first shown', () => {
  it('shows a saved van size back with its C, in the rim box and in the preview', () => {
    const $ = renderStep({ tyreSize: VAN });
    expect($('input[aria-label="Tyre width"]').attr('value')).toBe('195');
    expect($('input[aria-label="Tyre aspect ratio"]').attr('value')).toBe('75');
    expect($('input[aria-label="Rim diameter"]').attr('value')).toBe('16C');
    expect($.root().text()).toContain('195/75/R16C');
  });

  it('opens a draft saved before the flag existed as the car size it was', () => {
    const $ = renderStep({ tyreSize: { width: '205', aspect: '55', rim: '16' } });
    expect($('input[aria-label="Rim diameter"]').attr('value')).toBe('16');
    expect($.root().text()).toContain('205/55/R16');
    expect($.root().text()).not.toContain('205/55/R16C');
  });

  it('opens with empty boxes for a new booking', () => {
    const $ = renderStep();
    for (const label of ['Tyre width', 'Tyre aspect ratio', 'Rim diameter']) {
      expect($(`input[aria-label="${label}"]`).attr('value') ?? '', label).toBe('');
    }
    expect($.root().text()).toContain('Enter tyre size above');
  });

  it('leaves room in the rim box for the C and keeps the other boxes as they were', () => {
    const $ = renderStep();
    expect($('input[aria-label="Tyre width"]').attr('maxlength')).toBe('3');
    expect($('input[aria-label="Tyre aspect ratio"]').attr('maxlength')).toBe('2');
    expect($('input[aria-label="Rim diameter"]').attr('maxlength')).toBe('3');
  });

  it('puts the guide and the help after the three boxes, so the boxes stay where they were', () => {
    const $ = renderStep();
    const order = $(
      [
        'input[aria-label="Search tyre size"]',
        'input[aria-label="Tyre width"]',
        'input[aria-label="Tyre aspect ratio"]',
        'input[aria-label="Rim diameter"]',
        'button[aria-controls="tyre-size-guide"]',
        'a[href^="tel:"]',
        'a[href^="https://wa.me/"]',
      ].join(', '),
    )
      .toArray()
      .map((node) => $(node).attr('aria-label') ?? $(node).attr('aria-controls') ?? $(node).attr('href')!.slice(0, 4));
    expect(order).toEqual([
      'Search tyre size',
      'Tyre width',
      'Tyre aspect ratio',
      'Rim diameter',
      'tyre-size-guide',
      'tel:',
      'http',
    ]);
  });

  it('keeps the guide closed until it is asked for', () => {
    const $ = renderStep();
    expect($('button[aria-controls="tyre-size-guide"]').attr('aria-expanded')).toBe('false');
    expect($('#tyre-size-guide').attr('hidden')).toBeDefined();
  });

  it('sets nothing to start invisible and fade in', () => {
    const $ = load(markup(stepElement()));
    expect($('[style*="animation"]')).toHaveLength(0);
    expect($('[style*="opacity"]')).toHaveLength(0);
    expect($('style').text()).not.toMatch(/fadeUp|fadeIn/);
    expect(STEP_SOURCE).not.toMatch(/fadeUp|fadeIn|@\/lib\/animations/);
  });

  it('keeps Continue open for a van size and saves it with its flag', () => {
    const { updateState, goToNext, disabled } = pressContinue({ tyreSize: VAN, conditionAssessment: 'replacement' });
    expect(disabled).toBe(false);
    expect(goToNext).toHaveBeenCalledTimes(1);
    expect(updateState).toHaveBeenCalledTimes(1);
    expect(updateState.mock.calls[0][0].tyreSize).toStrictEqual(VAN);
  });

  it('saves a car size with no flag at all, as before', () => {
    const { updateState } = pressContinue({ tyreSize: CAR, conditionAssessment: 'replacement' });
    expect(updateState.mock.calls[0][0].tyreSize).toStrictEqual(CAR);

    const fromOddDraft = pressContinue({ tyreSize: { ...CAR, commercial: false }, conditionAssessment: 'not_sure' });
    expect(fromOddDraft.updateState.mock.calls[0][0].tyreSize).toStrictEqual(CAR);
  });

  it('keeps the tyre already priced when the size has not changed, van or car', () => {
    const chosen: SelectedTyre[] = [
      { tyreId: 't1', brand: 'Brand', pattern: 'Pattern', sizeDisplay: '195/75/R16C', quantity: 1, unitPrice: 1, service: 'fit' },
    ];
    for (const tyreSize of [VAN, CAR]) {
      const { updateState } = pressContinue({
        tyreSize,
        conditionAssessment: 'replacement',
        quantity: 1,
        selectedTyres: chosen,
      });
      expect(updateState.mock.calls[0][0].selectedTyres, JSON.stringify(tyreSize)).toBe(chosen);
    }
  });

  it('does not move on while a van size is unfinished', () => {
    const { updateState, goToNext, disabled } = pressContinue({
      tyreSize: { width: '195', aspect: '75', rim: '', commercial: true },
      conditionAssessment: 'replacement',
    });
    expect(disabled).toBe(true);
    expect(updateState).not.toHaveBeenCalled();
    expect(goToNext).not.toHaveBeenCalled();
  });

  it('still lets a puncture repair continue with no size', () => {
    const { goToNext, disabled } = pressContinue({ conditionAssessment: 'repair' });
    expect(disabled).toBe(false);
    expect(goToNext).toHaveBeenCalledTimes(1);
  });

  it('gives Back and Continue a tap target of at least 48px, the height the steps before it use', () => {
    renderStep();
    for (const label of ['Back', 'Continue']) {
      const buttons = chakraButtons.rendered.filter((button) => button.children === label);
      expect(buttons, label).toHaveLength(1);
      expect(buttons[0].h, label).toBe('52px');
    }
  });
});

// ── Popular size chips ──

describe('the popular size chips', () => {
  const sizes = stock('205/55/R16', '195/75/R16C', '155/R13', 'not a size', '225/45/R17');
  const renderChips = (current: TyreSize) =>
    render(createElement(PopularSizeChips, { sizes, current, onPick: () => {} }));

  it('shows a van size as a chip, next to the car sizes', () => {
    const $ = renderChips({ width: '', aspect: '', rim: '' });
    expect($('button').toArray().map((node) => $(node).text())).toEqual(['205/55/R16', '195/75/R16C', '225/45/R17']);
  });

  it('shows no chip for a size the boxes cannot hold', () => {
    const $ = renderChips({ width: '', aspect: '', rim: '' });
    expect($.root().text()).not.toContain('155/R13');
    expect($.root().text()).not.toContain('not a size');
  });

  it('hands the label of the tapped van chip on, and that label sets the van flag', () => {
    const onPick = vi.fn<(label: string) => void>();
    const tree = PopularSizeChips({ sizes, current: CAR, onPick });
    const chip = elementsIn(tree).find((element) => element.props.as === 'button' && element.props.children === '195/75/R16C');
    click(chip);
    expect(onPick.mock.calls).toEqual([['195/75/R16C']]);
    expect(tyreSizeFromLabel(onPick.mock.calls[0][0])).toStrictEqual(VAN);
  });

  it('marks the chip of the size now in the boxes, and tells the van chip from the car one', () => {
    const pressed = ($: CheerioAPI) =>
      $('button')
        .toArray()
        .filter((node) => $(node).attr('aria-pressed') === 'true')
        .map((node) => $(node).text());

    expect(pressed(renderChips(VAN))).toEqual(['195/75/R16C']);
    expect(pressed(renderChips(CAR))).toEqual(['205/55/R16']);
    expect(pressed(renderChips({ width: '195', aspect: '75', rim: '16' }))).toEqual([]);
    expect(pressed(renderChips({ width: '', aspect: '', rim: '' }))).toEqual([]);
  });

  it('shows nothing when there is no usable size, or the list did not load as a list', () => {
    const none = { width: '', aspect: '', rim: '' };
    expect(PopularSizeChips({ sizes: [], current: none, onPick: () => {} })).toBeNull();
    expect(PopularSizeChips({ sizes: stock('155/R13'), current: none, onPick: () => {} })).toBeNull();
    const failedLoad = { error: 'Failed' } as unknown as { size: string; count: number }[];
    expect(PopularSizeChips({ sizes: failedLoad, current: none, onPick: () => {} })).toBeNull();
  });

  it('is at least 48px tall on a phone', () => {
    expect(STEP_SOURCE).toContain("minH={{ base: '48px', md: '34px' }}");
  });

  it('is filled by the step through the same parser as the search results', () => {
    expect(STEP_SOURCE).toContain('<PopularSizeChips sizes={popularSizes} current={size} onPick={fillSize} />');
    expect(STEP_SOURCE).toContain('onClick={() => fillSize(s.size)}');
    expect(STEP_SOURCE).toContain('const picked = tyreSizeFromLabel(label);');
    expect(STEP_SOURCE).toContain('setSizeNotice(`Size set to ${tyreSizeText(picked) ?? label}`)');
  });
});

describe('how the step keeps the size', () => {
  it('has no size pattern of its own and strips no letters by itself', () => {
    expect(STEP_SOURCE).not.toContain('/R(\\d+)');
    expect(STEP_SOURCE).not.toContain('.match(');
    expect(STEP_SOURCE).not.toContain('.replace(/\\D/g');
  });

  it('passes every hand edit through editTyreSizeBox', () => {
    expect(STEP_SOURCE).toContain('setSize((current) => editTyreSizeBox(current, box, typed));');
    for (const box of BOXES) {
      expect(STEP_SOURCE).toContain(`value={tyreSizeBoxText(size, '${box}')}`);
      expect(STEP_SOURCE).toContain(`onChange={(e) => editSizeBox('${box}', e.target.value)}`);
    }
  });

  it('saves the flag and drops a priced tyre when only the flag changes', () => {
    expect(STEP_SOURCE).toContain('tyreSize: { ...size },');
    expect(STEP_SOURCE).toContain('!isSameTyreSize(state.tyreSize, size) ||');
    expect(STEP_SOURCE).toContain('tyreDetailsBlocker(size, condition)');
  });
});

// ── Where do I find my size ──

describe('the size guide', () => {
  const renderGuide = (open: boolean) => render(createElement(TyreSizeGuide, { open, onToggle: () => {} }));

  it('is one clearly labelled button while closed', () => {
    const $ = renderGuide(false);
    const button = $('button[aria-controls="tyre-size-guide"]');
    expect(button).toHaveLength(1);
    expect(button.text().trim()).toBe('Where do I find my tyre size?');
    expect(button.attr('aria-expanded')).toBe('false');
    expect($('#tyre-size-guide').attr('hidden')).toBeDefined();
  });

  it('shows the explanation once opened', () => {
    const $ = renderGuide(true);
    expect($('button[aria-controls="tyre-size-guide"]').attr('aria-expanded')).toBe('true');
    expect($('#tyre-size-guide').attr('hidden')).toBeUndefined();
    const words = $('#tyre-size-guide').text();
    expect(words).toContain('Look at the side of your tyre');
    expect(words).toContain('The first number goes in Width, the second in Aspect and the number after the R in Rim.');
    expect(words).toContain('195/75 R16C');
  });

  it('tells the step when the button is pressed', () => {
    const onToggle = vi.fn<() => void>();
    const tree = TyreSizeGuide({ open: false, onToggle });
    click(elementsIn(tree).find((element) => element.props['aria-controls'] === 'tyre-size-guide'));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('draws a sidewall marking with each number above the box it goes in', () => {
    const $ = renderGuide(true);
    const drawing = $('#tyre-size-guide svg[role="img"]');
    expect(drawing).toHaveLength(1);
    expect(drawing.attr('aria-label')).toMatch(/205\/55 R16/);
    expect(drawing.attr('aria-label')).toMatch(/205 goes in Width, 55 goes in Aspect and 16 goes in Rim/);

    const column = new Map(drawing.find('text').toArray().map((node) => [$(node).text(), $(node).attr('x')]));
    expect([...column.keys()]).toEqual(['205', '/', '55', 'R', '16', '91V', 'Width', 'Aspect', 'Rim']);
    expect(column.get('205')).toBe(column.get('Width'));
    expect(column.get('55')).toBe(column.get('Aspect'));
    expect(column.get('16')).toBe(column.get('Rim'));
    expect(Number(column.get('205'))).toBeLessThan(Number(column.get('55')));
    expect(Number(column.get('55'))).toBeLessThan(Number(column.get('16')));
  });

  it('names the boxes the way the step labels them', () => {
    const $ = renderStep();
    const captions = $('p').toArray().map((node) => $(node).text().trim());
    for (const caption of ['Width', 'Aspect', 'Rim']) {
      expect(captions, caption).toContain(caption);
    }
  });

  it('has a tap target of 48px and a visible keyboard focus', () => {
    const guide = STEP_SOURCE.slice(STEP_SOURCE.indexOf('export function TyreSizeGuide'), STEP_SOURCE.indexOf('interface TyreSizeHelpProps'));
    expect(guide).toContain('minH="48px"');
    expect(guide).toContain('_focusVisible={keyboardFocusRing}');
  });
});

// ── A way forward ──

describe('the help for someone who cannot find their size', () => {
  const message = ($: CheerioAPI) => new URL($('a[href^="https://wa.me/"]').attr('href')!).searchParams.get('text')!;

  it('is on the step: the help line for this step, then the WhatsApp photo link', () => {
    expect(STEP_SOURCE).toContain('<BookingHelpLine step="tyre_details" lead="Can\'t find your tyre size?" />');
    expect(STEP_SOURCE).toContain("<TyreSizeHelp emergency={state.bookingType === 'emergency'} />");

    const $ = renderStep();
    const call = $(`a[href="tel:${BUSINESS_PHONE_TEL}"]`);
    expect(call).toHaveLength(1);
    expect(call.text()).toBe(`Call ${BUSINESS_PHONE_DISPLAY}`);
    expect(call.parent().text()).toContain("Can't find your tyre size?");
    expect($('a[href^="https://wa.me/"]')).toHaveLength(1);
  });

  it('keeps the phone number in an element of its own, for call tracking', () => {
    const $ = renderStep();
    const digits = $(`a[href="tel:${BUSINESS_PHONE_TEL}"] span`);
    expect(digits).toHaveLength(1);
    const contents = digits.contents().toArray();
    expect(contents).toHaveLength(1);
    expect(contents[0].type).toBe('text');
    expect(digits.text()).toBe(BUSINESS_PHONE_DISPLAY);
  });

  it('builds the WhatsApp link with buildWhatsAppHref, to the business number', () => {
    const $ = renderStep();
    const link = $('a[href^="https://wa.me/"]');
    expect(link.attr('href')).toBe(buildWhatsAppHref(message($)));
    expect(link.attr('href')).toContain(`https://wa.me/${BUSINESS_WHATSAPP_DIGITS}?text=`);
    expect(link.text()).toContain('Send us a photo of your tyre');
    expect(link.attr('target')).toBe('_blank');
    expect(link.attr('rel')).toContain('noopener');

    expect(STEP_SOURCE).toContain('buildWhatsAppHref(');
    expect(STEP_SOURCE).not.toMatch(/wa\.me|api\.whatsapp\.com|whatsapp:\/\//);
  });

  it('opens an emergency chat that says so and says a photo of the tyre size is coming', () => {
    const text = message(renderStep({ bookingType: 'emergency' }));
    expect(text).toMatch(/^Hi, I need an emergency tyre\./);
    expect(text).toMatch(/photo of my tyre size/);
  });

  it('does not call a scheduled booking an emergency', () => {
    const text = message(renderStep({ bookingType: 'scheduled' }));
    expect(text).not.toMatch(/emergency/i);
    expect(text).toMatch(/photo of my tyre size/);
  });

  it('puts nothing about the customer in the message', () => {
    const filledIn: Partial<WizardState> = {
      address: '12 Zzyzx Street, Glasgow G1 1ZZ',
      lat: 55.8642,
      lng: -4.2518,
      vehicleReg: 'ZZ99ZZZ',
      vehicleMake: 'ZZMAKE',
      customerName: 'Zed Zedson',
      customerEmail: 'zed@example.test',
      customerPhone: '07000111222',
      tyreSize: VAN,
      conditionAssessment: 'replacement',
    };
    expect(message(renderStep(filledIn))).toBe(message(renderStep()));
    expect(message(renderStep(filledIn))).not.toMatch(/Zzyzx|ZZ99|ZZMAKE|Zed|example\.test|07000|55\.86|195/);
  });

  it('counts a tap on the photo link under its own label', () => {
    const tree = TyreSizeHelp({ emergency: true });
    const link = elementsIn(tree).find(
      (element) => typeof element.props.href === 'string' && element.props.href.startsWith('https://wa.me/'),
    );
    click(link);
    expect(vi.mocked(trackWhatsAppClick).mock.calls).toEqual([['booking_step_tyre_details_photo']]);
    expect(STEP_SOURCE).toContain("trackWhatsAppClick('booking_step_tyre_details_photo')");
  });

  it('labels the call from the help line as booking_help:tyre_details', () => {
    const helpLine = elementsIn(TyreSizeHelp({ emergency: true })).find((element) => element.props.step !== undefined);
    expect(helpLine?.props).toMatchObject({ step: 'tyre_details', lead: "Can't find your tyre size?" });
  });

  it('gives the photo link a 48px tap target and a visible keyboard focus', () => {
    const help = STEP_SOURCE.slice(STEP_SOURCE.indexOf('export function TyreSizeHelp'), STEP_SOURCE.indexOf('interface PopularSizeChipsProps'));
    expect(help).toContain('minH="48px"');
    expect(help).toContain('_focusVisible={keyboardFocusRing}');
  });

  it('keeps the call link in the locking wheel nut warning and its label', () => {
    expect(STEP_SOURCE).toContain("trackCallClick('booking_step_tyre_details_locking_nut')");
    const $ = renderStep({ lockingNutStatus: 'no_key' });
    const links = $('a[href^="tel:"]');
    expect(links).toHaveLength(2);
    const lockingNutLink = links.last();
    expect(lockingNutLink.attr('href')).toBe(`tel:${BUSINESS_PHONE_TEL}`);
    expect(lockingNutLink.text().trim()).toBe(BUSINESS_PHONE_DISPLAY);
    expect(lockingNutLink.children()).toHaveLength(0);
    expect(lockingNutLink.attr('style')).toContain('min-height:48px');
  });

  it('takes the number from the business constants, never from a typed-in copy', () => {
    expect(STEP_SOURCE).not.toMatch(/tel:\s*\+?\d/);
    expect(STEP_SOURCE).not.toMatch(/\b0\d{3}\s?\d{3}\s?\d{4}\b/);
  });
});

describe('what the step must not say', () => {
  const words = STEP_SOURCE + TYPES_SOURCE;

  it('offers no call back', () => {
    expect(words).not.toMatch(/call[- ](?:me[- ])?back/i);
  });

  it('adds no price, rating or waiting time', () => {
    expect(words).not.toMatch(/£\s*\d/);
    expect(words).not.toMatch(/\brated\b|\bstars?\b|\breviews?\b/i);
    expect(STEP_SOURCE).not.toMatch(/\b\d+\s*(?:min|mins|minutes|hours?)\b/i);
  });
});
