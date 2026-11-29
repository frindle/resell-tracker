import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// docker compose reads .env only to fill ${...} in docker-compose.yml: a variable the app's environment block does not
// name never reaches the container, so setting it in .env does nothing.
test('every variable in .env.example is passed to the app by docker-compose.yml', () => {
  const example = readFileSync('.env.example', 'utf8');
  const compose = readFileSync('docker-compose.yml', 'utf8');
  const names = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1]);
  assert.ok(names.length > 0);
  const missing = names.filter(n => !new RegExp(`^\\s+${n}:\\s*\\$\\{${n}(:-[^}]*)?\\}`, 'm').test(compose));
  assert.deepEqual(missing, []);
});
