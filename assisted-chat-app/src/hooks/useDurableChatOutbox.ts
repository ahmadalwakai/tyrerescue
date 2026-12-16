import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { captureChatOutboxScope, discardDurableChat, isDurablyQueuedError, notifyChatOutbox, replayChatOutbox, retryDurableChat, sendDurableChat, subscribeChatOutbox } from '@/lib/chat-durable-outbox';
import type { ChatOutboxDocument, ChatOutboxItem } from '@/lib/chat-outbox-store';

const EMPTY: ChatOutboxDocument = { version: 1, drafts: {}, items: [] };
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Saved chat messages could not be accessed. Retry before closing the conversation.';

/** Mount once in the operator screen, even before the first chat is opened. */
export function useChatOutboxWorker(scopeKey: string): void {
  useEffect(() => {
    const scope = captureChatOutboxScope();
    if (!scope) return;
    let disposed = false;
    let busy = false;
    const tick = async () => {
      if (disposed || busy || !scope.isCurrent() || AppState.currentState !== 'active') return;
      busy = true;
      try { await replayChatOutbox(scope); } catch { /* The chat panel displays preserved storage errors. */ }
      finally { busy = false; }
    };
    // A foreground timer detects reconnection without depending on a background task.
    const timer = setInterval(() => { void tick(); }, 15_000);
    const listener = AppState.addEventListener('change', (state) => { if (state === 'active') void tick(); });
    const online = () => { void tick(); };
    if (Platform.OS === 'web' && typeof window !== 'undefined') window.addEventListener('online', online);
    void tick();
    return () => {
      disposed = true;
      clearInterval(timer);
      listener.remove();
      if (Platform.OS === 'web' && typeof window !== 'undefined') window.removeEventListener('online', online);
    };
  }, [scopeKey]);
}

export function useDurableChatOutbox(conversationId: string | null, scopeKey: string, restoreDraft: (text: string) => void) {
  const scope = useMemo(() => captureChatOutboxScope(), [scopeKey]);
  const identity = `${scope?.key ?? ''}:${conversationId ?? ''}`;
  const [snapshot, setSnapshot] = useState({ identity, document: EMPTY, ready: false, error: null as string | null });
  const edits = useRef(0);
  const current = useRef(identity);
  useLayoutEffect(() => { current.current = identity; }, [identity]);

  const reload = useCallback(async () => {
    if (!scope || !scope.isCurrent()) return;
    try {
      const document = await scope.store.read();
      if (current.current === identity && scope.isCurrent()) setSnapshot({ identity, document, ready: true, error: null });
    } catch (error) {
      if (current.current === identity && scope.isCurrent()) setSnapshot((previous) => ({ ...previous, identity, ready: false, error: errorText(error) }));
    }
  }, [identity, scope]);

  useEffect(() => {
    let active = true;
    const editAtStart = edits.current;
    if (!scope || !conversationId) return;
    void scope.store.read().then((document) => {
      if (!active || current.current !== identity || !scope.isCurrent()) return;
      if (edits.current === editAtStart) restoreDraft(document.drafts[conversationId] ?? '');
      setSnapshot({ identity, document, ready: true, error: null });
    }).catch((error) => {
      if (active && current.current === identity && scope.isCurrent()) setSnapshot({ identity, document: EMPTY, ready: false, error: errorText(error) });
    });
    const unsubscribe = subscribeChatOutbox(() => { void reload(); });
    return () => { active = false; unsubscribe(); };
  }, [conversationId, identity, reload, restoreDraft, scope]);

  const saveDraft = useCallback((text: string): void => {
    edits.current += 1;
    if (!scope || !conversationId) return;
    void scope.store.saveDraft(conversationId, text).then(() => notifyChatOutbox()).catch((error) => {
      if (current.current === identity && scope.isCurrent()) setSnapshot((previous) => ({ ...previous, identity, error: errorText(error) }));
    });
  }, [conversationId, identity, scope]);

  const send = useCallback(async <T,>(input: Parameters<typeof sendDurableChat<T>>[1], active: () => boolean): Promise<T> => {
    if (!scope) throw new Error('Your administrator session is not ready. Reopen this conversation.');
    return sendDurableChat<T>(scope, input, active, false, () => {
      if (input.messageType === 'text' && current.current === identity && active()) restoreDraft('');
    });
  }, [identity, restoreDraft, scope]);
  const keepDraft = useCallback(async (text: string): Promise<void> => {
    if (!scope || !conversationId || !scope.isCurrent()) throw new Error('Your administrator session changed. Reopen this conversation.');
    await scope.store.saveDraft(conversationId, text);
    notifyChatOutbox();
  }, [conversationId, scope]);
  const retry = useCallback(async <T,>(item: ChatOutboxItem): Promise<T> => {
    if (!scope || !scope.isCurrent()) throw new Error('Your administrator session changed. Reopen this conversation.');
    return retryDurableChat<T>(scope, item);
  }, [scope]);
  const discard = useCallback(async (id: string): Promise<void> => {
    if (!scope || !scope.isCurrent()) throw new Error('Your administrator session changed. Reopen this conversation.');
    await discardDurableChat(scope, id);
  }, [scope]);
  return {
    ready: snapshot.identity === identity && snapshot.ready,
    items: snapshot.identity === identity ? snapshot.document.items.filter((item) => item.conversationId === conversationId) : [],
    error: snapshot.identity === identity ? snapshot.error : null,
    saveDraft, keepDraft, send, retry, discard, reload, isSavedError: isDurablyQueuedError,
  };
}
