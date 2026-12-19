/**
 * Chat attachments must point at storage we control. Any other URL lets a
 * customer or driver make staff apps fetch an arbitrary host (tracking pixels,
 * and in older admin builds the admin bearer token was sent with the download).
 */

const CHAT_UPLOAD_PATH_PREFIXES = ['/api/chat/uploads/', '/uploads/chat-attachments/'];
const VERCEL_BLOB_HOST_SUFFIX = '.public.blob.vercel-storage.com';

export function isAllowedChatAttachmentUrl(
  rawUrl: string,
  requestOrigin: string,
  options: { production?: boolean } = {},
): boolean {
  // The text is stored and handed to the apps as sent. A backslash, space or
  // control character can make another URL parser read a different host
  // from the one checked here, so such text is refused outright.
  if (/[\\\s\u0000-\u001f\u007f]/.test(rawUrl)) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;

  // Vercel Blob public store (production upload target).
  if (url.protocol === 'https:' && url.hostname.endsWith(VERCEL_BLOB_HOST_SUFFIX)) return true;

  const isUploadPath = CHAT_UPLOAD_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
  if (!isUploadPath) return false;

  // Local-storage fallback served by this deployment.
  let origin: string | null = null;
  try {
    origin = new URL(requestOrigin).origin;
  } catch {
    origin = null;
  }
  if (origin && url.origin === origin) return true;

  // Dev fallback URLs are rewritten to the request origin when read back.
  const production = options.production ?? process.env.NODE_ENV === 'production';
  return !production;
}
