// Offline test: mocks the catalog fetch and the Anthropic API, runs the Worker end to end.
// Usage: node test/run.mjs [path/to/products.json]
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

const catalogPath = process.argv[2] || new URL('../../../data/products.json', import.meta.url);
const products = readFileSync(catalogPath, 'utf8');
const calls = [];
let script = [];

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.endsWith('/data/products.json')) return new Response(products, { headers: { 'content-type': 'application/json' } });
  if (url.includes('api.anthropic.com')) {
    const body = JSON.parse(init?.body ?? await input.text());
    calls.push(body);
    const reply = script.shift();
    const text = typeof reply === 'function' ? reply(body) : JSON.stringify(reply);
    return new Response(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { headers: { 'content-type': 'application/json' } });
  }
  throw new Error('unexpected fetch ' + url);
};

const env = { ANTHROPIC_API_KEY: 'test', LIMITER: { limit: async () => ({ success: true }) } };
const call = (payload) => worker.fetch(new Request('https://ymarket.co.il/ai-search', {
  method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://ymarket.co.il' }, body: JSON.stringify(payload),
}), env, {});
let fails = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) fails++; };

// 1. Multi-need request.
script = [
  { understood: 'פתיחת אטליז', groups: [
    { title: 'מגשים לבשר', keywords: ['מגש', 'מגשים', 'קלקר', 'מגש פלסטיק'], categories: ['מגשי פלסטיק לבשר', 'מגשי קלקר'] },
    { title: 'כפפות', keywords: ['כפפות', 'ניטריל', 'ויניל'], categories: [' כפפות חד-פעמיות'.trim()] } ] },
  (body) => {
    const ids = [...body.messages[0].content[0].text.matchAll(/^(\d+)\|/gm)].map((m) => Number(m[1]));
    return JSON.stringify({ groups: [{ title: 'מגשים לבשר', items: [{ id: ids[0], why: 'מתאים לבשר' }, { id: 999999, why: 'מומצא' }] }], missing: '' });
  },
];
let r = await (await call({ q: 'פותח אטליז, מה צריך?' })).json();
check(r.ai === true && r.groups.length === 1, 'returns AI groups');
check(r.groups[0].items.length === 1, 'drops an invented id');
check(r.groups[0].items[0].url.startsWith('/products/'), 'item has a product link');
check(calls[0].model === 'claude-haiku-5-5' && calls[0].output_config?.format?.type === 'json_schema', 'step 1 uses Haiku with structured output');
check(/מגש/.test(calls[1].messages[0].content[0].text), 'step 3 candidates include trays');

// 2. Photo request is sent as an image block.
calls.length = 0;
script = [{ understood: 'כוס נייר', groups: [{ title: 'כוסות', keywords: ['כוס', 'כוסות נייר'], categories: [] }] }, { groups: [], missing: 'אין' }];
r = await (await call({ image: { type: 'image/jpeg', data: Buffer.from('fake').toString('base64') } })).json();
check(calls[0].messages[0].content[0].type === 'image', 'photo reaches the model as an image');

// 3. AI failure falls back to word search.
script = [() => 'not json'];
r = await (await call({ q: 'מסיר שומן' })).json();
check(r.ai === false && r.groups[0].items.length > 0, 'falls back to word search when the AI answer is unusable');

// 4. Guards.
check((await call({})).status === 400, 'empty request rejected');
const bad = await worker.fetch(new Request('https://ymarket.co.il/ai-search', { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{"q":"x"}' }), env, {});
check(bad.status === 403, 'other sites rejected');
const limited = await worker.fetch(new Request('https://ymarket.co.il/ai-search', { method: 'POST', body: '{"q":"x"}' }), { ...env, LIMITER: { limit: async () => ({ success: false }) } }, {});
check(limited.status === 429, 'rate limit enforced');

console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
