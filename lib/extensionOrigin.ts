// Which browser origins may use the extension-header routes. With a shared
// secret configured the secret is the gate (any origin that holds it is fine).
// Without one, a web page on another site could otherwise call these routes
// with the X-Extension-User-Id header and read the replies (CORS used to
// reflect any origin), so only the extension's own origins and header-less /
// origin-less callers (the sidecar, curl on the host) are allowed.
export function extensionOriginAllowed(origin: string | null | undefined, secretConfigured: boolean): boolean {
  if (secretConfigured) return true;
  if (!origin) return true;
  return origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');
}
