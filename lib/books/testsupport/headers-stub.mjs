export async function cookies() {
  const jar = globalThis.__testCookies ?? {};
  return { get: (n) => (n in jar ? { name: n, value: jar[n] } : undefined) };
}
