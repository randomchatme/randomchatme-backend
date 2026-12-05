// Minimal built-in content filter.
//
// Keep the real, larger word list PRIVATE: set it as the BANNED_WORDS
// environment variable on Render (comma-separated), not in this public
// repo. Publishing a full filter list here is just a guide to evading it.
const DEFAULT_WORDS = [
  'fuck', 'bitch', 'rape', 'nude', 'porn', 'sex chat', 'kill yourself',
  'suicide method', 'child porn', 'cp link',
];

const envWords = (process.env.BANNED_WORDS || '')
  .split(',')
  .map((w) => w.trim().toLowerCase())
  .filter(Boolean);

const WORDS = [...DEFAULT_WORDS, ...envWords];

const PHONE_RE = /\b\d{10}\b/;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[a-z]{2,}/i;
const URL_RE = /(https?:\/\/|www\.)\S+/i;
const SOCIAL_RE = /\b(insta(gram)?|snap(chat)?|whats?app|telegram|discord)\b/i;

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Builds a regex that still matches a word if one of its letters was swapped
// for a single censor symbol (e.g. "f*ck", "sh!t") or doubled up. It never
// treats a space as a gap — that would let it match across two unrelated
// words — so it is safe to run against the whole message, spaces and all.
const CENSOR_CHARS = '*#@$%_';
const patternCache = new Map();
function fuzzyPatternFor(word) {
  if (patternCache.has(word)) return patternCache.get(word);
  const letters = word.replace(/\s/g, '').split('');
  const pattern = letters
    .map((l) => `(?:${escapeRegex(l)}{1,2}|[${CENSOR_CHARS}])`)
    .join('');
  const re = new RegExp(pattern, 'i');
  patternCache.set(word, re);
  return re;
}

// Collapses exaggerated letter-repeats ("fuuuuuck" -> "fuck"), keeping spaces
// in place so later checks can't accidentally span two separate words.
function collapseRepeats(lower) {
  return lower.replace(/(.)\1{2,}/g, '$1$1');
}

// A single-word entry only counts on its own word boundaries, so "rape"
// doesn't flag "grapes" — a multi-word phrase still matches as a substring.
function wholeWordIncluded(text, w) {
  if (w.includes(' ')) return text.includes(w);
  return new RegExp(`\\b${escapeRegex(w)}\\b`, 'i').test(text);
}

function containsBannedWord(lower) {
  const collapsed = collapseRepeats(lower);
  const collapsedNoSpace = collapsed.replace(/\s+/g, ''); // lets "n u d e" match the plain word
  return WORDS.some((w) => {
    if (!w) return false;
    const bare = w.replace(/\s/g, '');
    if (wholeWordIncluded(lower, w) || collapsedNoSpace.includes(bare)) return true;
    if (bare.length < 4) return false; // too short to fuzz without false positives
    return fuzzyPatternFor(bare).test(collapsed);
  });
}

/**
 * Returns the message text if it passes the filter, or null if the
 * message should be blocked entirely (never relayed to the other side).
 */
function redact(text) {
  const lower = text.toLowerCase();
  if (containsBannedWord(lower)) return null;
  if (PHONE_RE.test(text)) return null;
  if (EMAIL_RE.test(text)) return null;
  if (URL_RE.test(text)) return null;
  if (SOCIAL_RE.test(lower)) return null;
  return text;
}

module.exports = { redact };
