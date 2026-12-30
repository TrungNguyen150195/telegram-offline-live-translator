/** SHA-256 via Web Crypto (available in all target WebViews and Node >= 18). */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyChecksum(data: Uint8Array, expectedSha256: string): Promise<boolean> {
  const actual = await sha256Hex(data);
  return actual.toLowerCase() === expectedSha256.toLowerCase();
}
