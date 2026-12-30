/**
 * An amount in cents, the only rounding there is: the figure and the words of a document both start
 * here, so they cannot disagree. The shift is made on the decimal digits, half away from zero,
 * because 1.005 * 100 is 100.49999999999999 (MNE-001-1440).
 */
export function toCents(amount: number): number {
  const [digits, exponent = '0'] = String(Math.abs(amount)).split('e');
  const cents = Math.round(Number(`${digits}e${Number(exponent) + 2}`));
  return amount < 0 && cents > 0 ? -cents : cents;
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

/** The amount in words, in the currency of its document. */
export function amountToSpanishWords(amount: number, currency = 'MXN'): string {
  const cents = toCents(amount);
  const whole = Math.floor(Math.abs(cents) / 100);
  const millions = Math.floor(whole / 1_000_000);
  const fraction = `${String(Math.abs(cents) % 100).padStart(2, '0')}/100`;
  const named = NAMED[currency];
  return [
    cents < 0 ? 'MENOS' : '',
    millions === 1 ? 'UN MILLON' : millions > 0 ? `${belowMillion(millions)} MILLONES` : '',
    whole === 0 ? 'CERO' : belowMillion(whole % 1_000_000),
    named ? `${whole === 1 ? named.one : named.many} ${fraction} ${named.mark}` : `${currency} ${fraction}`,
  ].filter(Boolean).join(' ');
}
