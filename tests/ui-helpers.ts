import { expect, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

/** Routes the page's `fetch('/v1/…')` calls into the in-process Fastify app: no sockets, no network. */
export function bindFetch(app: FastifyInstance) {
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const res = await app.inject({
      method: (init.method ?? 'GET') as 'GET',
      url,
      headers: init.headers as Record<string, string> | undefined,
      payload: init.body as string | undefined,
    });
    const body = res.statusCode === 204 || res.statusCode === 304 ? null : res.body;
    return new Response(body, { status: res.statusCode, headers: { 'content-type': String(res.headers['content-type'] ?? 'application/json') } });
  }) as typeof fetch;
}

const listeners: Array<[string, EventListenerOrEventListenerObject]> = [];
const realAdd = window.addEventListener.bind(window);
window.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
  listeners.push([type, fn]);
  realAdd(type, fn, opts);
}) as typeof window.addEventListener;

/** Fresh page state between tests: DOM, storage, hash and any listeners a previous page script added. */
export function resetPage(html = '<div id="root"></div><main id="app"></main><a id="cart-link"></a>') {
  for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
  document.body.innerHTML = html;
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.resetModules();
}

export async function waitFor(check: () => void, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (Date.now() - start > timeoutMs) throw err;
      await new Promise((r) => setTimeout(r, 15));
    }
  }
}

export const text = () => document.body.textContent ?? '';

export function field(label: string): HTMLInputElement & HTMLSelectElement & HTMLTextAreaElement {
  const l = [...document.querySelectorAll('label')].find((x) => (x.textContent ?? '').trim().startsWith(label));
  if (!l) throw new Error(`no label "${label}"`);
  return l.querySelector('input,select,textarea') as never;
}

export function ariaField(label: string, scope: ParentNode = document): HTMLInputElement {
  const el = scope.querySelector(`[aria-label="${label}"]`);
  if (!el) throw new Error(`no field with aria-label "${label}"`);
  return el as HTMLInputElement;
}

export function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const b = [...scope.querySelectorAll('button')].find((x) => (x.textContent ?? '').trim() === label);
  if (!b) throw new Error(`no button "${label}" in: ${(document.body.textContent ?? '').slice(0, 200)}`);
  return b;
}

export const expectText = (s: string) => expect(text()).toContain(s);

/** Runs a browser script (an ES module under public/) inside the current jsdom page. */
export async function loadScript(name: 'admin/admin' | 'shop/shop' | 'shop/dev-pay' | 'shop/success') {
  const path: string = `../public/${name}.js`;
  await import(/* @vite-ignore */ path);
}
