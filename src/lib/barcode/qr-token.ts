import { randomBytes } from "node:crypto";

/**
 * Mints an opaque, URL-safe customer QR token (16 chars, 96 bits of entropy).
 * Never encodes internal database IDs, SKUs, or serial numbers.
 */
export function generateOpaqueQrToken(): string {
  return randomBytes(12).toString("base64url");
}

/**
 * Extracts an opaque `/p/<token>` from a scanned QR URL or raw token string.
 * Returns null if the string is not a `/p/...` URL or token candidate.
 */
export function extractPublicQrToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const pathMatch = trimmed.match(/\/p\/([A-Za-z0-9_-]{8,64})(?:[?#].*)?$/);
  if (pathMatch) return pathMatch[1];
  return null;
}
