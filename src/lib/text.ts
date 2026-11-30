/** `s.slice(0, n)` that never ends on the high half of a surrogate pair (an emoji cut in two
 *  becomes U+FFFD once written as UTF-8). */
export function sliceChars(s: string, n: number): string {
  const end = Math.max(0, n);
  const code = s.charCodeAt(end - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}
