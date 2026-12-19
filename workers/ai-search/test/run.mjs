// Offline test: mocks the catalog fetch and the Anthropic API, runs the Worker end to end.
// Usage: node test/run.mjs [path/to/products.json]
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

const catalogPath = process.argv[2] || new URL('../../../data/products.json', import.meta.url);
const products = readFileSync(catalogPath, 'utf8');
const calls = [];
const requests = [];
let script = [];
let apiStatus = 200;
const HOST = 'api.anthropic.com';

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.endsWith('/data/products.json')) return new Response(products, { headers: { 'content-type': 'application/json' } });
  if (new URL(url).hostname === HOST) {
    const body = JSON.parse(init?.body ?? await input.text());
    calls.push(body);
    requests.push({ url: new URL(url), headers: new Headers(init?.headers ?? input.headers) });
    if (apiStatus !== 200) {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'denied' } }), { status: apiStatus, headers: { 'content-type': 'application/json' } });
    }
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

const env = { ANTHROPIC_API_KEY: 'test-key', LIMITER: { limit: async () => ({ success: true }) } };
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
check(calls.length === 2 && calls[1].model === 'claude-haiku-5-5', 'step 3 uses the same model');
check(requests.every((x) => x.url.href === `https://${HOST}/v1/messages`), 'calls the Messages endpoint');
check(requests.every((x) => x.headers.get('x-api-key') === 'test-key' || x.headers.get('authorization') === 'Bearer test-key'), 'sends the API key');
check(requests.every((x) => x.headers.get('anthropic-version')), 'sends an API version');
check(r.groups[0].items[0].why === 'מתאים לבשר', 'item carries the AI reason');
check(/מגש/.test(calls[1].messages[0].content[0].text), 'step 3 candidates include trays');
check(/הבנו שאתם מחפשים/.test(calls[0].system), 'step 1 is told how "understood" is shown to the customer');
check(/אל תכתוב שהמחיר/.test(calls[1].system), 'step 3 forbids unsupported price and quality claims');

// 2. Photo request is sent as an image block.
calls.length = 0;
script = [{ understood: 'כוס נייר', groups: [{ title: 'כוסות', keywords: ['כוס', 'כוסות נייר'], categories: [] }] }, { groups: [], missing: 'אין' }];
r = await (await call({ image: { type: 'image/jpeg', data: Buffer.from('fake').toString('base64') } })).json();
check(calls[0].messages[0].content[0].type === 'image', 'photo reaches the model as an image');

// 2b. "Missing" never contradicts the products shown, and a real gap still reaches the customer.
const withMissing = async (missing) => {
  script = [
    { understood: 'מגשים לבשר וסכינים', groups: [{ title: 'מגשים לבשר', keywords: ['מגש', 'קלקר'], categories: ['מגשי קלקר'] }] },
    (body) => JSON.stringify({ groups: [{ title: 'מגשים לבשר', items: [{ id: Number(body.messages[0].content[0].text.match(/^(\d+)\|/m)[1]), why: 'מגש' }] }], missing }),
  ];
  return (await (await call({ q: 'מגשים לבשר וסכינים' })).json()).missing;
};
check(await withMissing('מגשים לבשר') === '', 'missing is cleared when that product type was found');
check(await withMissing('סכינים') === 'סכינים', 'a real gap is still reported');

// 3. AI failure falls back to word search.
script = [() => 'not json'];
r = await (await call({ q: 'מסיר שומן' })).json();
check(r.ai === false && r.groups[0].items.length > 0, 'falls back to word search when the AI answer is unusable');

// 4. The API refuses the key or the model: same fallback, and the answer says it is not from the AI.
apiStatus = 403; calls.length = 0;
r = await (await call({ q: 'מגשים לבשר' })).json();
check(calls.length === 1 && r.ai === false && r.groups[0].items.length > 0, 'falls back to word search when the API denies access');
apiStatus = 200;

// 5. Guards.
check((await call({})).status === 400, 'empty request rejected');
const bad = await worker.fetch(new Request('https://ymarket.co.il/ai-search', { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{"q":"x"}' }), env, {});
check(bad.status === 403, 'other sites rejected');
const limited = await worker.fetch(new Request('https://ymarket.co.il/ai-search', { method: 'POST', body: '{"q":"x"}' }), { ...env, LIMITER: { limit: async () => ({ success: false }) } }, {});
check(limited.status === 429, 'rate limit enforced');

console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
