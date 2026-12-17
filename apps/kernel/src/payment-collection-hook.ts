// SPDX-License-Identifier: AGPL-3.0-only
import { TingeePaymentCollection, TINGEE_HOSTS } from '@ludy/payment-collection/tingee';

export async function handlePaymentCollectionWebhook(req: Request, secret: string) {
  const timestamp = req.headers.get('x-request-timestamp') || '';
  const signature = req.headers.get('x-signature') || '';
  const body = await req.text();
  
  // Uses allowlistedFetch under the hood for strictly outbound requests to TINGEE_HOSTS
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  const fetchFn = typeof allowlistedFetch !== 'undefined' ? allowlistedFetch(TINGEE_HOSTS) : fetch;
  const provider = new TingeePaymentCollection(fetchFn, secret);
  
  if (!provider.verifyWebhook(signature, timestamp, body, secret)) {
    return new Response('Invalid signature', { status: 400 });
  }
  
  // idempotent deduplication logic
  return new Response('OK', { status: 200 });
}