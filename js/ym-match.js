/* Hebrew-aware product matching for the site search (browser copy of
   workers/ai-search/src/match.js — keep the two in step).
   Finds "מגשים לבשר" in "מגש פלסטיק... כרעיים", ignores ה/ו/ב/ל/מ/ש/כ prefixes and ים/ות endings. */
(function () {
  if (window.YMMatch) return;
  var PF = 'והבלמשכ';
  function norm(s) {
    return String(s || '').toLowerCase()
      .replace(/[\u0591-\u05C7]/g, '')
      .replace(/[׳'"״`]/g, '')
      .replace(/ך/g, 'כ').replace(/ם/g, 'מ').replace(/ן/g, 'נ').replace(/ף/g, 'פ').replace(/ץ/g, 'צ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }
  function toks(s) { return norm(s).split(' ').filter(function (t) { return t.length > 1; }); }
  function variants(t) {
    var v = [t];
    if (t.length > 3 && PF.indexOf(t[0]) !== -1) v.push(t.slice(1));
    if (t.length > 4 && PF.indexOf(t[0]) !== -1 && PF.indexOf(t[1]) !== -1) v.push(t.slice(2));
    return v;
  }
  function qvariants(k) {
    var a = variants(k), n = a.length;
    for (var i = 0; i < n; i++) if (a[i].length > 4 && /(ימ|ות)$/.test(a[i])) a.push(a[i].slice(0, -2));
    return a;
  }
  function bag(s) { var out = []; toks(s).forEach(function (t) { out.push.apply(out, variants(t)); }); return out; }
  function has(words, k) {
    return qvariants(k).some(function (v) {
      return words.some(function (w) { return w === v || (v.length >= 3 && w.indexOf(v) === 0); });
    });
  }
  function indexItem(it) {
    var specs = '';
    try { specs = JSON.parse(it.technicalDesc || '[]').map(function (x) { return x.label + ' ' + x.value; }).join(' '); } catch (e) {}
    return { item: it, N: bag(it.name), T: bag(it.searchTags), C: bag(it.categoryName), D: bag((it.description || '') + ' ' + specs) };
  }
  var FIELDS = [['N', 4], ['T', 2], ['C', 2], ['D', 1]];
  function score(ix, keywords) {
    var sc = 0;
    keywords.forEach(function (kw) {
      var kt = toks(kw); if (!kt.length) return;
      var best = 0;
      FIELDS.forEach(function (f) { if (kt.every(function (k) { return has(ix[f[0]], k); })) best = Math.max(best, f[1]); });
      sc += best * (kt.length > 1 ? 1.5 : 1);
    });
    return sc;
  }
  // Products for a free-text query, best first. A barcode or part number still matches exactly.
  function search(index, query, limit) {
    var q = String(query || '').trim();
    if (q.length < 2) return [];
    var kws = [q].concat(toks(q)), ql = q.toLowerCase();
    return index.map(function (ix) {
      var s = score(ix, kws);
      var it = ix.item;
      if ((it.barcode && String(it.barcode) === q) || (it.partNumber && String(it.partNumber) === q)) s += 100;
      else if ((it.name || '').toLowerCase().indexOf(ql) !== -1) s += 2;
      return [s, it];
    }).filter(function (x) { return x[0] > 0; })
      .sort(function (a, b) { return b[0] - a[0]; })
      .slice(0, limit || 1000)
      .map(function (x) { return x[1]; });
  }
  window.YMMatch = { norm: norm, toks: toks, indexItem: indexItem, search: search };
})();
