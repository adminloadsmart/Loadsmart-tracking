import { z } from 'zod';

export const shareLinkTripParamsSchema = z.object({ params: z.object({ tripId: z.uuid() }) });

export const shareLinkParamsSchema = z.object({ params: z.object({ id: z.uuid() }) });

/** randomBytes(32) as base64url is 43 characters; anything else is not a token we issued. */
export const publicTokenSchema = z.object({
  params: z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid link') }),
});
