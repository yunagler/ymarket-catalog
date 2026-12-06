#!/usr/bin/env node
/**
 * "Shop by business type" pages: a hub at /business/ and one shopping page per segment
 * at /business/<slug>/.
 *
 *   node build/generate-business.js
 *
 * Reads data/business-segments.json (segments, copy, item ids), data/products.json (names,
 * prices, photos — the single catalog source), data/offers.json (kit contents — the single
 * kit source), data/stores-meta.json (store names) and data/no-photo.json, and writes
 * business/index.html and business/<slug>/index.html.
 *
 * Deterministic: no dates, no randomness, and a file is only rewritten when its bytes
 * change — so the nightly price sync can rerun this after prices move and nothing else
 * changes. Every price on these pages comes from data/products.json at build time.
 * Needs products/ already built (it links only to live product pages), so run it after
 * build/generate-products.js.
 *
 * Header and footer are inlined from includes/site-header.html / site-footer.html exactly
 * as build_header.py / build_footer.py stamp them (leading indent kept, trailing whitespace
 * stripped, LF line endings), so those scripts find and refresh them like on every page.
 * The header CSS link reuses the version build_header_css.py last stamped on index.html.
 *
 * Cart: the same ym_cart localStorage cart and item shape as js/cart.js
 * ({id, name, price, unit, imageUrl, slug, quantity}). Prices are validated again by
 * /api/b2c/orders, so a stale page can never undercharge.
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { sanitizeCatalog } = require('./catalog-copy-policy')

const ROOT = path.resolve(__dirname, '..')
const SITE = 'https://ymarket.co.il'
const OUT_DIR = 'business'

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readJson = (rel, fallback) => {
  try { return JSON.parse(read(rel)) } catch (e) { if (fallback !== undefined) return fallback; throw e }
}
// what build_header.py / build_footer.py insert: the include with trailing whitespace
// stripped, read in text mode (CRLF → LF); never a BOM
const include = rel => read(rel).replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\s+$/, '')

// read on every run: the header and footer are edited by other people
const HEADER = include('includes/site-header.html')
const FOOTER = include('includes/site-footer.html')
const HEADER_CSS_HREF = (() => {
  try {
    const m = read('index.html').match(/\/css\/site-header\.css\?v=[\w.-]+/)
    return m ? m[0] : '/css/site-header.css'
  } catch (e) { return '/css/site-header.css' }
})()

const catalog = sanitizeCatalog(readJson('data/products.json'))
const { offers = [] } = readJson('data/offers.json', { offers: [] })
const cfg = readJson('data/business-segments.json')
const STORES = readJson('data/stores-meta.json', { stores: {} }).stores || {}
const NO_PHOTO = new Set(readJson('data/no-photo.json', { ids: [] }).ids || [])

const byId = new Map(catalog.items.map(i => [i.id, i]))
const offerBySlug = new Map(offers.map(o => [o.slug, o]))

// Sub-categories (a category with a parent) that an item is listed in, in the item's own
// order, each with its live page. An item's first listed sub-category is its main one.
const catBySlug = new Map((catalog.categories || []).map(c => [c.slug, c]))
const catById = new Map((catalog.categories || []).map(c => [c.id, c]))
function subcatsOf(p) {
  const out = []
  for (const slug of p.categorySlugs || []) {
    const c = catBySlug.get(slug)
    if (!c || !c.parentId || !c.seoSlug || out.some(x => x.id === c.id)) continue
    const chain = [c.seoSlug]
    for (let up = catById.get(c.parentId); up; up = catById.get(up.parentId)) chain.unshift(up.seoSlug || up.slug)
    const href = `/category/${chain.join('/')}/`
    if (!fs.existsSync(path.join(ROOT, href, 'index.html'))) continue
    out.push({ id: c.id, name: String(c.name || '').trim(), href })
  }
  // a store with no sub-categories (המטבחון): the item's way in is the store page
  if (!out.length) {
    let root = catBySlug.get(p.categorySlug)
    while (root && root.parentId) root = catById.get(root.parentId)
    if (root && root.seoSlug && fs.existsSync(path.join(ROOT, 'category', root.seoSlug, 'index.html'))) {
      const store = STORES[root.seoSlug]
      out.push({ id: root.id, name: String((store && store.name) || root.name || '').trim(), href: `/category/${root.seoSlug}/` })
    }
  }
  return out
}

// Variant groups with 2+ members have one page at the group's seoSlug; the members'
// own pages are redirect stubs (same rule as build/generate-products.js).
const groupDefs = new Map((catalog.variantGroups || []).map(g => [g.id, g]))
const groupMembers = new Map()
for (const p of catalog.items) {
  if (p.variantGroupId == null || !groupDefs.has(p.variantGroupId)) continue
  const arr = groupMembers.get(p.variantGroupId) || []
  arr.push(p)
  groupMembers.set(p.variantGroupId, arr)
}
for (const arr of groupMembers.values()) arr.sort((a, b) => (a.variantSortOrder ?? 0) - (b.variantSortOrder ?? 0))
const groupOf = p => {
  const members = p && p.variantGroupId != null ? groupMembers.get(p.variantGroupId) : null
  if (!members || members.length < 2) return null
  const def = groupDefs.get(p.variantGroupId)
  return { name: String(def.name || '').trim(), seoSlug: def.seoSlug || members[0].seoSlug || members[0].slug }
}

const liveCache = new Map()
function isLive(slug) {
  if (!slug) return false
  if (!liveCache.has(slug)) {
    const f = path.join(ROOT, 'products', slug, 'index.html')
    let ok = false
    try { ok = !/http-equiv=["']?refresh/i.test(fs.readFileSync(f, 'utf8')) } catch (e) { ok = false }
    liveCache.set(slug, ok)
  }
  return liveCache.get(slug)
}
const exists = rel => fs.existsSync(path.join(ROOT, rel))
const productUrl = slug => `/products/${encodeURIComponent(slug)}/`

// where a product's link goes: its live page, or its variant group's page opened on its option
function resolveLink(p) {
  const g = groupOf(p)
  if (g) {
    if (!isLive(g.seoSlug)) return null
    const label = p.variantLabel ? String(p.variantLabel).trim() : ''
    return { slug: g.seoSlug, page: productUrl(g.seoSlug), href: productUrl(g.seoSlug) + (label ? '#size=' + encodeURIComponent(label) : ''), pageName: g.name }
  }
  const s = [p.seoSlug, p.slug].find(isLive)
  return s ? { slug: s, page: productUrl(s), href: productUrl(s), pageName: String(p.name || '').trim() } : null
}

// why a product may not appear as a card (null = it may)
function blocker(p) {
  if (!p) return 'not in products.json'
  if (!(p.saleNis > 0)) return 'no price'
  if (p.productStatus === 'clearance') return 'clearance'
  if (NO_PHOTO.has(p.id)) return 'no photo'
  if (!resolveLink(p)) return 'no live page'
  return null
}

const warnings = []
const warn = msg => warnings.push(msg)

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const money = v => '₪' + Number(v).toLocaleString('he-IL', { maximumFractionDigits: 2 })
const ld = obj => JSON.stringify(obj).replace(/</g, '\\u003c')
const absUrl = u => (/^https?:\/\//.test(u) ? u : SITE + u)

// the 258px / 512px WebP made next to every /items/*.jpg (build/optimize-images.js), the JPG as fallback
function pic(src, alt, attrs) {
  const m = /^(\/items\/[^?#]+)\.jpg(\?[^#]*)?$/i.exec(src || '')
  if (!m) return `<img src="${esc(src)}" alt="${esc(alt)}" ${attrs}>`
  const img = `<img src="${esc(src)}" alt="${esc(alt)}" ${attrs} onerror="this.onerror=null;var s=this.parentNode.querySelector('source');if(s){s.remove();this.src=this.getAttribute('src')}">`
  let file = m[1]
  try { file = decodeURIComponent(m[1]) } catch (e) { /* keep raw */ }
  if (!exists(file + '-thumb.webp') || !exists(file + '.webp')) return img
  const q = m[2] || ''
  return `<picture><source type="image/webp" srcset="${esc(m[1] + '-thumb.webp' + q)} 258w, ${esc(m[1] + '.webp' + q)} 512w" sizes="(max-width: 560px) 45vw, 200px">${img}</picture>`
}

// copied word for word from the store pages (build/store-template.js, the four facts)
const FACTS = `
      <ul class="biz-facts">
        <li><i class="fas fa-clock" aria-hidden="true"></i><span><b dir="ltr">24–72</b> שעות בגוש דן ובמרכז</span></li>
        <li><i class="fas fa-truck-fast" aria-hidden="true"></i><span>משלוח חינם בגוש דן · לפי אזור בשאר</span></li>
        <li><i class="fas fa-basket-shopping" aria-hidden="true"></i><span>מינימום 200 ₪ + מע״מ, מכל החנויות יחד</span></li>
        <li class="is-gold"><a href="/register"><i class="fas fa-crown" aria-hidden="true"></i><span>מחירון אישי ב-CASH MARKET</span></a></li>
      </ul>`

// copied from the offer pages (build/generate-offers.js)
const KIT_PROMISES = ['החיוב רק אחרי האספקה', 'חשבונית מס כחוק לכל הזמנה', 'משלוח חינם בגוש דן ובכל הזמנה מעל ₪2,000 לפני מע"מ']

// The product grid has a fixed column count per screen width, so a sub-category frame can span
// exactly its products' columns (a full row at most) and its cards line up with the lone ones.
const FLOW_MAX = 12
const FLOW_COLS = [[null, 560, 2], [561, 760, 3], [761, 1000, 4], [1001, null, 5]]
// A frame with more products than the row has columns takes the whole row and lays its cards out
// in the row's column count, or one fewer or (from 4 columns up) one more, whichever leaves the
// fewest empty cells: 6 products on a 5-column screen sit in one row, not five and one.
function innerCols(n, cols) {
  if (n <= cols) return n
  const opts = [cols, cols >= 4 ? cols + 1 : 0, cols - 1 >= 2 ? cols - 1 : 0].filter(Boolean)
  const holes = c => (c - (n % c)) % c
  return opts.reduce((best, c) => (holes(c) < holes(best) ? c : best))
}
const FLOW_CSS = FLOW_COLS.map(([lo, hi, cols]) => {
  const rules = [`.biz-flow{grid-template-columns:repeat(${cols},minmax(0,1fr))}`]
  // beside a frame narrower than the row, lone products are placed after the frames and
  // backfill the cells they leave, so no hole opens mid-list; a phone keeps the page order
  if (cols > 2) rules.push('.biz-flow>.biz-card{order:1}')
  for (let n = 2; n <= FLOW_MAX; n++) {
    rules.push(`.biz-sub--${n}{grid-column:span ${Math.min(n, cols)}}.biz-sub--${n}>.biz-grid{grid-template-columns:repeat(${innerCols(n, cols)},minmax(0,1fr))}`)
  }
  const q = [lo && `(min-width:${lo}px)`, hi && `(max-width:${hi}px)`].filter(Boolean).join(' and ')
  return `    @media ${q}{${rules.join('')}}`
}).join('\n')

const CSS = `
    .biz{max-width:1200px;margin:0 auto;padding:12px 16px 48px;color:#14233A}
    .biz :focus-visible{outline:3px solid #1B6FD1;outline-offset:2px}
    .biz h2{font-size:1.3rem;line-height:1.3;color:#0C2340;margin:32px 0 12px;font-weight:800}
    .biz-crumbs ol{display:flex;flex-wrap:wrap;align-items:center;list-style:none;margin:0;padding:0;font-size:.88rem;color:#5E6E82}
    .biz-crumbs li{display:flex;align-items:center}
    .biz-crumbs li+li::before{content:"›";margin:0 8px;color:#9AA6B5}
    .biz-crumbs a{display:inline-flex;align-items:center;min-height:44px;color:#1B6FD1;text-decoration:none}
    .biz-head h1{font-size:clamp(1.5rem,4.6vw,2.25rem);line-height:1.25;color:#0C2340;margin:0 0 8px;font-weight:800}
    .biz-lead{font-size:1.05rem;line-height:1.7;margin:0 0 14px;max-width:820px}
    .biz-facts{display:flex;flex-wrap:wrap;gap:8px;list-style:none;margin:0 0 22px;padding:0}
    .biz-facts li{display:flex;align-items:center;gap:8px;min-height:40px;padding:6px 14px;border-radius:999px;background:#F3F6FA;font-size:.88rem}
    .biz-facts i{color:#1B6FD1}
    .biz-facts .is-gold{background:#FFF4DB;padding:0}
    .biz-facts .is-gold a{display:flex;align-items:center;gap:8px;min-height:44px;padding:0 14px;color:#0C2340;text-decoration:none;font-weight:700}
    .biz-facts .is-gold i{color:#C98A00}
    @media (max-width:560px){
      .biz-head h1{margin-bottom:6px}
      .biz-lead{font-size:.98rem;line-height:1.6;margin-bottom:12px}
      .biz-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-bottom:16px}
      .biz-facts li{min-height:44px;padding:6px 10px;border-radius:12px;font-size:.78rem;line-height:1.3;gap:6px}
      .biz-facts .is-gold a{padding:0 10px;font-size:.78rem}
    }
    .biz-kit{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,320px);grid-template-areas:"head foot" "more foot";gap:8px 28px;align-items:start;background:#0C2340;color:#fff;border-radius:20px;padding:20px;margin:0 0 8px}
    .biz-kit__head{grid-area:head}
    .biz-kit__foot{grid-area:foot}
    .biz-kit__more{grid-area:more}
    @media (max-width:760px){.biz-kit{grid-template-columns:minmax(0,1fr);grid-template-areas:"head" "foot" "more";padding:16px}}
    @media (min-width:1000px){.biz-kit__list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:24px}}
    .biz .biz-kit h2{color:#fff;margin:0 0 6px;font-size:1.25rem}
    .biz-kit__head p{margin:0;color:#D6E0EA;line-height:1.6}
    .biz-kit__more summary{display:flex;align-items:center;gap:8px;min-height:44px;cursor:pointer;color:#FFD37A;font-weight:700;list-style:none}
    .biz-kit__more summary::-webkit-details-marker{display:none}
    .biz-kit__more summary::after{content:"+";font-size:1.3rem;font-weight:400}
    .biz-kit__more[open] summary::after{content:"−"}
    .biz-kit__list{list-style:none;margin:0;padding:0}
    .biz-kit__list li{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid rgba(255,255,255,.12);line-height:1.45}
    .biz-kit__list a{color:#fff}
    .biz-kit__list span{white-space:nowrap;color:#D6E0EA}
    .biz-kit__foot{display:grid;gap:10px}
    .biz-kit__sum{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px}
    .biz-kit__sum b{font-size:1.6rem;font-weight:800}
    .biz-kit__sum small{color:#D6E0EA}
    .biz-kit__promises{list-style:none;margin:0;padding:0;color:#E8EEF5;font-size:.9rem}
    .biz-kit__promises li{padding:3px 0}
    .biz-kit__promises li::before{content:"✓";color:#FFB020;font-weight:800;margin-left:8px}
    .biz-btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:48px;padding:0 18px;border:0;border-radius:999px;font:inherit;font-weight:800;font-size:1rem;text-decoration:none;cursor:pointer;text-align:center}
    .biz-btn--gold{background:#FFB020;color:#071A31}
    .biz-btn--ghost{background:transparent;color:#fff;border:1.5px solid rgba(255,255,255,.55)}
    .biz-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px;list-style:none;margin:0;padding:0}
    .biz-flow{display:grid;grid-auto-flow:row dense;gap:14px;list-style:none;margin:0;padding:0}
    @media (max-width:560px){.biz-flow{gap:10px}}
    @media (max-width:560px){.biz-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}}
    .biz-card{display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px;background:#fff;border:1px solid rgba(12,35,64,.08);border-radius:20px;box-shadow:-1px 2px 4px rgba(7,26,49,.05),-2px 6px 14px -8px rgba(7,26,49,.12)}
    .biz-card__img{display:grid;place-items:center;aspect-ratio:1;border-radius:14px;background:#F3F6FA;overflow:hidden}
    .biz-card__img picture{display:contents}
    .biz-card__img img{width:auto;height:auto;max-width:84%;max-height:84%;object-fit:contain;border-radius:8px}
    .biz-card__name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.7em;color:#14233A;text-decoration:none;font-weight:600;font-size:.92rem;line-height:1.35}
${FLOW_CSS}
    .biz-sub{display:flex;flex-direction:column;min-width:0;border:2px solid #4FA3E3;border-radius:24px;background:#EEF6FD;overflow:hidden}
    .biz-sub__head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 16px 8px 8px;background:#4FA3E3;color:#071A31}
    .biz-sub__head h3{margin:0;font-size:1.08rem;font-weight:800;color:#071A31}
    .biz-sub__all{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 16px;border-radius:999px;background:#fff;color:#0C2340;font-weight:800;font-size:.9rem;text-decoration:none;white-space:nowrap}
    .biz-sub__all i{font-size:.7em}
    .biz-sub>.biz-grid{flex:1;padding:12px;align-items:start}
    @media (max-width:560px){.biz-sub>.biz-grid{padding:10px 8px}}
    .biz-card__sub{display:flex;align-items:center;gap:5px;min-height:44px;margin:-6px 0 -10px;color:#1B6FD1;font-weight:700;font-size:.8rem;text-decoration:none;line-height:1.2}
    .biz-card__sub i{font-size:.65em}
    .biz-card__price{margin-top:auto;font-weight:800;font-size:1.1rem;color:#0C2340}
    .biz-card__price small{font-weight:500;font-size:.72rem;color:#5E6E82}
    .biz-card__price s{color:#9AA6B5;font-weight:500;font-size:.85rem}
    .biz-add{width:100%;min-height:44px;border:0;border-radius:999px;background:#FFB020;color:#071A31;font:inherit;font-weight:800;font-size:.95rem;cursor:pointer}
    .biz-qty{display:flex;align-items:center;justify-content:space-between;min-height:44px;border-radius:999px;background:#E6F1FB}
    .biz-q{width:44px;height:44px;border:0;border-radius:999px;background:#fff;color:#1B6FD1;font-family:inherit;font-size:1.4rem;font-weight:700;line-height:1;cursor:pointer}
    .biz-qty__n{font-weight:800;color:#0C2340}
    .biz-add[hidden],.biz-qty[hidden],.biz-bar[hidden]{display:none!important}
    .biz-links{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px}
    .biz-links>li{display:flex}
    .biz-store,.biz-seg{flex:1;display:flex;align-items:center;gap:12px;min-height:64px;padding:12px 14px;border-radius:16px;background:#F3F6FA;color:#14233A;text-decoration:none}
    .biz-store>i,.biz-seg>i:first-child{flex:none;display:grid;place-items:center;width:44px;height:44px;border-radius:999px;background:#fff;color:#0B3D91;font-size:1.1rem}
    .biz-store__txt,.biz-seg__txt{flex:1;min-width:0;display:grid;gap:2px}
    .biz-store__txt small,.biz-seg__txt small{color:#5E6E82;line-height:1.4}
    .biz-store__go{color:#1B6FD1;font-weight:700;font-size:.85rem;white-space:nowrap}
    .biz-seg{align-items:flex-start;min-height:88px;background:#fff;border:1px solid rgba(12,35,64,.1)}
    .biz-seg b{font-size:1.05rem;color:#0C2340}
    .biz-seg em{font-style:normal;font-size:.82rem;color:#1B6FD1;font-weight:700}
    .biz-seg__go{align-self:center;color:#1B6FD1}
    .biz-guide{margin:28px 0 0;padding:14px 16px;border:1px dashed #C9D6E4;border-radius:16px;line-height:1.7}
    .biz-guide a{color:#1B6FD1;text-decoration:underline}
    .biz-guide i{color:#1B6FD1;margin-left:6px}
    .biz-intro{margin:10px 0 0;max-width:68ch;color:#44506A;line-height:1.8}
    .biz-copy{margin-top:34px;max-width:76ch}
    .biz-copy h2{margin:0 0 10px}
    .biz-copy p,.biz-copy li{color:#44506A;line-height:1.8}
    .biz-copy ul{margin:8px 0 0;padding-inline-start:20px}
    .biz-copy a,.biz-intro a{color:#1B6FD1;font-weight:600}
    .biz-faq details{margin-bottom:8px;background:#fff;border:1px solid #E3E7EE;border-radius:12px}
    .biz-faq summary{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:44px;padding:10px 14px;cursor:pointer;font-weight:700;list-style:none}
    .biz-faq summary::-webkit-details-marker{display:none}
    .biz-faq summary::after{content:"+";color:#1B6FD1;font-size:1.3rem;font-weight:400}
    .biz-faq details[open] summary::after{content:"−"}
    .biz-faq p{margin:0;padding:0 14px 14px;color:#44506A;line-height:1.7}
    .biz-bar{position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:60;width:min(760px,calc(100% - 24px))}
    .biz-bar__in{display:flex;align-items:center;gap:12px;padding:10px 16px 10px 10px;border-radius:20px;background:#0C2340;color:#fff;box-shadow:-20px 44px 90px -30px rgba(7,26,49,.45)}
    .biz-bar__txt{flex:1;display:grid;gap:2px;min-width:0}
    .biz-bar__txt span{font-size:.82rem;color:rgba(255,255,255,.82);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .biz-bar__go{display:flex;align-items:center;gap:6px;min-height:44px;padding:0 14px;border-radius:14px;background:#FFB020;color:#071A31;font-weight:800;font-size:.9rem;text-decoration:none;white-space:nowrap}
    @media (max-width:420px){.biz-bar__go small{display:none}}
    body.v4-has-cart{padding-bottom:84px}`

// the cart: ym_cart, the item shape of js/cart.js; the kit merges like the offer pages
const JS = `
    (function () {
      var MIN = 200, FREE = 2000;
      function get() { try { return JSON.parse(localStorage.getItem('ym_cart') || '[]') || []; } catch (e) { return []; } }
      function set(c) { try { localStorage.setItem('ym_cart', JSON.stringify(c)); } catch (e) {} }
      function fmt(v) { return '₪' + (Math.round(v * 100) / 100).toLocaleString('he-IL', { maximumFractionDigits: 2 }); }
      function find(c, id) { for (var i = 0; i < c.length; i++) if (c[i].id === id) return c[i]; return null; }
      function track(k, q) {
        var A = window.YMarketAnalytics, ev = { id: k.id, name: k.name, price: k.price, quantity: q };
        try { if (A && A.trackAddToCart) A.trackAddToCart(ev); } catch (e) {}
        try { if (A && A.fbAddToCart) A.fbAddToCart(ev); } catch (e) {}
      }
      function paint() {
        var c = get(), n = 0, sum = 0;
        c.forEach(function (i) { n += i.quantity || 0; sum += (i.price || 0) * (i.quantity || 0); });
        [].forEach.call(document.querySelectorAll('.biz-ctl'), function (ctl) {
          var p = JSON.parse(ctl.getAttribute('data-p')), it = find(c, p.id), q = it ? it.quantity : 0;
          ctl.querySelector('.biz-add').hidden = q > 0;
          ctl.querySelector('.biz-qty').hidden = !(q > 0);
          ctl.querySelector('.biz-qty__n').textContent = q;
        });
        if (window.YMarket && window.YMarket.updateCartBadge) window.YMarket.updateCartBadge();
        else { var b = document.getElementById('cartBadge'); if (b) b.textContent = n; }
        var bar = document.getElementById('bizBar'); if (!bar) return;
        bar.hidden = !n; document.body.classList.toggle('v4-has-cart', !!n);
        document.getElementById('bizBarCount').textContent = n + (n === 1 ? ' פריט' : ' פריטים');
        document.getElementById('bizBarSum').textContent = fmt(sum);
        document.getElementById('bizBarMsg').textContent = sum < MIN ? 'עוד ' + fmt(MIN - sum) + ' למינימום הזמנה'
          : sum < FREE ? '✓ מינימום · עוד ' + fmt(FREE - sum) + ' למשלוח חינם לכל הארץ' : '✓ משלוח חינם לכל הארץ';
      }
      document.addEventListener('click', function (e) {
        var btn = e.target.closest && e.target.closest('.biz-add, .biz-q'); if (!btn) return;
        var ctl = btn.closest('.biz-ctl'), p = JSON.parse(ctl.getAttribute('data-p')), c = get();
        var d = btn.classList.contains('biz-add') ? 1 : +btn.getAttribute('data-d'), it = find(c, p.id);
        if (!it && d > 0) { it = { id: p.id, name: p.name, price: p.price, unit: p.unit, imageUrl: p.imageUrl, slug: p.slug, quantity: 0 }; c.push(it); }
        if (it) { it.quantity += d; if (it.quantity <= 0) c = c.filter(function (x) { return x !== it; }); }
        set(c); paint();
        if (d > 0) track(p, 1);
        if (btn.classList.contains('biz-add')) ctl.querySelector('.biz-q[data-d="1"]').focus();
        else if (!find(get(), p.id)) ctl.querySelector('.biz-add').focus();
      });
      var kit = document.getElementById('bizKitAdd');
      if (kit) kit.addEventListener('click', function () {
        var KIT = JSON.parse(kit.getAttribute('data-kit')), c = get();
        KIT.forEach(function (k) {
          var ex = find(c, k.id);
          if (ex) ex.quantity = Math.max(ex.quantity, k.quantity);
          else c.push(Object.assign({}, k));
        });
        set(c); paint();
        KIT.forEach(function (k) { track(k, k.quantity); });
        try { if (window.YMarketAnalyst) window.YMarketAnalyst.track('offer_add', { meta: { offer: kit.getAttribute('data-offer'), from: 'business' } }); } catch (e) {}
        if (window.YMarket && window.YMarket.showToast) window.YMarket.showToast('הערכה נוספה לסל');
      });
      window.addEventListener('storage', function (e) { if (e.key === 'ym_cart') paint(); });
      // on a wide screen the kit list fills the space beside the buy box; on a phone it stays folded
      var more = document.querySelector('.biz-kit__more');
      if (more && window.matchMedia && window.matchMedia('(min-width: 761px)').matches) more.open = true;
      paint();
    })();`

const BAR = `
    <div class="biz-bar" id="bizBar" hidden>
      <div class="biz-bar__in">
        <div class="biz-bar__txt"><strong id="bizBarCount">0 פריטים</strong><span id="bizBarMsg"></span></div>
        <a href="/cart" class="biz-bar__go"><span id="bizBarSum">₪0</span><small>לפני מע״מ</small> · לסל ולתשלום</a>
      </div>
    </div>`

function crumbs(trail) {
  const items = trail.map((c, i) => i === trail.length - 1
    ? `<li aria-current="page">${esc(c.name)}</li>`
    : `<li><a href="${esc(c.path)}">${esc(c.name)}</a></li>`).join('')
  return `<nav class="biz-crumbs" aria-label="ניווט פירורי לחם"><ol>${items}</ol></nav>`
}
const breadcrumbLd = trail => ({
  '@type': 'BreadcrumbList',
  itemListElement: trail.map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c.name, item: SITE + c.path })),
})

function page({ title, description, canonicalPath, ogImage, ldGraph, main, withCart }) {
  const url = SITE + canonicalPath
  const fullTitle = `${title} | וואי מרקט`
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(fullTitle)}</title>
  <meta name="description" content="${esc(description)}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${url}">
  <link rel="icon" href="/favicon.ico">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="he_IL">
  <meta property="og:site_name" content="וואי מרקט">
  <meta property="og:title" content="${esc(fullTitle)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${url}">
${ogImage ? `  <meta property="og:image" content="${esc(absUrl(ogImage))}">\n` : ''}  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Heebo:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css">
  <link rel="stylesheet" href="/css/variables.css">
  <link rel="stylesheet" href="/css/base.css">
  <link rel="stylesheet" href="/css/components.css">
  <link rel="stylesheet" href="/css/layout.css">
  <link rel="stylesheet" href="/css/responsive.css">
  <link rel="stylesheet" href="/css/new-header.css?v=202604112025">
  <link rel="stylesheet" href="${HEADER_CSS_HREF}">
  <style>${CSS}
  </style>
  <script type="application/ld+json">${ld({ '@context': 'https://schema.org', '@graph': ldGraph })}</script>
</head>
<body>

${HEADER}

  <main class="biz" id="main-content">
${main}${withCart ? BAR : ''}
  </main>

${FOOTER}

  <script src="/js/main.min.js"></script>
  <script src="/js/analytics.min.js"></script>
${withCart ? `  <script>${JS}
  </script>\n` : ''}  <script src="/js/new-header-inject.js" defer></script>
  <script src="/js/search.js?v=2" defer></script>
</body>
</html>
`
}

// ---------------------------------------------------------------------------
function cartItem(p, link) {
  return { id: p.id, name: String(p.name || '').trim(), price: p.saleNis, unit: p.unit || '', imageUrl: p.imageUrl || '', slug: link.slug }
}

// The sub-category each product is shown under. An item listed in several takes its main
// one when another product on the page shares it, else the first one that is shared, else
// its main one. A sub-category with 2+ products on the page becomes a framed group. A segment
// can name sub-categories it prefers (preferSub), taken first whenever an item is listed in one.
function assignSubcats(products, prefer = []) {
  const cands = new Map(products.map(p => [p.id, subcatsOf(p)]))
  const count = new Map()
  for (const list of cands.values()) for (const s of list) count.set(s.id, (count.get(s.id) || 0) + 1)
  const pick = new Map()
  for (const p of products) {
    const list = cands.get(p.id)
    pick.set(p.id, list.find(s => prefer.includes(s.name)) || list.find(s => count.get(s.id) > 1) || list[0] || null)
  }
  return pick
}

// Products in page order, in one grid: a framed group per shared sub-category (at the rank of
// its best product) spans as many columns as it has products, up to a full row, and lone
// products, each with its sub-category link, fill the cells beside it.
function productBlocks(products, prefer) {
  const pick = assignSubcats(products, prefer)
  const members = new Map()
  for (const p of products) {
    const s = pick.get(p.id)
    if (s) members.set(s.id, [...(members.get(s.id) || []), p])
  }
  const cells = []
  const done = new Set()
  let idx = 0
  for (const p of products) {
    if (done.has(p.id)) continue
    const s = pick.get(p.id)
    const group = s && members.get(s.id).length > 1 ? members.get(s.id) : null
    if (!group) { done.add(p.id); cells.push(card(p, idx++, s)); continue }
    group.forEach(x => done.add(x.id))
    const hid = `bizSub${s.id}`
    cells.push(`
        <li class="biz-sub biz-sub--${Math.min(group.length, FLOW_MAX)}">
          <div class="biz-sub__head">
            <h3 id="${hid}">${esc(s.name)}</h3>
            <a class="biz-sub__all" href="${esc(s.href)}" aria-describedby="${hid}">לכל המבחר <i class="fas fa-chevron-left" aria-hidden="true"></i></a>
          </div>
          <ul class="biz-grid">${group.map(x => card(x, idx++, null).replace(/\n/g, '\n    ')).join('')}
          </ul>
        </li>`)
  }
  return `
      <ul class="biz-flow">${cells.join('')}
      </ul>`
}

function card(p, idx, sub) {
  const link = resolveLink(p)
  const name = String(p.name || '').trim()
  const promo = p.productStatus === 'on_sale' && p.originalPrice > p.saleNis
  const loading = idx < 4 ? 'loading="eager"' : 'loading="lazy"'
  return `
          <li class="biz-card">
            <a class="biz-card__img" href="${esc(link.href)}" tabindex="-1" aria-hidden="true">${pic(p.imageUrl, name, `width="200" height="200" ${loading} decoding="async"`)}</a>${sub ? `
            <a class="biz-card__sub" href="${esc(sub.href)}">${esc(sub.name)} <i class="fas fa-chevron-left" aria-hidden="true"></i></a>` : ''}
            <a class="biz-card__name" href="${esc(link.href)}">${esc(name)}</a>
            <div class="biz-card__price">${promo ? `<s>${money(p.originalPrice)}</s> ` : ''}${money(p.saleNis)} <small>לפני מע״מ</small></div>
            <div class="biz-ctl" data-p="${esc(JSON.stringify(cartItem(p, link)))}">
              <button type="button" class="biz-add" aria-label="${esc('הוספה לסל: ' + name)}">הוספה לסל</button>
              <div class="biz-qty" hidden>
                <button type="button" class="biz-q" data-d="-1" aria-label="${esc('אחד פחות: ' + name)}">−</button>
                <span class="biz-qty__n" aria-live="polite">0</span>
                <button type="button" class="biz-q" data-d="1" aria-label="${esc('עוד אחד: ' + name)}">+</button>
              </div>
            </div>
          </li>`
}

function kitBlock(seg) {
  if (!seg.offer) return { html: '', lines: 0 }
  const o = offerBySlug.get(seg.offer)
  if (!o) { warn(`${seg.slug}: offer "${seg.offer}" is not in offers.json — kit block left out`); return { html: '', lines: 0 } }
  const lines = []
  for (const { id, qty } of o.items) {
    const p = byId.get(id)
    const link = p && resolveLink(p)
    if (!p || !(p.saleNis > 0) || !link) { warn(`${seg.slug}: kit item ${id} has no price or page — kit block left out`); return { html: '', lines: 0 } }
    lines.push({ p, qty, link })
  }
  const net = Math.round(lines.reduce((s, l) => s + l.p.saleNis * l.qty, 0) * 100) / 100
  const name = String(o.title).split('—')[0].trim()
  const kitItems = lines.map(({ p, qty, link }) => Object.assign(cartItem(p, link), { quantity: qty }))
  const offerPage = exists(`offer/${o.slug}/index.html`)
  const rows = lines.map(({ p, qty, link }) => `
              <li><a href="${esc(link.href)}">${esc(String(p.name || '').trim())}</a><span>× ${qty}</span></li>`).join('')
  const html = `
    <section class="biz-kit" aria-labelledby="bizKitTitle">
      <div class="biz-kit__head">
        <h2 id="bizKitTitle">${esc(name)}</h2>
        <p>כל פריטי הערכה בלחיצה אחת. אפשר לשנות כמויות ולהוסיף מוצרים לפני התשלום.</p>
      </div>
      <div class="biz-kit__foot">
        <div class="biz-kit__sum"><span>סה״כ הערכה</span> <b>${money(net)}</b> <small>לפני מע״מ</small></div>
        <button type="button" class="biz-btn biz-btn--gold" id="bizKitAdd" data-offer="${esc(o.slug)}" data-kit="${esc(JSON.stringify(kitItems))}">להוסיף את הערכה לסל</button>
${offerPage ? `        <a class="biz-btn biz-btn--ghost" href="/offer/${esc(o.slug)}/">לפרטי הערכה</a>\n` : ''}        <ul class="biz-kit__promises">${KIT_PROMISES.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
      </div>
      <details class="biz-kit__more">
        <summary>מה בערכה · ${lines.length} מוצרים</summary>
        <ul class="biz-kit__list">${rows}
        </ul>
      </details>
    </section>
`
  return { html, lines: lines.length }
}

function storesBlock(seg) {
  const list = (seg.stores || []).filter(key => {
    const ok = STORES[key] && exists(`category/${key}/index.html`)
    if (!ok) warn(`${seg.slug}: store "${key}" has no store page — left out`)
    return ok
  })
  if (!list.length) return ''
  return `
    <section aria-labelledby="bizStores">
      <h2 id="bizStores">עוד מוצרים בחנויות האלה</h2>
      <ul class="biz-links">${list.map(key => {
    const s = STORES[key]
    return `
        <li><a class="biz-store" href="/category/${esc(key)}/"><i class="fas ${esc(s.icon || 'fa-store')}" aria-hidden="true"></i><span class="biz-store__txt"><b>${esc(s.name)}</b><small>${esc(s.tagline || '')}</small></span><span class="biz-store__go">לכל החנות <i class="fas fa-chevron-left" aria-hidden="true"></i></span></a></li>`
  }).join('')}
      </ul>
    </section>
`
}

function guideBlock(seg) {
  const guides = (seg.guides || []).filter(g => {
    const rel = g.href.replace(/^\//, '').replace(/[?#].*$/, '')
    const ok = exists(rel + '.html') || exists(rel) || exists(rel + '/index.html')
    if (!ok) warn(`${seg.slug}: guide ${g.href} not found — left out`)
    return ok
  })
  if (!guides.length) return ''
  const a = g => `<a href="${esc(g.href)}">${esc(g.text)}</a>`
  const text = guides.length === 1
    ? `המדריך ${a(guides[0])} מסביר איך לבחור.`
    : `המדריכים ${guides.slice(0, -1).map(a).join(', ')} ו${a(guides[guides.length - 1])} מסבירים איך לבחור.`
  return `
    <p class="biz-guide"><i class="fas fa-book-open" aria-hidden="true"></i>רוצים לקרוא לפני שבוחרים? ${text}</p>
`
}

function faqBlock(seg) {
  const list = (cfg.sharedFaq || []).concat(seg.faq || []).slice(0, 3)
  if (!list.length) return ''
  return `
    <section class="biz-faq" aria-labelledby="bizFaq">
      <h2 id="bizFaq">שאלות נפוצות</h2>${list.map(f => `
      <details>
        <summary>${esc(f.q)}</summary>
        <p>${esc(f.a)}</p>
      </details>`).join('')}
    </section>
`
}

function segmentProducts(seg) {
  const seen = new Set()
  const out = []
  for (const id of seg.items || []) {
    if (seen.has(id)) continue
    seen.add(id)
    const p = byId.get(id)
    const why = blocker(p)
    if (why) { warn(`${seg.slug}: item ${id} skipped (${why})`); continue }
    out.push(p)
  }
  if (!out.length) throw new Error(`business: ${seg.slug} has no product that can be shown`)
  return out
}

function buildSegment(seg, products) {
  const canonicalPath = `/${OUT_DIR}/${seg.slug}/`
  const trail = [{ name: 'דף הבית', path: '/' }, { name: 'לפי סוג עסק', path: `/${OUT_DIR}/` }, { name: seg.name, path: canonicalPath }]
  const kit = kitBlock(seg)
  // one ItemList entry per product page (variant options share their group's page)
  const pages = []
  const seenPage = new Set()
  for (const p of products) {
    const link = resolveLink(p)
    if (seenPage.has(link.page)) continue
    seenPage.add(link.page)
    pages.push({ url: SITE + link.page, name: link.pageName })
  }
  const ldGraph = [
    breadcrumbLd(trail),
    { '@type': 'ItemList', name: seg.h1, numberOfItems: pages.length, itemListElement: pages.map((x, i) => ({ '@type': 'ListItem', position: i + 1, url: x.url, name: x.name })) },
  ]
  const main = `    ${crumbs(trail)}
    <header class="biz-head">
      <h1>${esc(seg.h1)}</h1>
      <p class="biz-lead">${esc(seg.lead)}</p>${FACTS}
    </header>
${kit.html}
    <section aria-labelledby="bizItems">
      <h2 id="bizItems">בוחרים ומוסיפים לסל</h2>
${productBlocks(products, seg.preferSub)}
    </section>
${storesBlock(seg)}${guideBlock(seg)}${faqBlock(seg)}`
  const html = page({
    title: seg.title, description: seg.description, canonicalPath,
    ogImage: products[0].imageUrl || '', ldGraph, main, withCart: true,
  })
  return { html, kit: kit.lines > 0 }
}

function buildHub(rows) {
  const hub = cfg.hub || {}
  const canonicalPath = `/${OUT_DIR}/`
  const trail = [{ name: 'דף הבית', path: '/' }, { name: 'לפי סוג עסק', path: canonicalPath }]
  const entries = rows.map(r => ({
    href: `/${OUT_DIR}/${r.seg.slug}/`, name: r.seg.name, icon: r.seg.icon, blurb: r.seg.blurb,
    meta: `${r.count} מוצרים${r.kit ? ' · ערכה מוכנה' : ''}`,
  }))
  for (const x of hub.extra || []) {
    const rel = x.href.replace(/^\//, '').replace(/[?#].*$/, '')
    if (!(exists(rel + 'index.html') || exists(rel + '/index.html') || exists(rel + '.html'))) { warn(`hub: ${x.href} not found — left out`); continue }
    entries.push({ href: x.href, name: x.name, icon: x.icon, blurb: x.blurb, meta: '' })
  }
  const hubFaq = (hub.faq || []).filter(x => x && x.q && x.a)
  const ldGraph = [
    breadcrumbLd(trail),
    { '@type': 'ItemList', name: hub.h1, numberOfItems: entries.length, itemListElement: entries.map((e, i) => ({ '@type': 'ListItem', position: i + 1, url: SITE + e.href, name: e.name })) },
  ]
  if (hubFaq.length) ldGraph.push({ '@type': 'FAQPage', mainEntity: hubFaq.map(x => ({ '@type': 'Question', name: x.q, acceptedAnswer: { '@type': 'Answer', text: x.a } })) })
  // the hub's own copy (data/business-segments.json → hub.intro / sections / faq): paragraphs are
  // plain text, with [label](/path) for an internal link; anything else is escaped
  const para = t => esc(t).replace(/\[([^\]]+)\]\((\/[^)\s]*)\)/g, (m, label, href) => `<a href="${href}">${label}</a>`)
  const intro = (hub.intro || []).map(t => `
      <p class="biz-intro">${para(t)}</p>`).join('')
  const sections = (hub.sections || []).filter(x => x && x.h2).map((x, i) => `
    <section class="biz-copy" aria-labelledby="bizCopy${i}">
      <h2 id="bizCopy${i}">${esc(x.h2)}</h2>${(x.paragraphs || []).map(t => `
      <p>${para(t)}</p>`).join('')}${(x.list || []).length ? `
      <ul>${x.list.map(t => `
        <li>${para(t)}</li>`).join('')}
      </ul>` : ''}
    </section>`).join('')
  const faqHtml = hubFaq.length ? `
    <section class="biz-faq" aria-labelledby="bizFaq">
      <h2 id="bizFaq">${esc(hub.faqTitle || 'שאלות נפוצות')}</h2>${hubFaq.map(x => `
      <details>
        <summary>${esc(x.q)}</summary>
        <p>${para(x.a)}</p>
      </details>`).join('')}
    </section>` : ''
  const main = `    ${crumbs(trail)}
    <header class="biz-head">
      <h1>${esc(hub.h1)}</h1>
      <p class="biz-lead">${esc(hub.lead)}</p>${intro}${FACTS}
    </header>
    <section aria-label="סוגי עסקים">
      <ul class="biz-links">${entries.map(e => `
        <li><a class="biz-seg" href="${esc(e.href)}"><i class="fas ${esc(e.icon || 'fa-store')}" aria-hidden="true"></i><span class="biz-seg__txt"><b>${esc(e.name)}</b><small>${esc(e.blurb || '')}</small>${e.meta ? `<em>${esc(e.meta)}</em>` : ''}</span><i class="fas fa-chevron-left biz-seg__go" aria-hidden="true"></i></a></li>`).join('')}
      </ul>
    </section>
${sections}${faqHtml}
`
  return page({ title: hub.title, description: hub.description, canonicalPath, ogImage: rows[0] && rows[0].ogImage, ldGraph, main, withCart: false })
}

function writeIfChanged(rel, html) {
  const file = path.join(ROOT, rel)
  let old = null
  try { old = fs.readFileSync(file, 'utf8') } catch (e) { old = null }
  if (old === html) return false
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, html, 'utf8')
  return true
}

// ---------------------------------------------------------------------------
const rows = []
let written = 0, unchanged = 0, cards = 0, kits = 0
for (const seg of cfg.segments || []) {
  const products = segmentProducts(seg)
  const { html, kit } = buildSegment(seg, products)
  if (writeIfChanged(`${OUT_DIR}/${seg.slug}/index.html`, html)) written++; else unchanged++
  rows.push({ seg, count: products.length, kit, ogImage: products[0].imageUrl || '' })
  cards += products.length
  if (kit) kits++
}
if (writeIfChanged(`${OUT_DIR}/index.html`, buildHub(rows))) written++; else unchanged++

for (const w of warnings) console.error(`business: ${w}`)
console.log(`business: ${rows.length + 1} page(s) (hub + ${rows.length} segments), ${cards} product cards, ${kits} kits — ${written} written, ${unchanged} unchanged${warnings.length ? `, ${warnings.length} warning(s)` : ''}`)
