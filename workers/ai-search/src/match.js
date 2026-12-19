// Hebrew-aware keyword matching over the catalog. Shared logic with js/smart-search.js
// (the browser copy). Keep the two in step when changing the rules.

const PREFIXES = 'והבלמשכ';

export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/[׳'"״`]/g, '')
    .replace(/ך/g, 'כ').replace(/ם/g, 'מ').replace(/ן/g, 'נ').replace(/ף/g, 'פ').replace(/ץ/g, 'צ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export const toks = (s) => norm(s).split(' ').filter((t) => t.length > 1);

// A token plus its forms without one or two Hebrew prefix letters (ו, ה, ב, ל, מ, ש, כ).
function variants(t) {
  const v = [t];
  if (t.length > 3 && PREFIXES.includes(t[0])) v.push(t.slice(1));
  if (t.length > 4 && PREFIXES.includes(t[0]) && PREFIXES.includes(t[1])) v.push(t.slice(2));
  return v;
}

// Query-side forms also drop a plural ending (ים / ות).
function queryVariants(k) {
  const a = variants(k);
  for (const v of [...a]) if (v.length > 4 && /(ימ|ות)$/.test(v)) a.push(v.slice(0, -2));
  return a;
}

const bag = (s) => toks(s).flatMap(variants);

const has = (words, k) =>
  queryVariants(k).some((v) => words.some((w) => w === v || (v.length >= 3 && w.startsWith(v))));

export function indexItem(it) {
  let specs = '';
  try {
    specs = JSON.parse(it.technicalDesc || '[]').map((x) => `${x.label} ${x.value}`).join(' ');
  } catch { /* free text or empty */ }
  return {
    item: it,
    N: bag(it.name),
    T: bag(it.searchTags),
    C: bag(it.categoryName),
    D: bag(`${it.description || ''} ${specs}`),
  };
}

const FIELDS = [['N', 4], ['T', 2], ['C', 2], ['D', 1]];

export function score(ix, keywords, categories) {
  let sc = 0;
  for (const kw of keywords) {
    const kt = toks(kw);
    if (!kt.length) continue;
    let best = 0;
    for (const [f, w] of FIELDS) if (kt.every((k) => has(ix[f], k))) best = Math.max(best, w);
    sc += best * (kt.length > 1 ? 1.5 : 1);
  }
  if (sc && categories && categories.includes((ix.item.categoryName || '').trim())) sc += 3;
  return sc;
}

export function search(index, keywords, categories, limit) {
  return index
    .map((ix) => [score(ix, keywords, categories), ix.item])
    .filter((x) => x[0] > 0)
    .sort((a, b) => b[0] - a[0])
    .slice(0, limit)
    .map((x) => x[1]);
}
