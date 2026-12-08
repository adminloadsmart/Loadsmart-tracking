import { createHmac, timingSafeEqual } from 'crypto';

/**
 * The public tracking link's code: the load id (16 bytes) and the first 12 bytes of its HMAC, as
 * one base64url string (38 characters). Nothing is stored — the tracking service, holding the same
 * secret, reads the load id back and checks the signature. A copy of the main backend's
 * src/shared/utils/tracking-link.ts, which issues the codes: change both together.
 */
const SIGNATURE_BYTES = 12;
const UUID_HEX = /^[0-9a-f]{32}$/i;

const signatureOf = (id: Buffer, secret: string) =>
  createHmac('sha256', secret).update(id).digest().subarray(0, SIGNATURE_BYTES);

export function trackingCodeOf(loadId: string, secret: string): string {
  const hex = loadId.replace(/-/g, '');
  if (!UUID_HEX.test(hex)) throw new Error(`Not a load id: ${loadId}`);
  const id = Buffer.from(hex, 'hex');
  return Buffer.concat([id, signatureOf(id, secret)]).toString('base64url');
}

/** The load id a code stands for; null when it is malformed or not signed with `secret`. */
export function loadIdOfTrackingCode(code: string, secret: string): string | null {
  const bytes = Buffer.from(code, 'base64url');
  if (bytes.length !== 16 + SIGNATURE_BYTES || bytes.toString('base64url') !== code) return null;
  const id = bytes.subarray(0, 16);
  if (!timingSafeEqual(bytes.subarray(16), signatureOf(id, secret))) return null;
  const hex = id.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The full public link for a load. */
export const trackingLinkOf = (baseUrl: string, loadId: string, secret: string) =>
  `${baseUrl}/${trackingCodeOf(loadId, secret)}`;
