const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'UYI',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD',
  'IQD',
  'JOD',
  'KWD',
  'LYD',
  'OMR',
  'TND',
]);

const MAX_BIGINT = 9223372036854775807n;
const MIN_BIGINT = -9223372036854775808n;

export function normalizeCurrency(value) {
  if (value === null || value === undefined) {
    return { currency: null, invalid: false };
  }
  const currency = String(value).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(currency)
    ? { currency, invalid: false }
    : { currency: null, invalid: true };
}

export function currencyExponent(currency) {
  if (ZERO_DECIMAL_CURRENCIES.has(currency)) {
    return 0;
  }
  if (THREE_DECIMAL_CURRENCIES.has(currency)) {
    return 3;
  }
  return 2;
}

export function moneyToMinor(rawValue, currency) {
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return { value: null, issue: null, exponent: currencyExponent(currency) };
  }
  if (!/^[A-Z]{3}$/.test(currency ?? '')) {
    return { value: null, issue: 'invalid_currency', exponent: null };
  }

  const exponent = currencyExponent(currency);
  const text = String(rawValue).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    return { value: null, issue: 'invalid_decimal', exponent };
  }

  const fraction = match[3] ?? '';
  if (fraction.length > exponent && !/^0+$/.test(fraction.slice(exponent))) {
    return { value: null, issue: 'too_many_decimal_places', exponent };
  }
  const scaledFraction = fraction.padEnd(exponent, '0').slice(0, exponent);
  const digits = `${match[2]}${scaledFraction}`.replace(/^0+(?=\d)/, '');
  let minor = BigInt(digits || '0');
  if (match[1] === '-') {
    minor = -minor;
  }
  if (minor > MAX_BIGINT || minor < MIN_BIGINT) {
    return { value: null, issue: 'bigint_overflow', exponent };
  }
  return { value: minor.toString(), issue: null, exponent };
}
