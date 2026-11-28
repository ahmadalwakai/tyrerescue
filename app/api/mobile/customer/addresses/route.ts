import { createCustomerAddress, listCustomerAddresses } from '@/lib/customer-addresses';
import { authorize, createSchema, failure, readBody, response } from './_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await authorize(request);
    if (user instanceof Response) return user;
    return response({ addresses: await listCustomerAddresses(user.id) });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  try {
    const user = await authorize(request, true);
    if (user instanceof Response) return user;
    const parsed = createSchema.safeParse(await readBody(request));
    if (!parsed.success) return response({ error: 'Enter a name, address and valid map location.' }, 400);
    const { id, ...details } = parsed.data;
    return response({ address: await createCustomerAddress(user.id, id, details) });
  } catch (error) { return failure(error); }
}
