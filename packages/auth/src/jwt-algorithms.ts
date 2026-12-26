/** Shared-secret and public-key algorithms in one list: the RFC 8725 §2.1 key-confusion setup. */
export function mixedAlgorithms(algorithms: readonly string[]): boolean {
  const hmac = algorithms.filter((a) => /^HS\d+$/.test(a)).length;
  return hmac > 0 && hmac < algorithms.length;
}
