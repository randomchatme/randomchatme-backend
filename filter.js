// Minimal built-in content filter.
//
// Keep the real, larger word list PRIVATE: set it as the BANNED_WORDS
// environment variable on Render (comma-separated), not in this public
// repo. Publishing a full filter list here is just a guide to evading it.
const DEFAULT_WORDS = [
  'fuck', 'bitch', 'rape', 'nude', 'porn', 'sex chat', 'kill yourself',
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

function containsBannedWord(lower) {
  return WORDS.some((w) => w && lower.includes(w));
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
