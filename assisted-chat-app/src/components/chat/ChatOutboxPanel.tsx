import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { ChatOutboxItem } from '@/lib/chat-outbox-store';
import { AppButton, StatusBanner } from '../ui';
import { colors, radius, space } from '../theme';

interface Props {
  items: ChatOutboxItem[];
  error: string | null;
  disabled: boolean;
  retry: (item: ChatOutboxItem) => Promise<unknown>;
  discard: (id: string) => Promise<void>;
  reload: () => Promise<void>;
}
export function ChatOutboxPanel({ items, error, disabled, retry, discard, reload }: Props) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (id: string, action: () => Promise<unknown>) => {
    setBusy(id); setActionError(null);
    try { await action(); } catch (reason) { setActionError(reason instanceof Error ? reason.message : 'Could not update the saved message.'); }
    finally { setBusy(null); }
  };
  if (!items.length && !error && !actionError) return null;
  return <View style={styles.panel}>
    {error || actionError ? <StatusBanner kind="err" message={error || actionError || ''} /> : null}
    {error ? <AppButton label="Retry saved messages" variant="secondary" onPress={() => { void reload(); }} /> : null}
    {items.map((item) => <View key={item.clientMessageId} style={styles.item}>
      <Text numberOfLines={3} style={styles.body}>{item.body ?? (item.messageType === 'image' ? 'Photo ready to send' : 'Voice message ready to send')}</Text>
      <Text accessibilityLiveRegion="polite" style={styles.status}>{item.status === 'sending' ? 'Sending…' : item.status === 'failed' ? 'Not sent · Review and retry' : 'Waiting for connection · Saved on this phone'}</Text>
      {item.error ? <Text numberOfLines={2} style={styles.status}>{item.error}</Text> : null}
      {item.status !== 'sending' ? <View style={styles.actions}>
        <AppButton label="Retry saved message" variant="secondary" disabled={disabled || busy !== null} loading={busy === item.clientMessageId}
          onPress={() => { void act(item.clientMessageId, () => retry(item)); }} />
        <AppButton label="Discard saved message" variant="secondary" disabled={busy !== null}
          onPress={() => { void act(item.clientMessageId, () => discard(item.clientMessageId)); }} />
      </View> : null}
    </View>)}
  </View>;
}
const styles = StyleSheet.create({
  panel: { gap: space.sm, padding: space.sm },
  item: { alignSelf: 'flex-end', maxWidth: '96%', borderWidth: 1, borderColor: colors.accent, borderRadius: radius.md, padding: space.sm, gap: space.xs },
  body: { color: colors.text, fontSize: 14 },
  status: { color: colors.muted, fontSize: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
});
