// A coin's optional links, cleaned the same way in the browser (for instant feedback) and on the
// server (which is the one that decides). Both return '' for an empty field and throw on a bad one.

/** An https address, at most 200 characters. "example.com" becomes "https://example.com". */
export function normalizeWebsite(input: unknown): string {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  if (raw.length > 200 || /[\s"'<>`\\]/.test(raw)) throw new Error('Website must be a plain web address');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error('Website must be a web address like https://example.com');
  }
  if (url.protocol !== 'https:') throw new Error('Website must start with https://');
  if (url.username || url.password) throw new Error('Website must not contain a login');
  if (!/^([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(url.hostname)) throw new Error('Website must be a web address like https://example.com');
  const out = url.toString();
  if (out.length > 200) throw new Error('Website is too long');
  return out;
}

/** An X (Twitter) handle without the @. Accepts "@name", "name" or a link to the profile. */
export function normalizeTwitter(input: unknown): string {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const fromLink = raw.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:twitter|x)\.com\/@?([A-Za-z0-9_]{1,15})\/?(?:\?.*)?$/i);
  const handle = fromLink ? fromLink[1] : raw.replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new Error('Twitter must be a handle like @ingot or a link to the profile');
  return handle;
}

export const twitterUrl = (handle: string) => `https://x.com/${handle}`;
