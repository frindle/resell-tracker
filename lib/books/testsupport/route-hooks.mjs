export async function resolve(specifier, context, next) {
  if (specifier === 'next/headers') return { url: new URL('./headers-stub.mjs', import.meta.url).href, shortCircuit: true };
  if (specifier === 'next/server') return next('next/server.js', context);
  return next(specifier, context);
}
