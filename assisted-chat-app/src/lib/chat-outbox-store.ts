import type { ChatAttachmentUpload } from './chat-attachments';

export interface OutboxAsset { uri: string; fileName?: string | null; mimeType?: string | null }
export interface ChatOutboxItem {
  clientMessageId: string;
  conversationId: string;
  messageType: 'text' | 'image' | 'audio';
  body: string | null;
  asset?: OutboxAsset;
  attachment?: ChatAttachmentUpload;
  createdAt: string;
  status: 'waiting' | 'sending' | 'failed';
  error: string | null;
}
export interface ChatOutboxDocument { version: 1; drafts: Record<string, string>; items: ChatOutboxItem[] }
interface Storage { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> }
const MAX_ITEMS = 100;
const MAX_DRAFTS = 100;
const EMPTY = (): ChatOutboxDocument => ({ version: 1, drafts: {}, items: [] });
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));

/** Reject damaged records instead of silently replacing a recoverable queue. */
export function parseChatOutbox(raw: string | null): ChatOutboxDocument {
  if (raw === null) return EMPTY();
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('Saved chat messages could not be read. Retry; the saved data has been kept.'); }
  if (!record(data) || data.version !== 1 || !record(data.drafts) || !Array.isArray(data.items)
    || Object.keys(data.drafts).length > MAX_DRAFTS || data.items.length > MAX_ITEMS
    || Object.entries(data.drafts).some(([id, text]) => !id || typeof text !== 'string' || text.length > 5000)
    || data.items.some((item) => !record(item) || typeof item.clientMessageId !== 'string'
      || !/^[0-9a-f-]{36}$/i.test(item.clientMessageId) || typeof item.conversationId !== 'string' || !item.conversationId
      || !['text', 'image', 'audio'].includes(String(item.messageType))
      || !['waiting', 'sending', 'failed'].includes(String(item.status))
      || !(item.body === null || (typeof item.body === 'string' && item.body.length <= 5000))
      || typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt))
      || !(item.error === null || typeof item.error === 'string')
      || (item.asset !== undefined && (!record(item.asset) || typeof item.asset.uri !== 'string'))
      || (item.attachment !== undefined && (!record(item.attachment) || typeof item.attachment.url !== 'string'))
      || (item.messageType !== 'text' && item.asset === undefined && item.attachment === undefined))) {
    throw new Error('Saved chat messages could not be read. Retry; the saved data has been kept.');
  }
  return data as unknown as ChatOutboxDocument;
}

/** All instances share a writer fence, including both native chat surfaces. */
const writers = new Map<string, Promise<unknown>>();
export function createChatOutboxStore(storage: Storage, key: string) {
  const rawRead = async () => parseChatOutbox(await storage.getItem(key));
  const read = async () => { await writers.get(key); return rawRead(); };
  const change = <T>(update: (document: ChatOutboxDocument) => T): Promise<T> => {
    const pending = (writers.get(key) ?? Promise.resolve()).then(async () => {
      const document = await rawRead();
      const result = update(document);
      await storage.setItem(key, JSON.stringify(document));
      return result;
    });
    writers.set(key, pending.catch(() => undefined));
    return pending;
  };
  return {
    read,
    saveDraft: (conversationId: string, text: string) => change((document) => {
      if (!text) delete document.drafts[conversationId];
      else {
        if (text.length > 5000) throw new Error('Chat draft is too long.');
        if (!Object.hasOwn(document.drafts, conversationId) && Object.keys(document.drafts).length >= MAX_DRAFTS)
          throw new Error('Too many saved chat drafts. Clear an older draft first.');
        document.drafts[conversationId] = text;
      }
    }),
    enqueue: (item: ChatOutboxItem) => change((document) => {
      const saved = document.items.find((entry) => entry.clientMessageId === item.clientMessageId);
      if (saved) {
        if (saved.conversationId !== item.conversationId || saved.messageType !== item.messageType || saved.body !== item.body)
          throw new Error('The saved message does not match this send. Reopen the conversation.');
        return saved;
      }
      if (document.items.length >= MAX_ITEMS) throw new Error('The chat outbox is full. Send or discard an older message first.');
      document.items.push(item);
      if (item.messageType === 'text' && document.drafts[item.conversationId]?.trim() === item.body)
        delete document.drafts[item.conversationId];
      return item;
    }),
    patch: (id: string, changes: Partial<Pick<ChatOutboxItem, 'attachment' | 'status' | 'error'>>) => change((document) => {
      const item = document.items.find((entry) => entry.clientMessageId === id);
      if (!item) throw new Error('This saved message is no longer available.');
      Object.assign(item, changes);
      return item;
    }),
    remove: (id: string) => change((document) => {
      const item = document.items.find((entry) => entry.clientMessageId === id);
      document.items = document.items.filter((entry) => entry.clientMessageId !== id);
      return item;
    }),
  };
}
