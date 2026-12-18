import type { ReactNode } from 'react';
import { Modal, ScrollView, StyleSheet } from 'react-native';
import { AdminModalHeader, AdminModalShell } from './layout/AdminModalShell';
import type { sectionTones } from './theme';
import { space } from './theme';

interface Props {
  visible: boolean;
  title: string;
  subtitle?: string | null;
  area: keyof typeof sectionTones;
  onClose: () => void;
  /** iOS: runs once the screen has gone, so another screen can open after it. */
  onDismiss?: () => void;
  testID?: string;
  children: ReactNode;
}

/**
 * A home-screen card moved into More (owner, 17 Dec 2026: Quick entry and
 * Workspace): the same card, on its own screen.
 */
export function MoreCardModal({ visible, title, subtitle, area, onClose, onDismiss, testID, children }: Props) {
  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose} onDismiss={onDismiss}>
      <AdminModalShell>
        <AdminModalHeader area={area} title={title} subtitle={subtitle} onClose={onClose} />
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          testID={testID}
        >
          {children}
        </ScrollView>
      </AdminModalShell>
    </Modal>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.md, paddingBottom: space.xl * 2, gap: space.md },
});
