import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useCustomerAudience } from '@/hooks/useCustomerAudience';
import { colors, fontSize, radius, sectionTones, space } from './theme';

interface Props {
  enabled: boolean;
  projectId?: string | null;
  onManageCustomers: () => void;
  /** Shown as the last column of the strip. */
  workspaceLabel?: string;
  /** True when one workspace is picked, so the shared-data reminder is worth its line. */
  workspaceScoped?: boolean;
}

function checkedAt(value: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(value));
}

function reportDate(value: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${value}T00:00:00Z`));
}

function Detail({ label, value }: { label: string; value: number }) {
  return <View style={styles.detail}><Text style={styles.hint}>{label}</Text><Text style={styles.detailValue}>{value.toLocaleString('en-GB')}</Text></View>;
}

function Metric({ tone, label, children }: { tone: string; label: string; children: ReactNode }) {
  return (
    <>
      <View style={styles.metricLabelRow}>
        <View style={[styles.metricDot, { backgroundColor: tone }]} />
        <Text style={styles.metricLabel} numberOfLines={1}>{label}</Text>
      </View>
      {children}
    </>
  );
}

/**
 * The overview panel at the top of the home screen. Its head names the workspace the
 * numbers belong to and when they were checked; the body is registered customers and
 * new customers this week, each with one line of context; the foot opens customer
 * management and the breakdown. App Store downloads join as a third figure only once
 * Apple has reported a number: until then their status is in the breakdown, not a
 * blank on the panel.
 */
export function CustomerAudienceCard({ enabled, projectId, onManageCustomers, workspaceLabel, workspaceScoped }: Props) {
  const audience = useCustomerAudience(enabled, projectId);
  const [expanded, setExpanded] = useState(false);
  if (!enabled) return null;
  const customer = audience.customers;
  const download = audience.downloads;
  const apple = download.data;
  const stats = customer.data?.stats;
  const count = stats ? stats.customers.toLocaleString('en-GB') : customer.loading ? '…' : '—';
  const downloadReady = apple?.status === 'ready';
  const downloadCount = downloadReady && apple.firstTimeDownloads !== null ? apple.firstTimeDownloads.toLocaleString('en-GB') : download.loading ? '…' : '—';
  const downloadStale = Boolean(download.error || apple?.stale);
  const loading = customer.loading || (download.visible && download.loading);
  const showDownloads = download.visible && downloadReady && apple.firstTimeDownloads !== null;
  const newToday = stats ? stats.customersToday : null;

  return (
    <View style={styles.card} testID="customer-audience-card">
      <View style={styles.head}>
        {workspaceLabel ? (
          <View style={styles.headTitle} testID="current-workspace-banner" accessible
            accessibilityLabel={`Workspace: ${workspaceLabel}. Quotes, stock, garage and drivers are shared across workspaces.`}>
            <Text style={styles.eyebrow}>Workspace</Text>
            <Text style={styles.workspace} numberOfLines={1}>{workspaceLabel}</Text>
          </View>
        ) : <View style={styles.headTitle}><Text style={styles.workspace}>Overview</Text></View>}
        <View style={styles.headMeta}>
          {customer.data ? <Text style={styles.time} numberOfLines={1}>{customer.error ? 'Last available' : 'Checked'} {checkedAt(customer.data.checkedAt)}</Text> : null}
          <Pressable accessibilityRole="button" accessibilityLabel={loading ? 'Refreshing customer numbers' : 'Refresh customer numbers'} accessibilityState={{ disabled: loading, busy: loading }} disabled={loading} onPress={() => { void audience.refresh(); }} hitSlop={8} style={({ pressed }) => [styles.refresh, pressed && styles.pressed]} testID="customer-audience-refresh">
            <Text style={[styles.refreshLabel, loading && styles.refreshLabelBusy]}>{loading ? 'Refreshing…' : 'Refresh'}</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.metrics}>
        <View style={styles.metric}>
          <Metric tone={sectionTones.people} label={showDownloads ? 'Customers' : 'Registered customers'}>
            <Text style={[styles.value, !stats && styles.valueEmpty]} numberOfLines={1} testID="registered-customers-count" accessibilityLabel={stats ? `${stats.customers} registered customer accounts` : customer.loading ? 'Loading registered customers' : 'Registered customer count unavailable'}>{count}</Text>
            {customer.error ? <Text style={styles.warn} accessibilityRole="alert">{customer.error}</Text>
              : newToday === null ? <Text style={styles.note}>Customer accounts only</Text>
                : newToday > 0 ? <Text style={styles.note}><Text style={styles.up}>+{newToday.toLocaleString('en-GB')}</Text> today</Text>
                  : <Text style={styles.note}>None new today</Text>}
          </Metric>
        </View>
        {stats ? <>
          <View style={[styles.divider, showDownloads && styles.dividerTight]} />
          <View style={styles.metric}>
            <Metric tone={sectionTones.money} label={showDownloads ? 'New, 7 days' : 'New in the last 7 days'}>
              <Text style={styles.value} numberOfLines={1} testID="new-customers-week-count" accessibilityLabel={`${stats.customersLast7Days} customers registered in the last 7 days`}>{stats.customersLast7Days.toLocaleString('en-GB')}</Text>
              <Text style={styles.note} numberOfLines={1}>{stats.customersLast30Days.toLocaleString('en-GB')} in 30 days</Text>
            </Metric>
          </View>
        </> : null}
        {showDownloads ? <>
          <View style={[styles.divider, styles.dividerTight]} />
          <View style={styles.metric}>
            <Metric tone={sectionTones.insights} label="Downloads">
              <Text style={styles.value} numberOfLines={1} testID="app-store-downloads-count" accessibilityLabel={`${apple.firstTimeDownloads} first-time App Store downloads`}>{downloadCount}</Text>
              {downloadStale ? <Text style={styles.warn} numberOfLines={1}>Out of date</Text>
                : <Text style={styles.note} numberOfLines={1}>First-time</Text>}
            </Metric>
          </View>
        </> : null}
      </View>

      <View style={styles.foot}>
        <Pressable style={({ pressed }) => [styles.footButton, pressed && styles.pressed]} onPress={onManageCustomers}
          accessibilityRole="button" accessibilityLabel="Manage registered customers"
          accessibilityHint="Search customer accounts, view bookings, and edit contact details"
          testID="manage-registered-customers">
          <Text style={styles.footPrimary}>Manage customers ›</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }} accessibilityLabel={expanded ? 'Hide customer details' : 'Show customer details'} onPress={() => setExpanded((value) => !value)} style={({ pressed }) => [styles.footButton, pressed && styles.pressed]} testID="customer-audience-details">
          <Text style={styles.footSecondary}>{expanded ? 'Hide breakdown' : 'Breakdown'} {expanded ? '⌃' : '⌄'}</Text>
        </Pressable>
      </View>

      {expanded ? (
        <View style={styles.expanded}>
          {customer.error ? <Text style={styles.error} accessibilityRole="alert">{customer.error}</Text> : null}
          {stats ? <>
            <Detail label="Verified email" value={stats.verifiedCustomers} />
            <Detail label="Email not verified" value={stats.unverifiedCustomers} />
            <Detail label="Registered today" value={stats.customersToday} />
            <Detail label="Registered in last 7 days" value={stats.customersLast7Days} />
            <Detail label="Registered in last 30 days" value={stats.customersLast30Days} />
          </> : null}
          <Text style={styles.hint}>Counts update every minute while this screen is active. Customer totals exclude staff and anonymous visitors.</Text>
          {workspaceLabel && workspaceScoped ? <Text style={styles.hint}>Quotes, stock, garage and drivers are shared across workspaces.</Text> : null}
          {download.visible ? <>
            <Text style={styles.subhead}>First-time App Store downloads</Text>
            {apple?.status === 'ready' ? <>
              <Text style={styles.hint} testID="app-store-downloads-period">{apple.coverage === 'all_time' ? 'All time' : `Reported days: ${reportDate(apple.periodStart!)} – ${reportDate(apple.periodEnd!)}`}</Text>
              {apple.lastReportDate ? <Text style={styles.hint}>{downloadStale ? 'Last available report processed' : 'Report processed'} {reportDate(apple.lastReportDate)}</Text> : null}
            </> : <Text style={styles.hint}>{apple?.status === 'pending' ? 'Preparing Apple reports' : apple?.status === 'not_configured' ? 'App Store reporting not connected' : download.loading ? 'Checking Apple reports…' : 'Report unavailable'}</Text>}
            {download.error ? <Text style={styles.error} accessibilityRole="alert">{download.error}</Text> : apple?.message ? <Text style={downloadStale || apple.status !== 'ready' ? styles.error : styles.hint}>{apple.message}</Text> : null}
            {apple?.status === 'pending' ? <Text style={styles.hint}>Apple normally needs 24–48 hours to prepare the first report. The count will appear automatically when a report is available.</Text> : null}
            {!downloadStale && apple?.status === 'ready' ? <Text style={styles.hint}>Apple reports are delayed, not live.</Text> : null}
            <Text style={styles.hint}>Tyre Rescue on the App Store. Apple counts first-time downloads by Apple ID, not unique people. Updates and redownloads are excluded. Downloading the app does not mean the customer registered.</Text>
            {apple ? <Text style={styles.hint}>Apple checked {checkedAt(apple.checkedAt)} UK</Text> : null}
          </> : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: radius.lg, borderWidth: 1, borderColor: colors.borderSoft, backgroundColor: colors.card, paddingHorizontal: space.lg, paddingTop: space.md },
  pressed: { opacity: 0.6 },

  head: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: space.md },
  headTitle: { flexShrink: 1, minWidth: 0, gap: 1 },
  eyebrow: { color: colors.subtle, fontSize: 10, lineHeight: 14, fontWeight: '700', textTransform: 'uppercase' },
  workspace: { color: colors.text, fontSize: fontSize.md, lineHeight: 21, fontWeight: '800' },
  headMeta: { flexDirection: 'row', alignItems: 'center', gap: space.md, flexShrink: 0 },
  time: { color: colors.subtle, fontSize: 11, lineHeight: 16, fontVariant: ['tabular-nums'] },
  refresh: { minHeight: 28, justifyContent: 'center' },
  refreshLabel: { color: colors.accent, fontSize: fontSize.xs, fontWeight: '700' },
  refreshLabelBusy: { color: colors.subtle },

  metrics: { flexDirection: 'row', alignItems: 'stretch', marginTop: space.lg },
  metric: { flex: 1, minWidth: 0 },
  divider: { width: 1, backgroundColor: colors.borderSoft, marginHorizontal: space.lg },
  dividerTight: { marginHorizontal: space.md },
  metricLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  metricDot: { width: 6, height: 6, borderRadius: 3 },
  metricLabel: { flexShrink: 1, color: colors.muted, fontSize: fontSize.xs, lineHeight: 16, fontWeight: '600' },
  value: { color: colors.text, fontSize: 28, lineHeight: 36, fontWeight: '800', fontVariant: ['tabular-nums'], marginTop: 2 },
  valueEmpty: { color: colors.subtle },
  note: { color: colors.muted, fontSize: fontSize.xs, lineHeight: 17 },
  up: { color: colors.success, fontWeight: '700' },
  warn: { color: colors.warning, fontSize: fontSize.xs, lineHeight: 17, fontWeight: '600' },

  foot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: space.sm },
  footButton: { minHeight: 44, justifyContent: 'center' },
  footPrimary: { color: colors.text, fontSize: fontSize.sm, fontWeight: '700' },
  footSecondary: { color: colors.muted, fontSize: fontSize.xs, fontWeight: '700' },

  expanded: { borderTopWidth: 1, borderTopColor: colors.borderSoft, paddingTop: space.md, paddingBottom: space.lg, gap: space.xs },
  subhead: { color: colors.text, fontSize: fontSize.xs, fontWeight: '800', marginTop: space.sm },
  hint: { color: colors.muted, fontSize: fontSize.xs, lineHeight: 17 },
  error: { color: colors.warning, fontSize: fontSize.xs, lineHeight: 17 },
  detail: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md },
  detailValue: { color: colors.text, fontSize: fontSize.xs, fontWeight: '600', fontVariant: ['tabular-nums'] },
});
