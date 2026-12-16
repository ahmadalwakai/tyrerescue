import { requireAdmin } from '@/lib/auth';
import { PhoneClient } from './PhoneClient';

export default async function PhonePage() {
  await requireAdmin();
  return <PhoneClient />;
}
