// Resolve extensionless relative imports (`./contactPolicy`) to the .ts/.tsx
// file next to them, matching Vite's module resolution. No dependencies.
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CANDIDATES = ['.ts', '.tsx', '/index.ts', '/index.tsx'];

export async function resolve(specifier, context, nextResolve) {
  const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
  if (isRelative && context.parentURL && context.parentURL.startsWith('file:')) {
    const base = new URL(specifier, context.parentURL);
    const path = fileURLToPath(base);
    const isFile = existsSync(path) && statSync(path).isFile();
    if (!isFile) {
      for (const suffix of CANDIDATES) {
        const candidate = new URL(specifier + suffix, context.parentURL);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
  }
  return nextResolve(specifier, context);
}
