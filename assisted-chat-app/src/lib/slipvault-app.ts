// What Tyre Rescue administers about SlipVault, its receipt scanner app.
// SlipVault has no server and no accounts, so nothing here comes from the app or
// its users: it is a release record, updated by hand when a release moves on.

export const SLIPVAULT = {
  name: 'SlipVault',
  summary: 'Receipt scanner and organiser for iPhone and iPad',
  bundleId: 'uk.tyrerescue.slipvault',
  storeName: 'SlipVault Receipts',
  appleId: '6842627504',
  version: '1.0.0 (1)',
  requires: 'iOS 17 or later',
  recordedOn: '3 Dec 2026',
  stage: 'Build 1 uploaded to TestFlight. Not tried on a device or in the App Store yet.',
  lastBuild: {
    where: 'Codemagic',
    commit: 'fa8d014',
    branch: 'feat/slipvault-ios',
    result: 'Uploaded to TestFlight. The same app code passed 41 of 41 tests.',
  },
} as const;

export interface SlipVaultStep {
  label: string;
  done: boolean;
}

export const SLIPVAULT_RELEASE_STEPS: readonly SlipVaultStep[] = [
  { label: 'App written and pushed to its own branch', done: true },
  { label: 'Automated tests and release build', done: true },
  { label: 'App record created in App Store Connect', done: true },
  { label: 'Signed build uploaded to TestFlight', done: true },
  { label: 'Tried on a real iPhone: camera, Face ID, sharing, printing', done: false },
  { label: 'Store page, screenshots and privacy answers', done: false },
  { label: 'Submitted for App Store review', done: false },
];

export const SLIPVAULT_PRIVACY: readonly string[] = [
  'Receipts stay on the device of the person who scanned them.',
  'No account, server, analytics, adverts or subscription.',
  'This screen cannot see receipts, users or usage.',
];

export const SLIPVAULT_LINKS: readonly { label: string; url: string }[] = [
  { label: 'Last build', url: 'https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6b11c5512a25a1c71c7d55ce' },
  { label: 'Source code', url: 'https://github.com/ahmadalwakai/tyrerescue/tree/feat/slipvault-ios/SlipVault' },
  { label: 'App Store Connect', url: 'https://appstoreconnect.apple.com/apps/6842627504/testflight/ios' },
];

export function slipVaultProgress(steps: readonly SlipVaultStep[] = SLIPVAULT_RELEASE_STEPS): string {
  return `${steps.filter((step) => step.done).length} of ${steps.length} release steps done`;
}
