import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('el login vertical (móvil) usa la marca y los tokens ALFA', () => {
  const login = read('components/LoginScreen.tsx');
  const css = read('components/LoginScreen.css');

  assert.match(login, /<AlfaBrandMark className="login-alfa-logo" tone="on-light" \/>/);
  assert.match(login, /className="login-alfa-wordmark"/);
  // El tema genérico anterior (fondo gray-900 + degradado azul/morado) ya no
  // puede volver: es justo lo que rompía la línea gráfica en vertical.
  assert.doesNotMatch(login, /bg-gray-900/);
  assert.doesNotMatch(login, /from-blue-600/);

  for (const token of [
    '--alfa-ink: #132124',
    '--alfa-teal: #00a7a0',
    '--alfa-lime: #b8e336',
    '--alfa-paper: #f4f7f6',
  ]) {
    assert.ok(css.includes(token), `falta el token de marca ${token}`);
  }
});

test('el login horizontal comparte el mismo símbolo ALFA', () => {
  const modern = read('components/ModernLoginScreen.tsx');
  assert.match(modern, /<AlfaBrandMark className="alfa-brand-mark" tone="on-dark" \/>/);
});

test('el símbolo ALFA se aclara u oscurece según la superficie', () => {
  const mark = read('components/AlfaBrandMark.tsx');
  assert.match(mark, /tone === 'on-dark' \? '#F4F7F6' : '#132124'/);
});

test('la tipografía de marca (Sora) se carga junto a Inter', () => {
  const html = read('index.html');
  assert.match(html, /family=Sora:wght@400;600;700;800/);
});
