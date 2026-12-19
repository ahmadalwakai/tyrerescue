import { describe, expect, it } from 'vitest';
import { isAllowedChatAttachmentUrl } from '@/lib/chat/attachment-url';

const ORIGIN = 'https://www.tyrerescue.uk';

describe('isAllowedChatAttachmentUrl', () => {
  it('accepts Vercel Blob public URLs', () => {
    expect(isAllowedChatAttachmentUrl('https://abc123.public.blob.vercel-storage.com/chat/x.jpg', ORIGIN, { production: true })).toBe(true);
  });

  it('accepts local upload paths on the request origin', () => {
    expect(isAllowedChatAttachmentUrl(`${ORIGIN}/api/chat/uploads/x.jpg`, ORIGIN, { production: true })).toBe(true);
    expect(isAllowedChatAttachmentUrl(`${ORIGIN}/uploads/chat-attachments/x.jpg`, ORIGIN, { production: true })).toBe(true);
  });

  it('rejects third-party hosts and look-alikes in production', () => {
    for (const url of [
      'https://attacker.example/x.jpg',
      'https://attacker.example/api/chat/uploads/x.jpg',
      'https://www.tyrerescue.uk.attacker.example/api/chat/uploads/x.jpg',
      'http://abc.public.blob.vercel-storage.com/x.jpg',
      'https://public.blob.vercel-storage.com.attacker.example/x.jpg',
      `${ORIGIN}/admin/secret`,
      'https://user:pass@abc.public.blob.vercel-storage.com/x.jpg',
      'javascript:alert(1)',
      'not a url',
    ]) {
      expect(isAllowedChatAttachmentUrl(url, ORIGIN, { production: true }), url).toBe(false);
    }
  });

  it('refuses text another parser could read as a different host', () => {
    for (const url of [
      'https://abc.public.blob.vercel-storage.com\\@attacker.example/x.jpg',
      'https://abc.public.blob.vercel-storage.com /x.jpg',
      ' https://abc.public.blob.vercel-storage.com/x.jpg',
      'https://abc.public.blob.vercel-storage.com/x.jpg\n',
      'https://abc.public.blob.vercel-storage.com/x\t.jpg',
    ]) {
      expect(isAllowedChatAttachmentUrl(url, ORIGIN, { production: true }), JSON.stringify(url)).toBe(false);
    }
    expect(isAllowedChatAttachmentUrl('https://abc.public.blob.vercel-storage.com/chat/x-1.jpg', ORIGIN, { production: true })).toBe(true);
  });

  it('allows the localhost dev fallback outside production only', () => {
    const devUrl = 'http://localhost:3002/api/chat/uploads/x.jpg';
    expect(isAllowedChatAttachmentUrl(devUrl, 'http://192.168.1.5:3002', { production: false })).toBe(true);
    expect(isAllowedChatAttachmentUrl(devUrl, ORIGIN, { production: true })).toBe(false);
  });
});
