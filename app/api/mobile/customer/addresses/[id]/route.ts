import { deleteCustomerAddress, updateCustomerAddress } from '@/lib/customer-addresses';
import { addressIdSchema, addressSchema, authorize, failure, readBody, response } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };

export async function PUT(request: Request, context: Context) {
  try {
    const user = await authorize(request, true);
    if (user instanceof Response) return user;
    const id = addressIdSchema.safeParse((await context.params).id);
    if (!id.success) return response({ error: 'Saved address not found.' }, 404);
    const parsed = addressSchema.safeParse(await readBody(request));
    if (!parsed.success) return response({ error: 'Enter a name, address and valid map location.' }, 400);
    return response({ address: await updateCustomerAddress(user.id, id.data, parsed.data) });
  } catch (error) { return failure(error); }
}

export async function DELETE(request: Request, context: Context) {
  try {
    const user = await authorize(request, true);
    if (user instanceof Response) return user;
    const id = addressIdSchema.safeParse((await context.params).id);
    if (!id.success) return response({ error: 'Saved address not found.' }, 404);
    await deleteCustomerAddress(user.id, id.data);
    return response({ success: true });
  } catch (error) { return failure(error); }
}
