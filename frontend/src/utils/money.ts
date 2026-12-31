/**
 * MNE-001-1440: an amount as it was given. The API gives a DECIMAL(19,4) as text, and that text is kept:
 * a number holds only some 15 of its 19 digits, so Number('100000000000000.0050') has already lost the
 * cent. NaN is an amount nobody stated. A number is one the demonstration or a form worked out.
 */
export type Amount = number | string;

/** The digits of an amount, without a point: `units / 10^scale`. */
interface Decimal { units: bigint; scale: number }

const decimalOf = (amount: Amount | null | undefined): Decimal | null => {
  const [, sign, whole = '', fraction = '', exponent = '0'] = /^([+-]?)(\d*)\.?(\d*)(?:e([+-]?\d{1,3}))?$/i.exec(String(amount ?? '').trim()) ?? [];
  if (!(whole + fraction)) return null;
  const units = BigInt(`${whole}${fraction}`) * (sign === '-' ? -1n : 1n);
  const scale = fraction.length - Number(exponent);
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale };
};

/** Half away from zero, on the digits. */
const rounded = ({ units, scale }: Decimal, to: number): bigint => {
  if (scale <= to) return units * 10n ** BigInt(to - scale);
  const unit = 10n ** BigInt(scale - to);
  const half = units < 0n ? -unit / 2n : unit / 2n;
  return (units + half) / unit;
};

const textOf = (units: bigint, scale: number): string => {
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  return `${units < 0n ? '-' : ''}${whole}${scale > 0 ? `.${digits.slice(-scale)}` : ''}`;
};

/** Whether somebody stated the amount. */
export const isAmount = (amount: Amount | null | undefined): amount is Amount => decimalOf(amount) !== null;

export const isPositive = (amount: Amount): boolean => (decimalOf(amount)?.units ?? 0n) > 0n;

/**
 * An amount in cents, the only rounding there is: the figure and the words of a document both start
 * here, so they cannot disagree. Null when nobody stated it.
 */
export function toCents(amount: Amount): bigint | null {
  const decimal = decimalOf(amount);
  return decimal && rounded(decimal, 2);
}

/** `1160.00`, as the API takes it. Blank when nobody stated it. */
export const centsText = (amount: Amount): string => {
  const cents = toCents(amount);
  return cents === null ? '' : textOf(cents, 2);
};

/** The sum, to the last decimal. It is not known (NaN) when one of them is not. */
export function sumOf(amounts: readonly Amount[]): Amount {
  const decimals = amounts.map(decimalOf);
  if (decimals.includes(null)) return NaN;
  const scale = Math.max(0, ...decimals.map((d) => d!.scale));
  return textOf(decimals.reduce((sum, d) => sum + rounded(d!, scale), 0n), scale);
}

export const minus = (amount: Amount, less: Amount): Amount => {
  const [from, taken] = [decimalOf(amount), decimalOf(less)];
  return from && taken ? sumOf([textOf(from.units, from.scale), textOf(-taken.units, taken.scale)]) : NaN;
};

/** A part of an amount, to the cent: `partOf(1000, 0.16)`. */
export const partOf = (amount: Amount, rate: Amount): Amount => {
  const [whole, part] = [decimalOf(amount), decimalOf(rate)];
  return whole && part ? textOf(rounded({ units: whole.units * part.units, scale: whole.scale + part.scale }, 2), 2) : NaN;
};

/** What a person typed in a form, or 0 when it is no amount. */
export const typed = (text: string): Amount => (isAmount(text) ? text.trim() : 0);

/** A number, for the figures and the charts of the demonstration. No amount of an installation goes through here: it would lose digits. */
export const demoNumber = (amount: Amount): number => Number(amount);

/** A quantity without the zeros that say nothing: `2.000000` is 2. */
export const quantityText = (quantity: Amount, missing: string): string => {
  const decimal = decimalOf(quantity);
  return decimal ? textOf(decimal.units, decimal.scale).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : missing;
};

/**
 * The figure of an amount, with every digit of its whole part. It goes to the cent, or to the last
 * decimal it has when `everyDecimal`, as a unit price needs. Null when nobody stated it.
 */
export function figureOf(amount: Amount, locale: string, currency = '', everyDecimal = false): string | null {
  const decimal = decimalOf(amount);
  if (!decimal) return null;
  const scale = everyDecimal ? Math.max(2, (quantityText(amount, '').split('.')[1] ?? '').length) : 2;
  const units = rounded(decimal, scale);
  const size = units < 0n ? -units : units;
  const one = 10n ** BigInt(scale);
  // The whole part goes as a bigint, and the decimals apart: a number has no room for both.
  const written = new Intl.NumberFormat(locale, {
    ...(currency ? { style: 'currency' as const, currency } : {}),
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).formatToParts(size / one);
  const fraction = String(size % one).padStart(scale, '0');
  return `${units < 0n ? '-' : ''}${written.map((part) => (part.type === 'fraction' ? fraction : part.value)).join('')}`;
}

const UNITS = ['', 'UN', 'DOS', 'TRES', 'CUATRO', 'CINCO', 'SEIS', 'SIETE', 'OCHO', 'NUEVE'];
const TEENS = ['DIEZ', 'ONCE', 'DOCE', 'TRECE', 'CATORCE', 'QUINCE', 'DIECISEIS', 'DIECISIETE', 'DIECIOCHO', 'DIECINUEVE'];
const TENS = ['', '', 'VEINTE', 'TREINTA', 'CUARENTA', 'CINCUENTA', 'SESENTA', 'SETENTA', 'OCHENTA', 'NOVENTA'];
const HUNDREDS = ['', 'CIENTO', 'DOSCIENTOS', 'TRESCIENTOS', 'CUATROCIENTOS', 'QUINIENTOS', 'SEISCIENTOS', 'SETECIENTOS', 'OCHOCIENTOS', 'NOVECIENTOS'];

const belowHundred = (n: number): string => {
  const [tens, units] = [Math.floor(n / 10), n % 10];
  if (n < 10) return UNITS[n];
  if (n < 20) return TEENS[n - 10];
  if (units === 0) return TENS[tens];
  return tens === 2 ? `VEINTI${UNITS[units]}` : `${TENS[tens]} Y ${UNITS[units]}`;
};

const belowThousand = (n: number): string =>
  n === 100 ? 'CIEN' : [HUNDREDS[Math.floor(n / 100)], belowHundred(n % 100)].filter(Boolean).join(' ');

const belowMillion = (n: number): string => {
  const thousands = Math.floor(n / 1000);
  const said = thousands === 1 ? 'MIL' : thousands > 0 ? `${belowThousand(thousands)} MIL` : '';
  return [said, belowThousand(n % 1000)].filter(Boolean).join(' ');
};

/** The currencies that have a name here. Any other is written by its ISO code, never by a name made up for it. */
const NAMED: Record<string, { one: string; many: string; mark: string }> = {
  MXN: { one: 'PESO', many: 'PESOS', mark: 'M.N.' },
  USD: { one: 'DÓLAR', many: 'DÓLARES', mark: 'USD' },
};

/** The names of each million of the one before, up to what a DECIMAL(19,4) holds and beyond. A billion in Spanish is 10^12. */
const SCALES: Array<[one: string, many: string]> = [['', ''], ['UN MILLON', 'MILLONES'], ['UN BILLON', 'BILLONES'], ['UN TRILLON', 'TRILLONES']];

/** What is written instead of the words of an amount that has no name here. */
export const NO_WORDS = 'IMPORTE QUE NO SE PUEDE ESCRIBIR CON LETRA';

/** The amount in words, in the currency of its document. */
export function amountToSpanishWords(amount: Amount, currency = 'MXN'): string {
  const cents = toCents(amount);
  if (cents === null) return NO_WORDS;
  const size = cents < 0n ? -cents : cents;
  const whole = size / 100n;
  const words: string[] = [];
  let rest = whole;
  for (const [one, many] of SCALES) {
    const part = Number(rest % 1_000_000n);
    rest /= 1_000_000n;
    if (part > 0) words.unshift(!one ? belowMillion(part) : part === 1 ? one : `${belowMillion(part)} ${many}`);
  }
  if (rest > 0n) return NO_WORDS;
  const fraction = `${String(size % 100n).padStart(2, '0')}/100`;
  const named = NAMED[currency];
  return [
    cents < 0n ? 'MENOS' : '',
    ...(whole === 0n ? ['CERO'] : words),
    named ? `${whole === 1n ? named.one : named.many} ${fraction} ${named.mark}` : `${currency} ${fraction}`,
  ].filter(Boolean).join(' ');
}
