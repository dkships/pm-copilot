/**
 * PII Scrubber — strips personally identifiable information before data
 * leaves the MCP server and reaches Claude.
 *
 * Design decisions:
 * - Scrubbing happens at the format layer, BEFORE analysis. This means
 *   theme matching runs on already-scrubbed text. A keyword like "billing"
 *   still matches, but "john@example.com" is gone.
 * - We scrub: SSNs, credit card numbers, email addresses, phone numbers.
 * - We do NOT scrub: names (too many false positives), addresses (same),
 *   or domain-specific identifiers (order IDs, account numbers) since
 *   those are useful for PM analysis and aren't regulated PII.
 * - Patterns are intentionally conservative — better to over-redact than
 *   leak a credit card number to a language model.
 */

export interface ScrubResult {
  text: string;
  piiCategoriesFound: string[];
}

interface PiiPattern {
  name: string;
  pattern: RegExp;
  replacement: string;
  // Optional second check on each match; a match that fails it is kept as-is.
  validate?: (match: string) => boolean;
  // After a match fails validation, look again from its next character. Without
  // this, "order 1234 4111 1111 1111 1111" fails as "1234 4111 1111 1111" and
  // the scan resumes past the start of the card.
  retryInside?: true;
}

const CARD_MIN_DIGITS = 13;
const CARD_MAX_DIGITS = 19;
// E.164 allows at most 15 digits; below 8 a "+N ..." run is more likely a
// score or version than a phone number.
const INTL_PHONE_MIN_DIGITS = 8;
const INTL_PHONE_MAX_DIGITS = 15;

function digitCount(match: string): number {
  return match.replace(/\D/g, "").length;
}

function isCardNumber(match: string): boolean {
  const digits = match.replace(/\D/g, "");
  if (digits.length < CARD_MIN_DIGITS || digits.length > CARD_MAX_DIGITS) {
    return false;
  }
  return passesLuhn(digits);
}

function isIntlPhone(match: string): boolean {
  const n = digitCount(match);
  return n >= INTL_PHONE_MIN_DIGITS && n <= INTL_PHONE_MAX_DIGITS;
}

// Ways a separator or @ gets written that the patterns below don't list:
// HTML entities, percent-encoding, look-alike dashes, zero-width characters
// and inline tags splitting a value. Block tags stay: they separate values.
const DISGUISES: Array<[RegExp, string]> = [
  [/%40|&#64;|&#x40;|&commat;/gi, "@"],
  [/&nbsp;|&#160;|&#xa0;/gi, " "],
  [/&#45;|&#x2d;|&hyphen;|&ndash;|&#8211;|&#x2013;|&minus;|&#8722;/gi, "-"],
  [/&#43;|&#x2b;|&plus;/gi, "+"],
  [/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, ""],
  [/[\u2010-\u2013\u2212]/g, "-"],
  [/<\/?(?:a|b|i|u|em|strong|span|font|mark|code|wbr)\b[^<>]{0,200}>/gi, ""],
];

function normalize(text: string): string {
  let plain = text.normalize("NFKC");
  for (const [pattern, replacement] of DISGUISES) {
    plain = plain.replace(pattern, replacement);
  }
  return plain;
}

const PII_PATTERNS: PiiPattern[] = [
  // SSN: 123-45-6789, 123 45 6789, 123.45.6789, 123 - 45 - 6789
  {
    name: "ssn",
    pattern: /(?<!\d)\d{3}(?:\s?[-.]\s?|\s)\d{2}(?:\s?[-.]\s?|\s)\d{4}(?!\d)/g,
    replacement: "[SSN REDACTED]",
  },
  // Credit cards in their printed grouping (4-4-4-4, or Amex 4-6-5). Runs
  // before the general pattern, which would swallow an expiry date or CVV
  // typed after the card, fail the Luhn check and leave the card in place.
  {
    name: "credit_card",
    pattern:
      /(?<!\d)(?:\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}|\d{4}[-\s]?\d{6}[-\s]?\d{5})(?!\d)/g,
    replacement: "[CC REDACTED]",
    validate: isCardNumber,
    retryInside: true,
  },
  // Any other 13-19 digit sequence with optional dash/space separators.
  // Luhn check filters false positives. Wider separators (dots, " - ") were
  // tried and rejected: they joined date ranges and IP lists into Luhn-valid
  // runs, and let a trailing CVV push a real card past the Luhn check.
  {
    name: "credit_card",
    pattern: /(?<!\d)(?:\d[-\s]?){12,18}\d(?!\d)/g,
    replacement: "[CC REDACTED]",
    validate: isCardNumber,
  },
  // Email addresses, including non-ASCII names and domains. Quantifiers are
  // bounded: an unbounded local part made scanning a long "a.a.a..." run
  // quadratic (20k chars took seconds).
  {
    name: "email",
    pattern: /[\p{L}\p{N}_][\p{L}\p{N}._%+'’\-]{0,255}@[\p{L}\p{N}.\-]{1,253}\.\p{L}{2,63}/gu,
    replacement: "[EMAIL REDACTED]",
  },
  // International phone numbers with a + prefix: +44 20 7946 0958,
  // +33 1 42 68 53 00. Chat channels such as WhatsApp carry these. Not after
  // a word character (GMT+1, UTC+5), and not when a date or a bracketed year
  // follows the country code ("+1 2026-09-22", "+150 (2025)"). A bare "2079"
  // is not enough: UK numbers start that way.
  {
    name: "phone",
    pattern:
      /(?<![\w+])\+\d{1,3}(?!\d)(?![-.\s]?(?:\((?:19|20)\d\d\)|(?:19|20)\d\d[-.\/]\d\d\b))(?:[-.\s]?\(?\d{1,4}\)?){1,6}(?!\d)/g,
    replacement: "[PHONE REDACTED]",
    validate: isIntlPhone,
  },
  // The same with slashes inside the number: +49 30/1234567. Runs second,
  // because a slash can also start a date or another number, and the longer
  // run would then exceed 15 digits and be kept.
  {
    name: "phone",
    pattern:
      /(?<![\w+])\+\d{1,3}(?!\d)(?![-.\s]?(?:\((?:19|20)\d\d\)|(?:19|20)\d\d[-.\/]\d\d\b))(?:[-.\s\/]?\(?\d{1,4}\)?){1,6}(?!\d)/g,
    replacement: "[PHONE REDACTED]",
    validate: isIntlPhone,
  },
  // Phone numbers: US formats with optional country code
  // +1 (555) 123-4567, 555-123-4567, 5551234567, (555) 123 4567, 555 - 123 - 4567
  {
    name: "phone",
    pattern:
      /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s\/]{0,3}\d{3}[-.\s\/]{0,3}\d{4}(?!\d)/g,
    replacement: "[PHONE REDACTED]",
  },
];

// Luhn check for credit card validation — reduces false positives on random digit sequences
function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = parseInt(digits[i]!, 10);
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

/** Replace each valid match, retrying inside the ones that fail validation. */
function replaceWithRetry(text: string, { pattern, replacement, validate }: PiiPattern): string {
  let result = "";
  let copiedTo = 0;
  pattern.lastIndex = 0;

  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (validate && !validate(match[0])) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    result += text.slice(copiedTo, match.index) + replacement;
    copiedTo = pattern.lastIndex;
  }
  return result + text.slice(copiedTo);
}

function applyPatterns(text: string): ScrubResult {
  const categoriesFound = new Set<string>();
  let scrubbed = text;

  for (const piiPattern of PII_PATTERNS) {
    const { name, pattern, replacement, validate, retryInside } = piiPattern;
    // Reset regex state
    pattern.lastIndex = 0;

    if (retryInside) {
      const before = scrubbed;
      scrubbed = replaceWithRetry(scrubbed, piiPattern);
      if (scrubbed !== before) {
        categoriesFound.add(name);
      }
    } else if (validate) {
      scrubbed = scrubbed.replace(pattern, (match) => {
        if (!validate(match)) {
          return match;
        }
        categoriesFound.add(name);
        return replacement;
      });
    } else {
      const before = scrubbed;
      scrubbed = scrubbed.replace(pattern, replacement);
      if (scrubbed !== before) {
        categoriesFound.add(name);
      }
    }
  }

  return { text: scrubbed, piiCategoriesFound: [...categoriesFound] };
}

/**
 * Redact PII, first in the text as written, then with disguises undone. The
 * order matters: undoing a disguise can join a value to its neighbour
 * ("<b>123-45-6789</b><b>12</b>") so that it no longer matches. Text that
 * needed no undoing keeps its original form.
 */
export function scrubPii(text: string): ScrubResult {
  const asWritten = applyPatterns(text);
  const undisguised = applyPatterns(normalize(asWritten.text));

  return {
    text: undisguised.piiCategoriesFound.length > 0 ? undisguised.text : asWritten.text,
    piiCategoriesFound: [
      ...new Set([...asWritten.piiCategoriesFound, ...undisguised.piiCategoriesFound]),
    ],
  };
}

/**
 * Scrub an array of strings, collecting all PII categories found across all items.
 */
export function scrubPiiArray(texts: string[]): { texts: string[]; piiCategoriesFound: string[] } {
  const allCategories = new Set<string>();
  const scrubbed = texts.map((t) => {
    const result = scrubPii(t);
    for (const cat of result.piiCategoriesFound) allCategories.add(cat);
    return result.text;
  });
  return { texts: scrubbed, piiCategoriesFound: [...allCategories] };
}
