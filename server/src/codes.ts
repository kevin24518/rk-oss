// Registration codes (design doc sections 4.2 / 5.1).
//
// Format: RK-XXXXX-XXXXX-XXXXX — 15 chars of Crockford Base32 from a
// CSPRNG (~75 bit of entropy). Only the SHA-256 hash is stored; the
// plaintext is returned exactly once, at generation time. Codes are a
// permanent institution: signing up always requires one, while accounts
// themselves never expire (a code may carry a redemption deadline).

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford Base32

/** Canonical form used for hashing: upper-case, dashes/spaces removed. */
export function normalizeRegistrationCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]+/g, "");
}

/**
 * The plaintext fragment kept for admin identification: the first four
 * characters of the code body (after the "RK" marker). Enough for a user
 * to quote and an admin to find the row; useless for reconstructing it.
 */
export function codePrefix(normalized: string): string {
  const body = normalized.startsWith("RK") ? normalized.slice(2) : normalized;
  return body.slice(0, 4);
}

export async function hashRegistrationCode(
  normalized: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(normalized),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateRegistrationCode(): string {
  const bytes = new Uint8Array(15);
  crypto.getRandomValues(bytes);
  // 256 = 8 * 32, so byte % 32 is uniform over the alphabet.
  let body = "";
  for (const b of bytes) body += ALPHABET[b % 32];
  return `RK-${body.slice(0, 5)}-${body.slice(5, 10)}-${body.slice(10, 15)}`;
}
