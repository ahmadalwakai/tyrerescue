import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, AppState, Image, Linking, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View,
  type ImageURISource, type NativeScrollEvent, type NativeSyntheticEvent,
} from 'react-native';
import { api, ApiError, getAdminToken, getApiBaseUrl, getApiContextRevision } from '@/lib/api';
import { formatLineNumber } from '@/lib/phone-line-presentation';
import {
  WHATSAPP_INBOX_PATH, WHATSAPP_LINE_NUMBER, WHATSAPP_MAX_TEXT, canReplyNow, formatWhatsAppContact, mergeWhatsAppMessages,
  normalizeWhatsAppInbox, normalizeWhatsAppSent, normalizeWhatsAppThread, replyWindowLabel, whatsAppContactName, whatsAppMapsUrl,
  whatsAppMediaNote, whatsAppPreview, whatsAppStatusLabel, whatsAppThreadPath, whatsAppTime,
  type WhatsAppConversation, type WhatsAppInbox, type WhatsAppMessage, type WhatsAppThread,
} from '@/lib/whatsapp-presentation';
import { AdminModalHeader, AdminModalShell } from './layout/AdminModalShell';
import { AppIcon } from './icons/AppIcon';
import { AppButton } from './ui';
import { colors, fontSize, radius, space } from './theme';

const REFRESH_MS = 15_000;
const WHATSAPP_GREEN = '#25D366';

interface Props {
  visible: boolean;
  /** Opens straight on this customer's chat (E.164 digits), e.g. from a push. */
  initialContact?: string | null;
  /** Changes each time a push asks for initialContact, so the same customer opens again. */
  openRequest?: number;
  onClose: () => void;
}

type LoadMode = 'load' | 'refresh' | 'quiet';

function loadErrorText(err: unknown, fallback: string): string {
  const status = err instanceof ApiError ? err.status : 0;
  const message = err instanceof Error ? err.message : '';
  return status === 503 || /not set up/i.test(message) ? 'WhatsApp is not switched on on the website yet.' : fallback;
}

/** A WhatsApp photo kept on our server. Only our own API gets the admin token, as with the voicemail player. */
function mediaSource(path: string): ImageURISource {
  const token = getAdminToken();
  return { uri: `${getApiBaseUrl()}${path}`, headers: token ? { Authorization: `Bearer ${token}` } : undefined };
}

/**
 * WhatsApp on our line 0131 287 7618 (owner, 18 Dec 2026): customers' messages,
 * newest chat first, and staff replies within WhatsApp's 24-hour window.
 */
export function WhatsAppModal({ visible, initialContact = null, openRequest = 0, onClose: close }: Props) {
  const [inbox, setInbox] = useState<WhatsAppInbox | null>(null);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxRefreshing, setInboxRefreshing] = useState(false);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(initialContact);
  const [thread, setThread] = useState<WhatsAppThread | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadRefreshing, setThreadRefreshing] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  // Each customer keeps their own unsent words.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [outgoing, setOutgoing] = useState<{ contact: string; message: WhatsAppMessage } | null>(null);
  const [sendError, setSendError] = useState<{ contact: string; text: string } | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const inboxRequestRef = useRef(0);
  const threadRequestRef = useRef(0);
  const selectedRef = useRef<string | null>(selected);
  const scrollRef = useRef<ScrollView>(null);
  const followRef = useRef(true);
  const contentHeightRef = useRef(0);

  // Every opening starts on the list, or on the customer a push asked for.
  const opening = `${visible}:${initialContact ?? ''}:${openRequest}`;
  const [lastOpening, setLastOpening] = useState(opening);
  if (lastOpening !== opening) {
    setLastOpening(opening);
    if (visible) {
      setSelected(initialContact);
      setPhoto(null);
    }
  }

  // A newly opened chat starts at its newest message.
  useEffect(() => {
    selectedRef.current = selected;
    followRef.current = true;
    contentHeightRef.current = 0;
  }, [selected]);

  const loadInbox = useCallback(async (mode: LoadMode = 'load') => {
    const request = ++inboxRequestRef.current;
    const revision = getApiContextRevision();
    if (mode === 'load') setInboxLoading(true);
    if (mode === 'refresh') setInboxRefreshing(true);
    try {
      const raw = await api.get<unknown>(WHATSAPP_INBOX_PATH);
      if (request !== inboxRequestRef.current || revision !== getApiContextRevision()) return;
      setInbox(normalizeWhatsAppInbox(raw));
      setInboxError(null);
    } catch (err) {
      if (request !== inboxRequestRef.current || revision !== getApiContextRevision()) return;
      setInboxError(err instanceof ApiError && err.status === 404
        ? 'WhatsApp is not switched on on the website yet.'
        : loadErrorText(err, 'WhatsApp messages could not load. Pull down to try again.'));
    } finally {
      if (request === inboxRequestRef.current) {
        setInboxLoading(false);
        setInboxRefreshing(false);
      }
    }
  }, []);

  // Opening a chat also marks the customer's messages read on the website.
  const loadThread = useCallback(async (contact: string, mode: LoadMode = 'load') => {
    const request = ++threadRequestRef.current;
    const revision = getApiContextRevision();
    if (mode === 'load') {
      // Another chat's error does not carry over to this one.
      setThreadError(null);
      setThreadLoading(true);
    }
    if (mode === 'refresh') setThreadRefreshing(true);
    try {
      const raw = await api.get<unknown>(whatsAppThreadPath(contact));
      if (request !== threadRequestRef.current || revision !== getApiContextRevision()) return;
      const next = normalizeWhatsAppThread(raw, contact);
      if (!next) throw new Error('The chat came back empty.');
      // Kept under the number it was opened with; a reply that landed meanwhile stays.
      setThread((current) => (current && current.contact === contact
        ? { ...next, contact, messages: mergeWhatsAppMessages(current.messages, next.messages) }
        : { ...next, contact }));
      setThreadError(null);
    } catch (err) {
      if (request !== threadRequestRef.current || revision !== getApiContextRevision()) return;
      setThreadError(loadErrorText(err, 'This chat could not load. Pull down to try again.'));
    } finally {
      if (request === threadRequestRef.current) {
        setThreadLoading(false);
        setThreadRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!visible) return undefined;
    const refresh = (mode: LoadMode) => {
      if (selected) void loadThread(selected, mode);
      else void loadInbox(mode);
    };
    refresh('load');
    const timer = setInterval(() => { if (AppState.currentState === 'active') refresh('quiet'); }, REFRESH_MS);
    const appState = AppState.addEventListener('change', (next) => { if (next === 'active') refresh('quiet'); });
    return () => {
      clearInterval(timer);
      appState.remove();
    };
  }, [visible, selected, loadInbox, loadThread]);

  const openChat = (chat: WhatsAppConversation) => {
    // Its messages are read once the chat opens; the list says so at once.
    setInbox((current) => current && {
      ...current,
      unread: Math.max(0, current.unread - chat.unread),
      conversations: current.conversations.map((item) => (item.contact === chat.contact ? { ...item, unread: 0 } : item)),
    });
    setSelected(chat.contact);
  };

  const onClose = () => {
    setPhoto(null);
    close();
  };

  const handleRequestClose = () => {
    if (photo) setPhoto(null);
    else if (selected) setSelected(null);
    else onClose();
  };

  const send = async () => {
    const contact = selected;
    if (!contact || outgoing || !thread || thread.contact !== contact || !canReplyNow(thread)) return;
    const body = (drafts[contact] ?? '').trim();
    if (!body) return;
    if (body.length > WHATSAPP_MAX_TEXT) {
      setSendError({ contact, text: `A WhatsApp message can be up to ${WHATSAPP_MAX_TEXT} characters.` });
      return;
    }
    const revision = getApiContextRevision();
    setSendError(null);
    setOutgoing({
      contact,
      message: {
        id: `sending:${Date.now()}`, direction: 'outbound', kind: 'text', text: body, location: null, mediaPath: null,
        status: 'submitted', error: null, sentBy: null, at: new Date().toISOString(),
      },
    });
    setDrafts((current) => ({ ...current, [contact]: '' }));
    followRef.current = true;
    try {
      const sent = normalizeWhatsAppSent(await api.post<unknown>(whatsAppThreadPath(contact), { text: body }));
      if (revision !== getApiContextRevision()) return;
      if (sent) {
        setThread((current) => (current && current.contact === contact
          ? { ...current, messages: mergeWhatsAppMessages(current.messages, [sent]) } : current));
      } else if (selectedRef.current === contact) {
        void loadThread(contact, 'quiet');
      }
    } catch (err) {
      if (revision !== getApiContextRevision()) return;
      // The words go back in the box, ahead of anything typed since, so nothing is lost.
      setDrafts((current) => ({ ...current, [contact]: current[contact]?.trim() ? `${body}\n${current[contact]}` : body }));
      setSendError({ contact, text: err instanceof Error && err.message ? err.message : 'The message did not send. Try again.' });
      // 409: the 24-hour window closed; fetch the chat so the box says so.
      if (err instanceof ApiError && err.status === 409 && selectedRef.current === contact) void loadThread(contact, 'quiet');
    } finally {
      setOutgoing(null);
    }
  };

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    followRef.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 80;
  };
  const onContentSizeChange = (_width: number, height: number) => {
    const first = contentHeightRef.current === 0;
    contentHeightRef.current = height;
    if (followRef.current) scrollRef.current?.scrollToEnd({ animated: !first });
  };
  // The keyboard makes the list shorter: keep the newest message in view.
  const onMessagesLayout = () => {
    if (followRef.current) scrollRef.current?.scrollToEnd({ animated: false });
  };

  const lineNumber = formatLineNumber(inbox?.number ?? WHATSAPP_LINE_NUMBER);
  const unread = inbox?.unread ?? 0;
  const subtitle = `Our WhatsApp ${lineNumber}${unread > 0 ? ` · ${unread} unread` : ''}`;
  const shownThread = thread && thread.contact === selected ? thread : null;
  const listed = selected ? inbox?.conversations.find((chat) => chat.contact === selected) ?? null : null;
  const who = shownThread ?? listed;
  const replyOpen = Boolean(shownThread && canReplyNow(shownThread));
  const sending = Boolean(outgoing);
  const draft = selected ? drafts[selected] ?? '' : '';
  const shownSendError = sendError && sendError.contact === selected ? sendError.text : null;
  const pending = outgoing && outgoing.contact === selected ? outgoing.message : null;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={handleRequestClose}>
      <AdminModalShell>
        <AdminModalHeader area="people" title="WhatsApp" subtitle={subtitle} onClose={onClose} />
        {selected ? (
          <View style={s.thread} testID="whatsapp-thread">
            <View style={s.threadBar}>
              <Pressable onPress={() => setSelected(null)} accessibilityRole="button" accessibilityLabel="Back to all chats" hitSlop={8}
                style={({ pressed }) => [s.back, pressed && s.pressed]}>
                <AppIcon name="chevron-left" size={13} color={colors.accent} />
                <Text style={s.backText}>Chats</Text>
              </Pressable>
              <View style={s.threadWho}>
                <Text style={s.threadName} numberOfLines={1}>{who ? whatsAppContactName(who) : formatWhatsAppContact(selected)}</Text>
                {who?.name ? <Text style={s.threadNumber} numberOfLines={1} selectable>{formatWhatsAppContact(selected)}</Text> : null}
              </View>
            </View>
            <ScrollView ref={scrollRef} style={s.messages} contentContainerStyle={s.messagesContent}
              keyboardShouldPersistTaps="handled" scrollEventThrottle={100} onScroll={onScroll}
              onContentSizeChange={onContentSizeChange} onLayout={onMessagesLayout}
              refreshControl={<RefreshControl refreshing={threadRefreshing} onRefresh={() => { void loadThread(selected, 'refresh'); }} tintColor={colors.accent} />}>
              {threadLoading && !shownThread ? <ActivityIndicator color={colors.accent} style={s.spinner} /> : null}
              {threadError ? <Text style={s.error}>{threadError}</Text> : null}
              {shownThread && shownThread.messages.length === 0 && !pending && !threadError ? (
                <Text style={s.note}>No messages in this chat yet.</Text>
              ) : null}
              {shownThread?.messages.map((message) => (
                <WhatsAppBubble key={message.id} message={message} onOpenPhoto={setPhoto} />
              ))}
              {pending ? <WhatsAppBubble message={pending} sending onOpenPhoto={setPhoto} /> : null}
            </ScrollView>
            <View style={s.composer}>
              {shownSendError ? <Text style={s.error} accessibilityLiveRegion="polite">{shownSendError}</Text> : null}
              {shownThread && !replyOpen ? (
                <Text style={s.windowClosed} accessibilityLiveRegion="polite">{replyWindowLabel(shownThread)}</Text>
              ) : (
                <>
                  <TextInput value={draft} multiline maxLength={WHATSAPP_MAX_TEXT} editable={Boolean(shownThread)}
                    onChangeText={(value) => {
                      setDrafts((current) => ({ ...current, [selected]: value }));
                      if (shownSendError) setSendError(null);
                    }}
                    placeholder="Write a reply" placeholderTextColor={colors.subtle} style={s.input}
                    accessibilityLabel="Reply on WhatsApp" />
                  <View style={s.composerRow}>
                    <Text style={s.windowOpen} numberOfLines={2}>{shownThread ? replyWindowLabel(shownThread) : ''}</Text>
                    <AppButton label="Send" loading={sending} disabled={!shownThread || !replyOpen || sending || !draft.trim()}
                      onPress={() => { void send(); }} style={s.sendButton} testID="whatsapp-send" />
                  </View>
                </>
              )}
            </View>
          </View>
        ) : (
          <ScrollView contentContainerStyle={s.content}
            refreshControl={<RefreshControl refreshing={inboxRefreshing} onRefresh={() => { void loadInbox('refresh'); }} tintColor={colors.accent} />}>
            {inboxLoading && !inbox ? <ActivityIndicator color={colors.accent} style={s.spinner} /> : null}
            {inboxError ? <Text style={s.error}>{inboxError}</Text> : null}
            {inbox && inbox.conversations.length === 0 && !inboxError ? (
              <Text style={s.note}>No WhatsApp messages yet. Customers can write to {lineNumber} on WhatsApp.</Text>
            ) : null}
            <View>
              {inbox?.conversations.map((chat) => (
                <WhatsAppChatRow key={chat.contact} chat={chat} onPress={() => openChat(chat)} />
              ))}
            </View>
          </ScrollView>
        )}
        {photo ? <WhatsAppPhotoPreview path={photo} onClose={() => setPhoto(null)} /> : null}
      </AdminModalShell>
    </Modal>
  );
}

/** A photo over the whole screen; pinch to zoom, e.g. to read the size on a tyre's sidewall. */
function WhatsAppPhotoPreview({ path, onClose }: { path: string; onClose: () => void }) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  return (
    <View style={s.preview} accessibilityViewIsModal>
      <ScrollView style={s.previewZoom} maximumZoomScale={4} minimumZoomScale={1} centerContent bouncesZoom
        showsHorizontalScrollIndicator={false} showsVerticalScrollIndicator={false}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          setSize((current) => (current && current.width === width && current.height === height ? current : { width, height }));
        }}>
        {size ? <Image source={mediaSource(path)} style={size} resizeMode="contain" accessibilityLabel="Photo from the customer" /> : null}
      </ScrollView>
      <AppButton label="Close photo" variant="secondary" onPress={onClose} />
    </View>
  );
}

/** One chat in the list: who, their last message, when, and how many are unread. */
function WhatsAppChatRow({ chat, onPress }: { chat: WhatsAppConversation; onPress: () => void }) {
  const unread = chat.unread > 0;
  const name = whatsAppContactName(chat);
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={`${name}${unread ? `, ${chat.unread} unread` : ''}`}
      testID="whatsapp-chat" style={({ pressed }) => [s.row, pressed && s.pressed]}>
      <View style={s.avatar}>
        <AppIcon name="whatsapp" size={20} color={WHATSAPP_GREEN} />
      </View>
      <View style={s.rowCopy}>
        <View style={s.rowTop}>
          <Text style={[s.rowName, unread && s.rowNameUnread]} numberOfLines={1}>{name}</Text>
          <Text style={[s.rowTime, unread && s.rowTimeUnread]}>{whatsAppTime(chat.lastAt)}</Text>
        </View>
        {chat.name ? <Text style={s.rowNumber} numberOfLines={1}>{formatWhatsAppContact(chat.contact)}</Text> : null}
        <View style={s.rowBottom}>
          <Text style={[s.rowPreview, unread && s.rowPreviewUnread]} numberOfLines={2}>{whatsAppPreview(chat)}</Text>
          {unread ? (
            <View style={s.badge}>
              <Text style={s.badgeText}>{chat.unread > 99 ? '99+' : chat.unread}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

/** One message: the customer's on the left, ours on the right in the app's orange, with when and how it went. */
function WhatsAppBubble({ message, sending = false, onOpenPhoto }: { message: WhatsAppMessage; sending?: boolean; onOpenPhoto: (path: string) => void }) {
  const mine = message.direction === 'outbound';
  const status = sending ? { text: 'Sending…', failed: false } : whatsAppStatusLabel(message);
  const meta = [mine ? message.sentBy : null, whatsAppTime(message.at), status?.text].filter(Boolean).join(' · ');
  return (
    <View style={[s.messageRow, mine ? s.messageRowMine : s.messageRowTheirs]} testID={mine ? 'whatsapp-message-out' : 'whatsapp-message-in'}>
      <View style={[s.bubble, mine ? s.bubbleMine : s.bubbleTheirs, status?.failed && s.bubbleFailed, sending && s.bubbleSending]}>
        <WhatsAppMessageBody message={message} mine={mine} onOpenPhoto={onOpenPhoto} />
        <Text style={[s.meta, mine ? s.metaMine : s.metaTheirs, status?.failed && s.metaFailed]}
          accessibilityLiveRegion={sending ? 'polite' : 'none'}>
          {meta}
        </Text>
      </View>
    </View>
  );
}

function WhatsAppMessageBody({ message, mine, onOpenPhoto }: { message: WhatsAppMessage; mine: boolean; onOpenPhoto: (path: string) => void }) {
  const body = [s.body, mine ? s.bodyMine : s.bodyTheirs];
  const caption = message.text ? <Text style={body} selectable>{message.text}</Text> : null;
  if (message.kind === 'text') return <Text style={body} selectable>{message.text ?? ''}</Text>;
  if (message.kind === 'image' && message.mediaPath) {
    return (
      <>
        <WhatsAppPhoto path={message.mediaPath} onOpen={onOpenPhoto} />
        {caption}
      </>
    );
  }
  if (message.kind === 'location' && message.location) {
    const place = message.location;
    const detail = [place.name, place.address].filter(Boolean).join(', ');
    return (
      <Pressable onPress={() => { void Linking.openURL(whatsAppMapsUrl(place)).catch(() => undefined); }}
        accessibilityRole="link" accessibilityLabel={`Location${detail ? `, ${detail}` : ''}. Open in Maps`}
        style={({ pressed }) => [s.place, pressed && s.pressed]}>
        <AppIcon name="map-marker" size={20} color={mine ? colors.accentText : colors.accent} />
        <View style={s.placeCopy}>
          <Text style={[body, s.placeTitle]}>Location</Text>
          {detail ? <Text style={[s.placeDetail, mine ? s.bodyMine : s.bodyTheirs]} numberOfLines={3}>{detail}</Text> : null}
          <Text style={[s.placeHint, mine ? s.metaMine : s.placeHintTheirs]}>Open in Maps</Text>
        </View>
      </Pressable>
    );
  }
  return (
    <>
      <Text style={[body, s.mediaNote]}>{whatsAppMediaNote(message.kind)}</Text>
      {caption}
    </>
  );
}

function WhatsAppPhoto({ path, onOpen }: { path: string; onOpen: (path: string) => void }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Text style={[s.body, s.bodyTheirs, s.mediaNote]}>The photo could not load (open on the website)</Text>;
  return (
    <Pressable onPress={() => onOpen(path)} accessibilityRole="imagebutton" accessibilityLabel="Open photo"
      style={({ pressed }) => [s.photo, pressed && s.pressed]}>
      <Image source={mediaSource(path)} style={s.photoImage} resizeMode="cover" onError={() => setFailed(true)} />
    </Pressable>
  );
}

const s = StyleSheet.create({
  content: { padding: space.lg, gap: space.md, paddingBottom: space.xxl },
  spinner: { marginTop: space.lg },
  error: { color: colors.danger, fontSize: fontSize.sm },
  note: { color: colors.muted, fontSize: fontSize.sm },
  row: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: colors.borderSoft,
  },
  avatar: {
    width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(37,211,102,0.14)',
  },
  rowCopy: { flex: 1, minWidth: 0 },
  rowTop: { flexDirection: 'row', alignItems: 'baseline', gap: space.sm },
  rowName: { flex: 1, color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  rowNameUnread: { fontWeight: '900' },
  rowTime: { color: '#8C909A', fontSize: 12.5, fontWeight: '600' },
  rowTimeUnread: { color: colors.accent },
  rowNumber: { color: '#8C909A', fontSize: 12.5, fontWeight: '600', marginTop: 1 },
  rowBottom: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginTop: 3 },
  rowPreview: { flex: 1, color: colors.muted, fontSize: fontSize.sm },
  rowPreviewUnread: { color: colors.text, fontWeight: '700' },
  badge: {
    minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 6,
    alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accent,
  },
  badgeText: { color: colors.accentText, fontSize: 12, fontWeight: '900' },
  thread: { flex: 1, minHeight: 0 },
  threadBar: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm,
    borderBottomWidth: 1, borderBottomColor: colors.borderSoft,
  },
  back: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingRight: space.xs },
  backText: { color: colors.accent, fontSize: fontSize.sm, fontWeight: '800' },
  threadWho: { flex: 1, minWidth: 0 },
  threadName: { color: colors.text, fontSize: fontSize.lg, fontWeight: '800' },
  threadNumber: { color: '#8C909A', fontSize: 12.5, fontWeight: '600' },
  messages: { flex: 1 },
  messagesContent: { padding: space.md, gap: space.sm },
  messageRow: { flexDirection: 'row' },
  messageRowMine: { justifyContent: 'flex-end' },
  messageRowTheirs: { justifyContent: 'flex-start' },
  bubble: {
    maxWidth: '84%', borderRadius: radius.md, borderWidth: 1,
    paddingHorizontal: space.md, paddingVertical: space.sm, gap: 4,
  },
  bubbleMine: { backgroundColor: colors.accent, borderColor: colors.accentHover, borderBottomRightRadius: 6 },
  bubbleTheirs: { backgroundColor: colors.card, borderColor: colors.border, borderBottomLeftRadius: 6 },
  bubbleFailed: { borderColor: colors.danger, borderWidth: 2 },
  bubbleSending: { opacity: 0.85 },
  body: { fontSize: fontSize.md, lineHeight: 22, flexShrink: 1 },
  bodyMine: { color: colors.accentText },
  bodyTheirs: { color: colors.text },
  mediaNote: { fontStyle: 'italic' },
  meta: { fontSize: 11, textAlign: 'right' },
  metaMine: { color: 'rgba(9,9,11,0.72)' },
  metaTheirs: { color: colors.subtle },
  // Stays dark on the orange bubble; the red border carries the failure.
  metaFailed: { color: colors.accentText, fontWeight: '800' },
  photo: { width: 220, maxWidth: '100%', aspectRatio: 3 / 4, borderRadius: radius.sm, overflow: 'hidden' },
  photoImage: { width: '100%', height: '100%', backgroundColor: colors.inputBg },
  place: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm, minWidth: 180 },
  placeCopy: { flexShrink: 1 },
  placeTitle: { fontWeight: '800' },
  placeDetail: { fontSize: fontSize.sm, lineHeight: 19 },
  placeHint: { fontSize: fontSize.xs, fontWeight: '800', marginTop: 2 },
  placeHintTheirs: { color: colors.accent },
  composer: {
    borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.bg,
    paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.sm, gap: space.xs,
  },
  input: {
    minHeight: 48, maxHeight: 116, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    backgroundColor: colors.inputBg, color: colors.text, fontSize: fontSize.md,
    paddingHorizontal: space.md, paddingVertical: space.sm, textAlignVertical: 'top',
  },
  composerRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  windowOpen: { flex: 1, color: colors.subtle, fontSize: fontSize.xs, fontWeight: '700' },
  windowClosed: { color: colors.warning, fontSize: fontSize.sm, fontWeight: '800', paddingVertical: space.sm },
  sendButton: { minWidth: 96, minHeight: 48 },
  preview: { ...StyleSheet.absoluteFillObject, zIndex: 20, backgroundColor: 'rgba(1,3,10,0.96)', padding: space.md, gap: space.md },
  previewZoom: { flex: 1 },
  pressed: { opacity: 0.7 },
});
