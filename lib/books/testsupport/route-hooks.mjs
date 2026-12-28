export async function resolve(specifier, context, next) {
  if (specifier === 'next/headers') return { url: new URL('./headers-stub.mjs', import.meta.url).href, shortCircuit: true };
  if (specifier === 'next/server') return next('next/server.js', context);
  return next(specifier, context);
}

// The app's bundler imports JSON as is; node wants to be told the type (the commands route loads config/scrape-config.json).
export async function load(url, context, next) {
  if (url.startsWith('file:') && url.endsWith('.json')) return next(url, { ...context, importAttributes: { type: 'json' } });
  return next(url, context);
}
