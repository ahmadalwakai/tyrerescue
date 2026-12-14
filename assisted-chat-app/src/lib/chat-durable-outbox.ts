import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';
import { api, ApiError, getAdminToken, getApiBaseUrl, getApiContextRevision, getWorkspaceSourceApp } from './api';
import { getAdminSessionIdentity, getAdminSessionRevision } from '../hooks/useAdminSession';
import { createChatOutboxStore, type ChatOutboxItem, type OutboxAsset } from './chat-outbox-store';
import { uploadChatImageAttachment, uploadChatVoiceAttachment, type ChatLocalAsset } from './chat-attachments';

export interface ChatOutboxScope {
  key: string;
  isCurrent(): boolean;
  store: ReturnType<typeof createChatOutboxStore>;
}
type SendInput = Pick<ChatOutboxItem, 'clientMessageId' | 'conversationId' | 'messageType' | 'body'> & { asset?: ChatLocalAsset };
const sending = new Set<string>();
class MissingSavedChatAttachment extends Error {}
const listeners = new Set<() => void>();
export function isDurablyQueuedError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'chatOutboxSaved' in error && error.chatOutboxSaved === true);
}
export function subscribeChatOutbox(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function notifyChatOutbox(): void { for (const listener of listeners) listener(); }

/** No bearer secret is placed in keys, local files, or persisted records. */
export function captureChatOutboxScope(): ChatOutboxScope | null {
  const account = getAdminSessionIdentity();
  const token = getAdminToken();
  if (!account || !token) return null;
  const base = getApiBaseUrl();
  const source = getWorkspaceSourceApp();
  const revision = getApiContextRevision();
  const sessionRevision = getAdminSessionRevision();
  const key = `assistedChat.durableOutbox.v2.${encodeURIComponent(base)}.${encodeURIComponent(account.userId)}.${encodeURIComponent(account.deviceSessionId)}.${encodeURIComponent(source ?? '')}`;
  return {
    key,
    store: createChatOutboxStore(AsyncStorage, key),
    isCurrent: () => token === getAdminToken() && base === getApiBaseUrl() && source === getWorkspaceSourceApp()
      && revision === getApiContextRevision() && sessionRevision === getAdminSessionRevision()
      && account.userId === getAdminSessionIdentity()?.userId && account.deviceSessionId === getAdminSessionIdentity()?.deviceSessionId,
  };
}

async function keepAsset(id: string, asset: ChatLocalAsset): Promise<OutboxAsset> {
  if (Platform.OS === 'web') {
    if (asset.uri.startsWith('data:')) return { uri: asset.uri, fileName: asset.fileName, mimeType: asset.mimeType };
    const blob = asset.file ?? await (await fetch(asset.uri)).blob();
    const uri = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('The attachment could not be saved. Keep the conversation open and retry.'));
      reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('The attachment could not be saved.'));
      reader.readAsDataURL(blob);
    });
    return { uri, fileName: asset.fileName, mimeType: asset.mimeType };
  }
  const fs = await import('expo-file-system/legacy');
  if (!fs.documentDirectory) throw new Error('Chat attachment storage is unavailable. Retry before closing the conversation.');
  const directory = `${fs.documentDirectory}chat-outbox/`;
  const extension = /\.(jpg|jpeg|png|gif|webp|m4a|mp4|webm|wav)$/i.exec(asset.fileName ?? asset.uri)?.[1] ?? 'bin';
  const uri = `${directory}${id}.${extension}`;
  await fs.makeDirectoryAsync(directory, { intermediates: true });
  if (asset.uri !== uri && !(await fs.getInfoAsync(uri)).exists) await fs.copyAsync({ from: asset.uri, to: uri });
  return { uri, fileName: asset.fileName, mimeType: asset.mimeType };
}

async function removeAsset(item: ChatOutboxItem | undefined): Promise<void> {
  if (!item?.asset || Platform.OS === 'web') return;
  const fs = await import('expo-file-system/legacy');
  const prefix = fs.documentDirectory && `${fs.documentDirectory}chat-outbox/`;
  // Only this module's exact UUID file may be deleted; never a picker source.
  if (prefix && item.asset.uri.startsWith(`${prefix}${item.clientMessageId}.`))
    await fs.deleteAsync(item.asset.uri, { idempotent: true }).catch(() => undefined);
}

function retryable(error: unknown): boolean {
  if (error instanceof MissingSavedChatAttachment) return false;
  return !(error instanceof ApiError) || error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
}
function assertCurrent(scope: ChatOutboxScope, active?: () => boolean): void {
  if (!scope.isCurrent() || (active && !active())) throw new Error('Sending paused. Reopen this conversation to continue.');
}

/** Durably save before upload/send; an uncertain response always reuses the ID. */
export async function sendDurableChat<T>(scope: ChatOutboxScope, input: SendInput, active?: () => boolean, existingOnly = false, onQueued?: () => void): Promise<T> {
  const lock = `${scope.key}:${input.clientMessageId}`;
  if (sending.has(lock)) throw new Error('This saved message is already being sent.');
  sending.add(lock);
  let queued = false;
  try {
    assertCurrent(scope, active);
    const previous = (await scope.store.read()).items.find((item) => item.clientMessageId === input.clientMessageId);
    if (existingOnly && !previous) throw new Error('This saved message has already been sent or discarded.');
    if (previous && (previous.conversationId !== input.conversationId || previous.messageType !== input.messageType || previous.body !== input.body))
      throw new Error('The saved message does not match this send. Reopen the conversation.');
    const item = await scope.store.enqueue(previous ?? {
      ...input,
      ...(input.asset ? { asset: await keepAsset(input.clientMessageId, input.asset) } : {}),
      createdAt: new Date().toISOString(), status: 'waiting', error: null,
    });
    queued = true;
    onQueued?.();
    assertCurrent(scope, active);
    await scope.store.patch(item.clientMessageId, { status: 'sending', error: null });
    assertCurrent(scope, active);
    notifyChatOutbox();
    let attachment = item.attachment;
    if (!attachment && item.messageType !== 'text') {
      if (!item.asset) throw new MissingSavedChatAttachment('The saved attachment is unavailable. Discard it and select it again.');
      if (Platform.OS !== 'web') {
        const fs = await import('expo-file-system/legacy');
        if (!(await fs.getInfoAsync(item.asset.uri)).exists)
          throw new MissingSavedChatAttachment('The saved attachment is unavailable. Discard it and select it again.');
      }
      assertCurrent(scope, active);
      attachment = item.messageType === 'audio'
        ? await uploadChatVoiceAttachment(item.asset.uri)
        : await uploadChatImageAttachment(item.asset);
      // Saving the upload result prevents a second upload after an uncertain send.
      await scope.store.patch(item.clientMessageId, { attachment });
    }
    assertCurrent(scope, active);
    const sent = await api.post<T>(`/api/chat/conversations/${encodeURIComponent(item.conversationId)}/messages`, {
      body: item.body, messageType: item.messageType, clientMessageId: item.clientMessageId,
      ...(attachment ? { attachment } : {}),
    });
    const removed = await scope.store.remove(item.clientMessageId);
    await removeAsset(removed);
    return sent;
  } catch (error) {
    if (queued) {
      // A storage error here is surfaced too; saved work is never reported as discarded.
      await scope.store.patch(input.clientMessageId, {
        status: retryable(error) ? 'waiting' : 'failed',
        error: error instanceof Error ? error.message : 'Could not send this saved message.',
      });
      throw Object.assign(error instanceof Error ? error : new Error('Could not send this saved message.'), { chatOutboxSaved: true });
    }
    throw error;
  } finally {
    sending.delete(lock);
    notifyChatOutbox();
  }
}

export async function retryDurableChat<T>(scope: ChatOutboxScope, item: ChatOutboxItem): Promise<T> {
  return sendDurableChat<T>(scope, item, () => AppState.currentState === 'active', true);
}
export async function discardDurableChat(scope: ChatOutboxScope, id: string): Promise<void> {
  if (sending.has(`${scope.key}:${id}`)) throw new Error('Wait for this send to finish before discarding it.');
  const removed = await scope.store.remove(id);
  await removeAsset(removed);
  notifyChatOutbox();
}

/** One bounded pass; server auth and conversation permissions are checked on every send. */
export async function replayChatOutbox(scope: ChatOutboxScope): Promise<void> {
  if (!scope.isCurrent() || AppState.currentState !== 'active') return;
  const document = await scope.store.read();
  for (const item of document.items) {
    if (!scope.isCurrent() || AppState.currentState !== 'active') return;
    if (item.status === 'failed' || sending.has(`${scope.key}:${item.clientMessageId}`)) continue;
    try { await retryDurableChat(scope, item); } catch { /* State and error are preserved for the operator. */ }
  }
}
