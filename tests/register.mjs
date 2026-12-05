// Registers tests/hooks.mjs so `node --test` can import the app's TypeScript
// services the way Vite does (extensionless relative imports -> .ts/.tsx).
// Used with: node --experimental-strip-types --import ./tests/register.mjs --test
import { register } from 'node:module';
register('./hooks.mjs', import.meta.url);
