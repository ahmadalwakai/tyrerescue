import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useBookingOperations } from '@/hooks/useBookingOperations';
import { useNow } from '@/hooks/useNow';
import { AppButton, StatusBanner } from '@/components/ui';
import { colors, fontSize, radius } from '@/components/theme';

function waitingLabel(dueAt: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(dueAt) - now) / 1000));
  return seconds > 0 ? `Response due in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : 'Response overdue — awaiting an operator';
}

export function BookingOperationsCard({ refNumber, enabled = true }: { refNumber: string; enabled?: boolean }) {
  const { feed, loading, busy, error, refresh, update } = useBookingOperations(refNumber, enabled);
  const [showTransfer, setShowTransfer] = useState(false);
  const now = useNow(1000, enabled && Boolean(feed?.operation.responseDueAt));
  const operation = feed?.operation;
  const mine = Boolean(operation?.ownerUserId && operation.ownerUserId === feed?.currentUserId);
  const disabled = busy || loading;

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Operator responsibility</Text>
      {error ? <StatusBanner kind="err" message={error} /> : null}
      {!feed ? <Text style={styles.secondary}>{loading ? 'Loading responsibility…' : 'Responsibility unavailable.'}</Text> : (
        <>
          <Text style={styles.owner}>{operation?.ownerUserId ? `${operation.ownerName || 'Administrator'}${mine ? ' (you)' : ''}` : 'No operator has accepted this booking'}</Text>
          {!feed.canManage ? <Text style={styles.secondary}>This booking is not awaiting operational action.</Text> : (
            <>
              {operation?.responseDueAt && !operation.ownerUserId ? <Text style={styles.secondary}>{waitingLabel(operation.responseDueAt, now)}</Text> : null}
              {operation?.escalatedAt && !operation.ownerUserId ? <StatusBanner kind="warn" message="An escalation alert was sent to the admin team. This booking still needs an operator." /> : null}
              {operation?.ownerUserId ? <Text style={styles.secondary}>Taking responsibility is separate from assigning a driver.</Text> : <Text style={styles.secondary}>Accept this booking so the team knows who is following up.</Text>}
              <View style={styles.actions}>
                {!operation?.ownerUserId ? <AppButton label="I’m following up" disabled={disabled} loading={busy} onPress={() => { void update('claim'); }} fullWidth /> : null}
                {mine ? <>
                  <AppButton label={showTransfer ? 'Cancel transfer' : 'Transfer to another admin'} variant="secondary" disabled={disabled} onPress={() => setShowTransfer((value) => !value)} fullWidth />
                  <AppButton label="Release responsibility" variant="ghost" disabled={disabled} onPress={() => { void update('release'); setShowTransfer(false); }} fullWidth />
                </> : null}
                {mine && showTransfer ? <View style={styles.transfer}>
                  <Text style={styles.secondary}>Choose the administrator taking over:</Text>
                  {feed.admins.filter((admin) => admin.id !== feed.currentUserId).map((admin) => (
                    <AppButton key={admin.id} label={admin.name} variant="secondary" disabled={disabled} onPress={() => { void update('transfer', { ownerUserId: admin.id }); setShowTransfer(false); }} fullWidth />
                  ))}
                  {feed.admins.length < 2 ? <Text style={styles.secondary}>No other verified administrators are available.</Text> : null}
                </View> : null}
                {!operation?.ownerUserId ? <View style={styles.transfer}>
                  <Text style={styles.secondary}>Set response timer. Alert the team if still unclaimed:</Text>
                  <View style={styles.timerOptions}>
                    {[2, 5, 10].map((minutes) => <AppButton key={minutes} label={`${minutes} min`} variant="secondary" disabled={disabled} onPress={() => { void update('deadline', { responseMinutes: minutes }); }} />)}
                  </View>
                </View> : null}
              </View>
            </>
          )}
        </>
      )}
      <AppButton label="Refresh responsibility" variant="ghost" disabled={disabled} onPress={() => { void refresh(); }} />
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, padding: 14, gap: 10, marginVertical: 8 },
  title: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  owner: { color: colors.text, fontSize: fontSize.sm, fontWeight: '700' },
  secondary: { color: colors.muted, fontSize: fontSize.sm, lineHeight: 20 },
  actions: { gap: 8 },
  transfer: { gap: 8, marginTop: 4 },
  timerOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
