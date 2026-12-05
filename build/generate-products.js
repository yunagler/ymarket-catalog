#!/usr/bin/env node
/**
 * Generate individual product HTML pages from products.json
 * Uses directory-based clean URLs: /products/{slug}/index.html
 * So URL is /products/{slug}/ (no .html extension)
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.join(__dirname, '..');
const PRODUCTS_DIR = path.join(ROOT_DIR, 'products');
const DATA_PATH = path.join(ROOT_DIR, 'data', 'products.json');
const SITE_URL = 'https://ymarket.co.il';

// Load header from single source of truth
const SITE_HEADER = fs.readFileSync(path.join(ROOT_DIR, 'includes', 'site-header.html'), 'utf-8').trim();
// Footer from its single source of truth too (the same text build_footer.py stamps into
// every page) — the inline copy this generator used to emit drifted from the live footer.
const SITE_FOOTER = fs.readFileSync(path.join(ROOT_DIR, 'includes', 'site-footer.html'), 'utf-8').trimEnd();
// Header CSS link: reuse the cache-busting version build_header_css.py last stamped on
// index.html, so a regeneration does not strip it from every product page.
const HEADER_CSS_HREF = (() => {
  try {
    const m = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf-8').match(/\/css\/site-header\.css\?v=[\w.-]+/);
    return m ? m[0] : '/css/site-header.css';
  } catch (e) { return '/css/site-header.css'; }
})();
// CRM texts pass through the site's copy policy (no invented numbers, correct delivery
// times, no blanket certifications) — see build/catalog-copy-policy.js.
const { sanitizeCatalog } = require('./catalog-copy-policy');

// Cross-sell rails at the bottom of every product page (Yuval 06/12/2026): under the
// same-category rail, three more rails from three OTHER stores, each linking to its store.
// Which stores, and which items, come from data/store-crosssell.json — built from CRM
// invoices (stores the same business customers also buy from; their most-bought items).
const readJson = (rel, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf-8')); } catch (e) { return fallback; }
};
const STORES_META = (readJson('data/stores-meta.json', {}).stores) || {};
const XSELL_DATA = readJson('data/store-crosssell.json', {});
const STORE_XSELL = XSELL_DATA.stores || {};
const XSELL_DEFAULT = XSELL_DATA.default || [];  // for items that sit in no store
const NO_PHOTO_IDS = new Set((readJson('data/no-photo.json', {}).ids) || []);
// Filled in main(): variant group id -> the card that stands for the whole group
// (its members' own pages are redirect stubs, so a rail links to the group page).
const GROUP_CARDS = new Map();
// Product -> store (root category seoSlug, the key used in stores-meta.json), built once.
let _storeIndex = null;
function storeIndex(categories, allProducts) {
  if (_storeIndex) return _storeIndex;
  const catById = new Map(categories.map(c => [c.id, c]));
  const catBySlug = new Map(categories.map(c => [c.slug, c]));
  const storeOf = new Map();
  const rootByStore = new Map();
  for (const p of allProducts) {
    let c = catBySlug.get(p.categorySlug);
    while (c && c.parentId) c = catById.get(c.parentId);
    if (c && c.seoSlug) { storeOf.set(p.id, c.seoSlug); rootByStore.set(c.seoSlug, c); }
  }
  _storeIndex = { storeOf, rootByStore, byId: new Map(allProducts.map(p => [p.id, p])) };
  return _storeIndex;
}
// One product card for every rail at the bottom of a product page.
function railCardHtml(it) {
  const thumb = webpVariant(it.img, '-thumb.webp');
  const fallbackText = encodeURIComponent((it.name || '').substring(0, 15)).replace(/'/g, '%27');
  return `
    <div class="product-card"${it.id ? ` data-id="${it.id}"` : ''}${it.gid != null ? ` data-group="${it.gid}"` : ''}>
      <div class="product-card__image">
        <a href="${it.href}" aria-label="${escAttr(it.name)}">
          <picture>
            <source srcset="${thumb}" type="image/webp">
            <img src="${it.img}" alt="${escAttr(it.name)}" loading="lazy" width="258" height="258"
                 onerror="this.onerror=null;var s=this.parentElement.querySelector('source');if(s)s.remove();this.src='https://placehold.co/300x300/f0f2f5/5a6577?text=${fallbackText}'">
          </picture>
        </a>
      </div>
      <div class="product-card__body">
        <h3 class="product-card__name"><a href="${it.href}">${it.name}</a></h3>
        ${it.price ? `<div class="product-card__price">${it.from ? 'מ-' : ''}${formatPrice(it.price)}</div>` : ''}
      </div>
    </div>`;
}
// A rail: optional heading row with a "see all" link, the scroller, and desktop arrows.
function railHtml({ headTag = 'h2', title, sub = '', moreHref, moreText, cards }) {
  return `
        <div class="rail-head">
          <${headTag} class="rail-title">${title}${sub ? `<span class="rail-sub">${sub}</span>` : ''}</${headTag}>
          ${moreHref ? `<a class="rail-more" href="${moreHref}">${moreText} <i class="fas fa-chevron-left" aria-hidden="true"></i></a>` : ''}
        </div>
        <div class="rail">
          <button type="button" class="rail-btn rail-btn--prev" data-dir="1" aria-label="הקודם"><i class="fas fa-chevron-right" aria-hidden="true"></i></button>
          <div class="related-products__grid">${cards}</div>
          <button type="button" class="rail-btn rail-btn--next" data-dir="-1" aria-label="הבא"><i class="fas fa-chevron-left" aria-hidden="true"></i></button>
        </div>`;
}

// ---------------------------------------------------------------------------
// Title / meta-description rules for every product page (and variant-group page).
// ---------------------------------------------------------------------------
const BRAND = 'וואי מרקט';
const TITLE_SUFFIX = ` | ${BRAND}`;
const TITLE_MAX = 65;
const META_MIN = 70;
const META_MAX = 160;
// A curated seo.metaDesc this long beats the product-copy.json override.
const META_CURATED_KEEP = 110;
// Delivery wording for meta fallbacks — the only zone we promise 24–72h (see
// legal/shipping.html and DELIVERY_SHORT in catalog-copy-policy.js).
const DELIVERY_META = '24–72 שעות בגוש דן ובמרכז';

// Attribute-safe text. Hebrew abbreviations (מ"ל, ס"מ, ק"ג) carry a literal quote, and
// writing them raw into content="..." ended the attribute early: 106 pages were serving
// meta descriptions cut off at the first מ"ל. Existing entities are left alone.
function escAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&(?!(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Cut `s` to at most `max` chars on a word boundary, then drop whatever dangles at the
// end (separators, an unclosed parenthesis). Never cuts mid-word, never adds "...".
function trimWords(s, max) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  let cut = s.slice(0, max + 1);
  const sp = cut.lastIndexOf(' ');
  cut = sp > 0 ? cut.slice(0, sp) : s.slice(0, max);
  for (let guard = 0; guard < 5; guard++) {
    const before = cut;
    const opens = (cut.match(/\(/g) || []).length, closes = (cut.match(/\)/g) || []).length;
    if (opens > closes) cut = cut.slice(0, cut.lastIndexOf('('));
    cut = cut.replace(/[\s|\-–—,:;·/+*]+$/u, '').trim();
    if (cut === before) break;
  }
  return cut;
}

// Remove any brand tail the CRM put on a title ("| YMARKET", "- וואי מרקט", bare "YMARKET").
function stripBrand(t) {
  let s = String(t || '').trim();
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(/\s*[|\-–—·]\s*(?:YMARKET|Y-?MARKET|וואי\s*מרקט)\s*$/i, '')
      // a whole trailing segment that only points at us: "| מחיר סיטונאי בוואי מרקט"
      .replace(/\s+[|—–]\s+[^|—–]*\sב-?(?:YMARKET|וואי\s*מרקט)\s*$/i, '')
      .replace(/(?:^|\s+)(?:YMARKET|וואי\s*מרקט)\s*$/i, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s.replace(/[\s|\-–—,]+$/u, '').trim();
}

// "<product part> | וואי מרקט", ≤ 65 chars. When the product part is too long, first drop
// trailing " | …" / " — …" descriptor segments (e.g. "| ציוד משרדי בסיטונאות"), and only
// then cut on a word boundary — the product name is the part worth keeping.
function brandTitle(raw, fallbackName) {
  const budget = TITLE_MAX - TITLE_SUFFIX.length;
  const clean = t => stripBrand(String(t || '').replace(/\s+/g, ' '));
  let base = clean(raw) || clean(fallbackName) || BRAND;
  while (base.length > budget) {
    const m = base.match(/^(.*\S)\s+[|—–]\s+[^|—–]+$/u);
    if (!m || m[1].length < 8) break;
    base = m[1].trim();
  }
  if (base.length > budget) base = trimWords(base, budget);
  return base + TITLE_SUFFIX;
}

function fallbackMeta(name, categoryName) {
  const cat = (categoryName || '').trim();
  const mid = cat ? `${cat} לעסקים במחירי סיטונאות` : 'לעסקים במחירי סיטונאות';
  return `${String(name || '').trim()}. ${mid}, משלוח ${DELIVERY_META}. ${BRAND}`;
}

// Final meta description: product-copy.json metaDesc (vetted, wins) → curated seo.metaDesc (70+)
// → factual fallback. Anything under 70 chars is discarded. (Many older CRM seo.metaDesc carry
// claims we removed on 30/09 — the vetted copy must win over them.)
function pickMetaDesc({ curated, copyMeta, name, categoryName }) {
  const c = (curated || '').trim();
  const cp = (copyMeta || '').trim();
  let out;
  if (cp.length >= META_MIN) out = cp;
  else if (c.length >= META_MIN) out = c;
  else out = fallbackMeta(name, categoryName);
  out = out.replace(/\s+/g, ' ');
  if (out.length > META_MAX) {
    // Prefer ending on a full sentence (keeps "וואי מרקט" whole); else cut on a word.
    const end = out.slice(0, META_MAX).lastIndexOf('.');
    out = end >= 100 ? out.slice(0, end + 1) : trimWords(out, META_MAX);
  }
  if (out.length < META_MIN) out = trimWords(fallbackMeta(name, categoryName), META_MAX);
  return out;
}

// Curated copy overrides written by the copy pipeline: { "<product id>": { short, metaDesc } }.
// Missing or unreadable file (e.g. mid-write by another process) = no overrides.
// Hand-tuned SEO titles keyed by product/group seoSlug (data/seo-overrides.json → "products").
// They win over the CRM title (seo.title / group.seoTitle).
const SEO_OVERRIDES_PATH = path.join(ROOT_DIR, 'data', 'seo-overrides.json');
const PRODUCT_SEO_OVERRIDES = (fs.existsSync(SEO_OVERRIDES_PATH) && JSON.parse(fs.readFileSync(SEO_OVERRIDES_PATH, 'utf-8')).products) || {};

const PRODUCT_COPY_PATH = path.join(ROOT_DIR, 'data', 'product-copy.json');
const PRODUCT_COPY = (() => {
  if (!fs.existsSync(PRODUCT_COPY_PATH)) return {};
  try {
    const j = JSON.parse(fs.readFileSync(PRODUCT_COPY_PATH, 'utf-8').replace(/^﻿/, ''));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (e) {
    console.warn(`Warning: could not parse ${PRODUCT_COPY_PATH} (${e.message}) — copy overrides skipped.`);
    return {};
  }
})();

// A CRM description counts as missing when it is empty, short, or just the
// "<name> - <category>" template.
function isGenericDescription(desc, name, categoryName) {
  const d = String(desc || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  if (d.length < 60) return true;
  return d === `${name} - ${categoryName}`.trim();
}

// Render the legacy `technicalDesc` field. It is stored as a JSON string like
// [{"label":"...","value":"..."}]. Older code printed it raw, leaking JSON onto
// the page. Parse it into a real spec table; fall back to plain text if not JSON.
function renderTechSpecs(technicalDesc) {
  const wrapOpen = '<div class="product-description" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px 20px;margin-top:1rem;"><h3 style="font-size:1rem;margin-bottom:0.5rem;"><i class="fas fa-clipboard-list" style="color:var(--color-primary,#1B3A5C);margin-left:6px;"></i>מפרט טכני</h3>';
  const wrapClose = '</div>';
  let specs = null;
  try {
    const parsed = JSON.parse(technicalDesc);
    if (Array.isArray(parsed) && parsed.length && parsed[0] && 'label' in parsed[0]) specs = parsed;
  } catch (e) { /* not JSON, treat as text */ }
  if (specs) {
    const rows = specs.map(s =>
      `<tr><td style="font-weight:600;padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#1B3A5C;white-space:nowrap">${s.label}</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#4b5563">${s.value}</td></tr>`
    ).join('');
    return `${wrapOpen}<table style="width:100%;border-collapse:collapse;font-size:0.9rem;line-height:1.7">${rows}</table>${wrapClose}`;
  }
  return `${wrapOpen}<p style="white-space:pre-line;color:var(--color-text-secondary,#4b5563);font-size:0.9rem;line-height:1.7">${technicalDesc}</p>${wrapClose}`;
}

function formatPrice(price) {
  return new Intl.NumberFormat('he-IL', {
    style: 'currency', currency: 'ILS',
    minimumFractionDigits: 0, maximumFractionDigits: 2
  }).format(price);
}

// Catalog prices are net (B2B convention). Google Shopping requires tax-inclusive
// prices outside the US/Canada AND requires the feed price to match what this page
// shows — so every price on the page is published alongside its gross figure, and
// the Product schema carries the gross one. Keep this in step with VAT_RATE in
// crm-app/scripts/generate-meta-feed.mjs.
const VAT_RATE = 0.18;
const withVat = net => Math.round(net * (1 + VAT_RATE) * 100) / 100;

// Swap a .jpg URL for its webp sibling, keeping any ?v= cache-buster intact.
// products.json now versions image URLs (…/500.jpg?v=1772916497420), and a plain
// `.replace(/\.jpg$/)` no longer matches — which silently left <source
// type="image/webp"> pointing at the JPG on every page.
function webpVariant(jpgUrl, suffix = '.webp') {
  if (!jpgUrl) return jpgUrl;
  const [file, query] = String(jpgUrl).split('?');
  if (!/\.jpg$/i.test(file)) return jpgUrl;
  return file.replace(/\.jpg$/i, suffix) + (query ? `?${query}` : '');
}
function vatLine(net) {
  if (!net) return '';
  return `<div class="product-pricing__vat" style="color:var(--color-text-secondary,#6b7280);font-size:var(--fs-sm)">${formatPrice(withVat(net))} כולל מע״מ</div>`;
}

// Resolve the correct category URL path using seoSlug when available
function getCategoryUrl(product, categories) {
  if (!product.categorySlug) return '/catalog';
  // Find the category in the data
  const cat = categories.find(c => c.slug === product.categorySlug);
  if (cat && cat.seoSlug) {
    // Build parent chain for nested categories
    const slugs = [];
    let current = cat;
    while (current && current.parentId) {
      const parent = categories.find(c => c.id === current.parentId);
      if (parent) {
        slugs.unshift(parent.seoSlug || parent.slug);
        current = parent;
      } else break;
    }
    slugs.push(cat.seoSlug);
    return '/category/' + slugs.join('/') + '/';
  }
  return '/category/' + product.categorySlug + '/';
}

// Build full parent chain for a category (for breadcrumbs)
function getParentChain(cat, categories) {
  const chain = [];
  let current = cat;
  while (current && current.parentId) {
    const parent = categories.find(c => c.id === current.parentId);
    if (parent) {
      chain.unshift(parent);
      current = parent;
    } else break;
  }
  return chain;
}

/**
 * Image path for a product, with a fallback that actually resolves.
 *
 * This used to fall back to `/items/<id>.jpg`, guessing a path from the CRM's internal
 * item id — but image files are named by rivhitItemId, which is a different number. The
 * guess therefore 404'd every time it was used, and it fed og:image and the JSON-LD
 * `image` field too, so an item without a photo advertised a broken image to Google and
 * to every social preview. 37 items were in that state.
 *
 * The placeholder is named .jpg so webpVariant() derives its .webp siblings the same way
 * it does for real photos — no special case anywhere downstream.
 */
const PLACEHOLDER_IMG = '/images/products/placeholder.jpg';
function productImage(entity) {
  return (entity && entity.imageUrl) || PLACEHOLDER_IMG;
}

// Get full category URL path including all ancestors
function getFullCategoryUrl(cat, categories) {
  const chain = getParentChain(cat, categories);
  const slugs = chain.map(c => c.seoSlug || c.slug);
  slugs.push(cat.seoSlug || cat.slug);
  return '/category/' + slugs.join('/') + '/';
}

function generateProductPage(product, categories, allProducts, group) {
  // group (optional): { name, axis, variants: [items sorted by variantSortOrder] }
  // When present, this page is a UNIFIED variant page (one page for S/M/L/XL etc.)
  const isGroup = !!(group && group.variants && group.variants.length > 1);
  const groupAxis = (group && group.axis) || 'מידה';
  const AXIS_WORDS = { 'צבע': 'צבע', 'מידה': 'מידה', 'נפח': 'נפח', 'גודל': 'גודל', 'סוג': 'סוג' };
  const axisWord = AXIS_WORDS[groupAxis] || 'וריאנט';
  const variantData = isGroup ? group.variants.map(v => {
    const vJpg = productImage(v);
    return {
      id: v.id,
      label: v.variantLabel || v.name,
      name: v.name,
      price: v.saleNis || 0,
      unit: v.unit || '',
      img: webpVariant(vJpg),
      imgJpg: vJpg,
      slug: v.slug,
      gtin: (v.seo && v.seo.gtin) || v.barcode || null,
      mpn: (v.seo && v.seo.mpn) || v.partNumber || null,
      sku: v.partNumber || String(v.id),
      desc: v.description || '',
    };
  }) : [];
  const groupPrices = variantData.map(v => v.price).filter(p => p > 0);
  const gMin = groupPrices.length ? Math.min(...groupPrices) : 0;
  const gMax = groupPrices.length ? Math.max(...groupPrices) : 0;
  const groupPriceLabel = gMin === gMax ? formatPrice(gMin) : `${formatPrice(gMin)} - ${formatPrice(gMax)}`;

  const price = product.saleNis ? formatPrice(product.saleNis) : '';
  const unitLabel = product.unit || 'יחידה';
  const perUnit = product.saleNis && product.unitsPerPack > 1
    ? `${formatPrice(product.saleNis / product.unitsPerPack)} ל${unitLabel}`
    : '';
  const hasPromo = product.productStatus === 'on_sale' && product.originalPrice;
  const promoLabel = product.promotionLabel || 'מבצע';
  const categoryName = product.categoryName || '';
  // Use primary category (first in categorySlugs or categorySlug) for canonical breadcrumb
  const primaryCatSlug = product.categorySlug;
  const primaryCat = categories.find(c => c.slug === primaryCatSlug);
  const categoryUrl = primaryCat ? getFullCategoryUrl(primaryCat, categories) : getCategoryUrl(product, categories);
  const parentChain = primaryCat ? getParentChain(primaryCat, categories) : [];
  // For a variant group with a composite "group photo", use it as the hero image.
  const imgSrcJpg = (isGroup && group.groupImageUrl) ? group.groupImageUrl : productImage(product);
  const imgSrc = webpVariant(imgSrcJpg);
  const imgSrcThumb = webpVariant(imgSrcJpg, '-thumb.webp');
  // Open Graph / social preview image: prefer the lightweight items/og/<name>.jpg
  // (~18KB vs ~560KB) so WhatsApp/social previews load fast & reliably. Falls back
  // to the full image if no og version exists.
  const ogName = imgSrcJpg.split('/').pop().split('?')[0];
  const ogImage = fs.existsSync(path.join(ROOT_DIR, 'items', 'og', ogName)) ? `/items/og/${ogName}` : imgSrcJpg;
  const canonicalSlug = isGroup ? (group.seoSlug || product.seoSlug || product.slug) : (product.seoSlug || product.slug);
  const productUrl = `${SITE_URL}/products/${canonicalSlug}/`;

  // SEO overrides from products.json
  const seo = product.seo || {};
  // Group pages: prefer a CURATED seo.title/metaDesc/imageAlt (authored on the
  // representative variant) when present, else fall back to the clean group.name
  // auto-text. This lets a group page be fully SEO-optimized (title is the #1
  // on-page signal) while ungroomed groups keep the safe generic default.
  // Group pages: a CURATED title/meta/alt must live at the GROUP level (group.seoTitle…),
  // NOT on the representative variant — otherwise every group inherits the rep variant's
  // size/color in its title (e.g. "...מידה S..."), which is wrong for a multi-size page.
  // Ungroomed groups fall back to the clean size-agnostic group.name auto-text.
  // Every title ends in " | וואי מרקט" and stays ≤ 65 chars (see brandTitle()).
  const titleOv = (PRODUCT_SEO_OVERRIDES[isGroup ? group.seoSlug : (product.seoSlug || product.slug)] || {}).title;
  const pageTitle = isGroup ? brandTitle(titleOv || group.seoTitle || group.name, group.name) : brandTitle(titleOv || seo.title || product.name, product.name);
  // H1 stays the clean group/product name (a heading, not the SEO title tag).
  const h1Text = isGroup ? group.name : (seo.h1 || product.name);
  // Curated copy (data/product-copy.json) is keyed by product id; group pages have no
  // product of their own, so they use the group's curated fields only.
  const copy = (!isGroup && PRODUCT_COPY[String(product.id)]) || {};
  // One description for <meta name="description">, og:description and twitter:description.
  const metaDesc = isGroup
    ? pickMetaDesc({ curated: group.seoMetaDesc, name: group.name, categoryName })
    : pickMetaDesc({ curated: seo.metaDesc, copyMeta: copy.metaDesc, name: product.name, categoryName });
  const ogDesc = metaDesc;
  const mainImgAlt = isGroup ? (group.seoImageAlt || h1Text) : (seo.imageAlt || h1Text);
  const specsHtml = (seo.specs && seo.specs.length > 0)
    ? `<div class="product-specs" style="margin: 1.5rem 0;">
        <table style="width:100%;border-collapse:collapse;font-size:0.95rem;">
          ${seo.specs.map(s => `<tr style="border-bottom:1px solid #e5e7eb;"><td style="padding:8px 0;font-weight:600;color:var(--color-text,#1f2937);width:40%;">${s.label}</td><td style="padding:8px 0;">${s.value}</td></tr>`).join('')}
        </table>
      </div>` : '';
  const bulkCtaHtml = seo.bulkCta
    ? `<div class="product-bulk-cta" style="background:#f0f7ff;border:1px solid #bfdbfe;border-radius:10px;padding:16px 20px;margin-top:1rem;">
        <p style="margin:0 0 8px;font-weight:600;color:var(--color-text,#1f2937);"><i class="fas fa-boxes" style="color:var(--color-primary,#1B3A5C);margin-left:6px;"></i> ${seo.bulkCta.title || 'צריכים כמות גדולה?'}</p>
        <p style="margin:0 0 12px;font-size:0.9rem;color:var(--color-text-secondary,#4b5563);">${seo.bulkCta.text || 'קבלו הצעת מחיר מותאמת עם הנחת כמות'}</p>
        <a href="https://wa.me/972549922492?text=${encodeURIComponent(seo.bulkCta.waText || 'היי, אני מעוניין בהצעת מחיר ל' + product.name + ' בכמות גדולה')}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:6px;background:#25D366;color:#fff;padding:8px 20px;border-radius:8px;font-weight:600;text-decoration:none;font-size:0.95rem;"><i class="fab fa-whatsapp"></i> בקשו הצעת מחיר</a>
      </div>` : '';

  const geoContentHtml = seo.geoContent
    ? `<div class="product-geo-content" style="margin-top:1.5rem;padding:24px;background:linear-gradient(135deg,#f8fafc 0%,#f0f4f8 100%);border:1px solid #e2e8f0;border-radius:14px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;">
          <span style="font-size:0.85rem;font-weight:600;color:#1B3A5C;">מידע מקצועי</span>
        </div>
        <div style="font-size:0.9rem;line-height:1.8;color:#374151;">${seo.geoContent}</div>
      </div>` : '';

  const faqsHtml = (seo.faqs && seo.faqs.length > 0)
    ? `<div class="product-faq" style="margin-top:1.5rem;">
        <h3 style="font-size:1.05rem;font-weight:700;color:#1B3A5C;margin-bottom:12px;display:flex;align-items:center;gap:8px;"><i class="fas fa-question-circle" style="color:#2563eb;"></i> שאלות נפוצות</h3>
        ${seo.faqs.map(f => `
          <details style="margin-bottom:8px;background:#fff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;">
            <summary style="padding:12px 16px;cursor:pointer;font-weight:600;font-size:0.9rem;color:#1f2937;list-style:none;display:flex;align-items:center;justify-content:space-between;">
              ${f.question}
              <i class="fas fa-chevron-down" style="font-size:0.7rem;color:#9ca3af;transition:transform 0.2s;"></i>
            </summary>
            <div style="padding:0 16px 14px;font-size:0.88rem;color:#4b5563;line-height:1.7;">${f.answer}</div>
          </details>
        `).join('')}
      </div>` : '';

  // ===== Customer reviews — REAL only. Both the visible block AND the schema are
  // driven by the same `reviews` array, so structured data always matches what the
  // user sees (Google requires this; fabricated reviews are forbidden). =====
  const reviews = (isGroup ? (group.reviews || []) : (seo.reviews || [])).filter(r => r && r.body);
  const reviewAvg = reviews.length ? Math.round((reviews.reduce((s, r) => s + Number(r.rating || 0), 0) / reviews.length) * 10) / 10 : 0;
  const stars = n => '★★★★★☆☆☆☆☆'.slice(5 - Math.round(n), 10 - Math.round(n));
  const reviewsHtml = reviews.length
    ? `<div class="product-reviews" style="margin-top:1.5rem;">
        <h3 style="font-size:1.05rem;font-weight:700;color:#1B3A5C;margin-bottom:6px;display:flex;align-items:center;gap:8px;"><i class="fas fa-star" style="color:#C9A227;"></i> ביקורות לקוחות</h3>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;"><span style="color:#C9A227;font-size:1.1rem;letter-spacing:2px;">${stars(reviewAvg)}</span><span style="font-weight:700;color:#1f2937;">${reviewAvg}</span><span style="font-size:0.85rem;color:#6b7280;">(${reviews.length} ${reviews.length === 1 ? 'ביקורת' : 'ביקורות'})</span></div>
        ${reviews.map(r => `
          <div style="background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:12px 16px;margin-bottom:8px;">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;"><span style="font-weight:600;font-size:0.9rem;color:#1f2937;">${r.author || 'לקוח'}</span><span style="color:#C9A227;letter-spacing:1px;font-size:0.9rem;">${stars(Number(r.rating || 0))}</span></div>
            <div style="font-size:0.9rem;color:#4b5563;line-height:1.7;">${r.body}</div>
          </div>
        `).join('')}
      </div>` : '';
  const reviewSchema = reviews.length ? {
    "aggregateRating": { "@type": "AggregateRating", "ratingValue": String(reviewAvg), "reviewCount": String(reviews.length), "bestRating": "5", "worstRating": "1" },
    "review": reviews.map(r => ({
      "@type": "Review",
      "reviewRating": { "@type": "Rating", "ratingValue": String(r.rating), "bestRating": "5", "worstRating": "1" },
      "author": { "@type": "Person", "name": r.author || "לקוח" },
      ...(r.date ? { "datePublished": r.date } : {}),
      "reviewBody": r.body,
    })),
  } : {};

  // ===== Variant group: pricing block, selector + quantity matrix, cart script =====
  // Pricing headline (JS updates it when a variant pill is selected)
  // Compact price line for group pages — replaces the bulky site price banner.
  const unitWord = variantData[0] && variantData[0].unit ? 'ל' + variantData[0].unit : 'ליחידה';
  const AXIS_PLURALS = { 'צבע': 'צבעים', 'מידה': 'מידות', 'נפח': 'נפחים', 'גודל': 'גדלים', 'סוג': 'סוגים' };
  const axisPlural = AXIS_PLURALS[axisWord] || 'וריאנטים';
  const countWord = `${variantData.length} ${axisPlural}`;
  // The price is now the header of the selection card (connected as one unit) — no
  // separate floating price line under the title.
  const compactPriceHtml = '';

  const pricingHtml = isGroup
    ? ''
    : (price
        ? hasPromo
          ? `<div class="product-pricing__badge">${promoLabel}</div><div class="product-pricing__price" style="color:#dc2626">${price}</div><div class="product-pricing__original" style="text-decoration:line-through;color:#9ca3af;font-size:var(--fs-base)">${formatPrice(product.originalPrice)}</div>${vatLine(product.saleNis)}${product.discountPercent ? `<div class="product-pricing__discount" style="background:#fef2f2;color:#dc2626;display:inline-block;padding:2px 8px;border-radius:6px;font-size:var(--fs-sm);font-weight:600">${Math.round(product.discountPercent)}%- הנחה</div>` : ''}${perUnit ? `<div class="product-pricing__unit">${perUnit}</div>` : ''}`
          : `<div class="product-pricing__price">${price}</div>${vatLine(product.saleNis)}${perUnit ? `<div class="product-pricing__unit">${perUnit}</div>` : ''}`
        : '<div class="product-pricing__price" style="font-size: var(--fs-lg);">צרו קשר למחיר</div>');

  // Actions block — ONE clean list per variant (thumbnail switches hero; no
  // redundant pill row). Each row: image + label + unit price + stepper + line total.
  const variantMatrixHtml = isGroup ? `
    <div class="vgroup">
      <div class="vgroup__bar">
        <div class="vgroup__price">
          <span id="variantPrice">${formatPrice(variantData[0].price)}</span>
          <span class="vgroup__pnote">${unitWord} · ${groupAxis} <bdi dir="ltr" id="variantLabel">${variantData[0].label}</bdi></span>
          <span class="vgroup__vat" id="variantPriceVat" style="display:block;color:var(--color-text-secondary,#6b7280);font-size:var(--fs-sm)">${formatPrice(withVat(variantData[0].price))} כולל מע״מ</span>
        </div>
        <div class="vgroup__hint"><i class="fas fa-hand-pointer"></i> בחרו ${axisPlural} וכמויות</div>
      </div>
      ${variantData.map((v, i) => `
        <div class="vrow${i === 0 ? ' is-active' : ''}" data-idx="${i}">
          <button type="button" class="vrow__pick" data-idx="${i}" aria-label="הצג ${v.label}">
            <picture><source srcset="${v.img}" type="image/webp"><img src="${v.imgJpg}" alt="${v.label}" loading="lazy" onerror="this.onerror=null;var s=this.parentElement.querySelector('source');if(s)s.remove();this.style.opacity=0.2"></picture>
          </button>
          <div class="vrow__meta">
            <span class="vrow__label">${v.label}</span>
            <span class="vrow__price">${formatPrice(v.price)}${v.unit ? ' / ' + v.unit : ' ליח׳'}</span>
          </div>
          <div class="vrow__stepper">
            <button type="button" class="vqty-dec" data-idx="${i}" aria-label="הפחת">−</button>
            <input type="number" class="vqty" data-idx="${i}" value="0" min="0" inputmode="numeric" aria-label="כמות ${v.label}">
            <button type="button" class="vqty-inc" data-idx="${i}" aria-label="הוסף">+</button>
          </div>
          <div class="vrow__sum vline-total" data-idx="${i}"></div>
        </div>`).join('')}
    </div>` : '';

  // Card CSS now lives in the master file css/pages/product-detail.css (shared by
  // group + single pages). No inline <style> needed.
  const secondaryBtns = (waText) => `<div class="vgroup-secondary">
           <a href="https://wa.me/972549922492?text=${encodeURIComponent('היי, מתעניין ב' + waText)}" class="btn btn--whatsapp" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> שאלו אותנו</a>
           <a href="tel:*3497" class="btn btn--phone"><i class="fas fa-phone-alt"></i> חייגו *3497</a>
         </div>`;

  const actionsHtml = isGroup
    ? `<div class="vgroup-actions">
         ${variantMatrixHtml}
         <button class="btn btn--primary btn--lg vgroup-add" id="addAllBtn" disabled><i class="fas fa-shopping-cart"></i> <span id="addAllLabel">בחרו מידות וכמויות</span></button>
         ${secondaryBtns(group.name)}
       </div>`
    : price
    // Single SKU — same card as a variant group, with one row
    ? `<div class="vgroup-actions">
         <div class="vgroup">
           <div class="vgroup__bar">
             <div class="vgroup__price"><span>${price}</span><span class="vgroup__pnote">${product.unit ? 'ל' + product.unit : 'ליחידה'}${perUnit ? ' · ' + perUnit : ''}</span><span class="vgroup__vat" style="display:block;color:var(--color-text-secondary,#6b7280);font-size:var(--fs-sm)">${formatPrice(withVat(product.saleNis))} כולל מע״מ</span></div>
             <div class="vgroup__hint"><i class="fas fa-cubes"></i> בחרו כמות</div>
           </div>
           <div class="vrow">
             <div class="vrow__pick"><picture><source srcset="${imgSrcThumb}" type="image/webp"><img src="${imgSrcJpg}" alt="${mainImgAlt.replace(/"/g,'&quot;')}" onerror="this.onerror=null;var s=this.parentElement.querySelector('source');if(s)s.remove();this.style.opacity=.2"></picture></div>
             <div class="vrow__meta"><span class="vrow__label">${product.unit || 'יחידה'}</span><span class="vrow__price">${price}${product.unit ? ' / ' + product.unit : ''}</span></div>
             <div class="vrow__stepper">
               <button type="button" id="qtyDecrease" aria-label="הפחת">−</button>
               <input type="number" class="vqty" id="qtyInput" value="0" min="0" inputmode="numeric" aria-label="כמות">
               <button type="button" id="qtyIncrease" aria-label="הוסף">+</button>
             </div>
             <div class="vrow__sum" id="lineTotal"></div>
           </div>
         </div>
         <button class="btn btn--primary btn--lg vgroup-add" id="addToCartBtn" data-id="${product.id}"><i class="fas fa-cart-plus"></i> הוסף לעגלה</button>
         ${secondaryBtns(product.name)}
       </div>`
    // No price — contact CTA only
    : `<div class="vgroup-actions">
         <div class="product-pricing__price" style="font-size:var(--fs-lg);margin-bottom:8px;">צרו קשר למחיר</div>
         ${secondaryBtns(product.name)}
       </div>`;

  // Related products from the same category.
  //
  // The window ROTATES by the product's own position in the category instead of
  // always taking the first few. Taking a fixed slice made every page in a category
  // point at the same handful of items: the top 20% of pages were absorbing 68% of
  // all internal links while 289 pages were left with one or two, and pages with few
  // internal links are markedly less likely to get indexed. Rotating turns the
  // category into a ring where each product both gives and receives RELATED_COUNT links.
  //
  // Variant members are skipped as targets — their individual pages are redirect stubs
  // pointing at the group page, so a link there passes nothing.
  const RELATED_COUNT = 8;
  const related = (() => {
    const eligible = p => p.id !== product.id && !p.variantGroupId;
    let pool = allProducts.filter(p => eligible(p) && p.categorySlug === product.categorySlug);
    if (pool.length < RELATED_COUNT) {
      // Leaf category too thin (a handful of products sit alone in theirs) — widen to
      // any shared category before giving up on the block.
      const mine = new Set(product.categorySlugs || [product.categorySlug]);
      pool = allProducts.filter(p => eligible(p)
        && (p.categorySlugs || [p.categorySlug]).some(c => mine.has(c)));
    }
    if (!pool.length) return [];
    pool.sort((a, b) => a.id - b.id);
    const after = pool.findIndex(p => p.id > product.id);
    const start = after === -1 ? 0 : after;
    return Array.from({ length: Math.min(RELATED_COUNT, pool.length) },
      (_, k) => pool[(start + k) % pool.length]);
  })();

  // English link when available, Hebrew name preserved as text
  const asRailItem = p => ({ id: p.id, href: `/products/${p.seoSlug || p.slug}/`, name: p.name, img: productImage(p), price: p.saleNis });
  // Same eight links, but items still waiting for a photo go to the end of the rail.
  const relatedHtml = [...related].sort((a, b) => NO_PHOTO_IDS.has(a.id) - NO_PHOTO_IDS.has(b.id))
    .map(p => railCardHtml(asRailItem(p))).join('');

  // Cross-sell: three rails from three OTHER stores — the stores the same business
  // customers also buy from (data/store-crosssell.json). Each shows up to XSELL_COUNT of
  // that store's most-bought items, active, priced and with a real photo. The window
  // rotates by product id (same reason as above: spread links, don't pile them on six
  // pages). A grouped item stands for its group page.
  const XSELL_COUNT = 6;
  const sIx = storeIndex(categories, allProducts);
  const myStore = sIx.storeOf.get(product.id);
  const myRoot = myStore ? sIx.rootByStore.get(myStore) : null;
  const xsellStores = myStore ? ((STORE_XSELL[myStore] || {}).related || []) : XSELL_DEFAULT;
  const xsellRails = xsellStores.filter(s => s !== myStore).slice(0, 3).map(store => {
    const rootCat = sIx.rootByStore.get(store);
    if (!rootCat) return null;
    const seen = new Set();
    const pool = [];
    const push = p => {
      if (!p || p.id === product.id || sIx.storeOf.get(p.id) !== store) return;
      if (!(p.saleNis > 0) || NO_PHOTO_IDS.has(p.id) || p.productStatus === 'clearance') return;
      const g = p.variantGroupId != null ? GROUP_CARDS.get(p.variantGroupId) : null;
      const it = g || asRailItem(p);
      const key = g ? 'g' + p.variantGroupId : 'p' + p.id;
      if (seen.has(key)) return;
      seen.add(key);
      pool.push(it);
    };
    ((STORE_XSELL[store] || {}).top || []).forEach(id => push(sIx.byId.get(id)));
    // A store whose best-seller list is short gets filled from the rest of its shelf.
    if (pool.length < XSELL_COUNT) allProducts.filter(p => sIx.storeOf.get(p.id) === store).sort((a, b) => a.id - b.id).forEach(push);
    if (!pool.length) return null;
    const start = product.id % pool.length;
    const picks = Array.from({ length: Math.min(XSELL_COUNT, pool.length) }, (_, k) => pool[(start + k) % pool.length]);
    const meta = STORES_META[store] || {};
    return { name: meta.name || String(rootCat.name || '').trim(), tagline: meta.tagline || '', href: `/category/${store}/`, picks };
  }).filter(Boolean);
  const xsellHtml = xsellRails.length ? `
      <div class="related-products related-products--xsell">
        <h2 class="xsell-title">${myRoot && !(STORE_XSELL[myStore] || {}).fallback ? `עסקים שקונים ${String(myRoot.name || '').trim()} קונים אצלנו גם` : 'החנויות שעסקים מזמינים מהן הכי הרבה'}</h2>
        ${xsellRails.map(r => `<section class="xrail">${railHtml({ headTag: 'h3', title: r.name, sub: r.tagline, moreHref: r.href, moreText: 'לכל החנות', cards: r.picks.map(railCardHtml).join('') })}
        </section>`).join('')}
      </div>` : '';

  // Vetted short copy (data/product-copy.json) wins over the CRM description (page + schema):
  // older CRM descriptions still carry claims removed on 30/09 (approvals, food contact…).
  const copyShort = (copy.short || '').trim();
  const bodyDescription = copyShort
    ? copyShort
    : (product.description || '');
  const productDescription = bodyDescription || `${product.name} - ${categoryName}`;
  const schemaDescription = seo.isB2BBulk ? `סיטונאות / Wholesale - ${productDescription}` : productDescription;
  // priceValidUntil - end of NEXT year. Pages are rebuilt rarely and the nightly price sync edits
  // prices in place without touching this date, so "end of current year" left every page with an
  // expired date on 1 January; Google stops showing a merchant listing whose priceValidUntil has
  // passed (fixed 12/11/2026).
  const priceValidUntil = (new Date().getFullYear() + 1) + '-12-31';
  // Shared Offer sub-objects — reused by the single-product schema AND every variant
  // offer in a ProductGroup, so Merchant listings stay valid across both shapes.
  const SHIPPING_DETAILS = {
    "@type": "OfferShippingDetails",
    "shippingRate": { "@type": "MonetaryAmount", "value": "0", "currency": "ILS" },
    "shippingDestination": { "@type": "DefinedRegion", "addressCountry": "IL" },
    "deliveryTime": {
      "@type": "ShippingDeliveryTime",
      "handlingTime": { "@type": "QuantitativeValue", "minValue": 0, "maxValue": 1, "unitCode": "DAY" },
      "transitTime": { "@type": "QuantitativeValue", "minValue": 1, "maxValue": 3, "unitCode": "DAY" }
    }
  };
  const RETURN_POLICY = {
    "@type": "MerchantReturnPolicy",
    "applicableCountry": "IL",
    "returnPolicyCategory": "https://schema.org/MerchantReturnFiniteReturnWindow",
    "merchantReturnDays": 14,
    "returnMethod": "https://schema.org/ReturnInStore",
    "returnFees": "https://schema.org/FreeReturn"
  };
  const SELLER = { "@type": "Organization", "name": "וואי מרקט - נגלר סחר והפצה" };
  const schemaBase = {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": product.name,
    "description": schemaDescription,
    "image": `${SITE_URL}${productImage(product)}`,
    "url": productUrl,
    "brand": { "@type": "Brand", "name": "וואי מרקט" },
    "category": categoryName,
    "sku": product.partNumber || String(product.id),
    ...(seo.gtin ? { "gtin": seo.gtin } : {}),
    ...(seo.mpn ? { "mpn": seo.mpn } : {}),
    // NOTE: aggregateRating/review are ONLY emitted when real review data exists
    // in seo.rating. Fabricated ratings violate Google's structured-data policy
    // and risk a manual action. Do not hardcode fake reviews here.
    ...(seo.rating && seo.rating.count ? {
      "aggregateRating": {
        "@type": "AggregateRating",
        "ratingValue": String(seo.rating.value),
        "reviewCount": String(seo.rating.count),
        "bestRating": "5",
        "worstRating": "1"
      }
    } : {}),
    ...(product.saleNis ? {
      "offers": {
        "@type": "Offer",
        "price": withVat(product.saleNis),
        "priceCurrency": "ILS",
        "availability": "https://schema.org/InStock",
        "itemCondition": "https://schema.org/NewCondition",
        "priceValidUntil": priceValidUntil,
        "url": productUrl,
        "areaServed": { "@type": "Country", "name": "ישראל" },
        "availableAtOrFrom": { "@type": "Place", "name": "וואי מרקט - גת רימון", "address": { "@type": "PostalAddress", "addressLocality": "גת רימון", "addressCountry": "IL" } },
        "seller": SELLER,
        "shippingDetails": SHIPPING_DETAILS,
        "hasMerchantReturnPolicy": RETURN_POLICY
      }
    } : {})
  };

  // Variant groups emit a ProductGroup with hasVariant (correct schema.org modeling)
  const isColorAxis = groupAxis === 'צבע';
  const jsonLd = JSON.stringify(isGroup ? {
    "@context": "https://schema.org",
    "@type": "ProductGroup",
    "name": group.name,
    "description": schemaDescription,
    "image": `${SITE_URL}${variantData[0].imgJpg}`,
    "url": productUrl,
    "brand": { "@type": "Brand", "name": "וואי מרקט" },
    "category": categoryName,
    "productGroupID": canonicalSlug,
    "variesBy": isColorAxis ? "https://schema.org/color" : "https://schema.org/size",
    "hasVariant": variantData.map(v => ({
      "@type": "Product",
      "name": v.name,
      // Each variant MUST carry the varying attribute (size/color) or Google rejects
      // the merchant listing as an invalid variant.
      ...(isColorAxis ? { "color": v.label } : { "size": v.label }),
      "description": v.desc || schemaDescription,
      "image": `${SITE_URL}${v.imgJpg}`,
      "url": productUrl,
      "sku": v.sku,
      ...(v.gtin ? { "gtin": String(v.gtin) } : {}),
      ...(v.mpn ? { "mpn": String(v.mpn) } : {}),
      ...(v.price ? {
        "offers": {
          "@type": "Offer",
          "price": withVat(v.price),
          "priceCurrency": "ILS",
          "availability": "https://schema.org/InStock",
          "itemCondition": "https://schema.org/NewCondition",
          "priceValidUntil": priceValidUntil,
          "url": productUrl,
          "seller": SELLER,
          "shippingDetails": SHIPPING_DETAILS,
          "hasMerchantReturnPolicy": RETURN_POLICY
        }
      } : {})
    })),
    ...reviewSchema
  } : { ...schemaBase, ...reviewSchema }, null, 2);

  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escAttr(pageTitle)}</title>
  <meta name="description" content="${escAttr(metaDesc)}">
  <link rel="canonical" href="${productUrl}">
  <link rel="alternate" hreflang="he" href="${productUrl}">
  <link rel="alternate" hreflang="x-default" href="${productUrl}">
  <link rel="icon" href="/favicon.ico">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <meta name="theme-color" content="#1B3A5C">
  <meta property="og:title" content="${escAttr(pageTitle)}">
  <meta property="og:description" content="${escAttr(ogDesc)}">
  <meta property="og:type" content="product">
  <meta property="og:image" content="${SITE_URL}${ogImage}">
  <meta property="og:url" content="${productUrl}">
  <meta property="og:locale" content="he_IL">
  <meta property="og:site_name" content="וואי מרקט">
  <meta property="og:image:width" content="600">
  <meta property="og:image:height" content="600">
  <!-- Gross, matching offers.price in the JSON-LD and g:price in the Merchant feed.
       These carried the net figure while the schema carried the gross one, so the
       same page advertised two different prices for the same product. -->
  <meta property="og:price:amount" content="${product.saleNis ? withVat(product.saleNis) : ''}">
  <meta property="og:price:currency" content="ILS">
  <meta property="product:price:amount" content="${product.saleNis ? withVat(product.saleNis) : ''}">
  <meta property="product:price:currency" content="ILS">
  <meta property="product:availability" content="in stock">
  <meta property="product:condition" content="new">
  <meta property="product:retailer_item_id" content="${product.partNumber || product.id}">
  <meta property="product:brand" content="וואי מרקט">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escAttr(pageTitle)}">
  <meta name="twitter:description" content="${escAttr(ogDesc)}">
  <meta name="twitter:image" content="${SITE_URL}${ogImage}">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Heebo:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css">
  <link rel="stylesheet" href="/css/style.min.css">
  <link rel="stylesheet" href="${HEADER_CSS_HREF}">
  <link rel="stylesheet" href="/css/pages/product-detail.min.css?v=20261206a">
  <script type="application/ld+json">${jsonLd}</script>
  <script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    "itemListElement": [
      { "@type": "ListItem", "position": 1, "name": "דף הבית", "item": SITE_URL + "/" },
      { "@type": "ListItem", "position": 2, "name": "מוצרים", "item": SITE_URL + "/catalog" },
      ...parentChain.map((ancestor, i) => ({
        "@type": "ListItem", "position": 3 + i, "name": ancestor.name,
        "item": SITE_URL + getFullCategoryUrl(ancestor, categories)
      })),
      ...(primaryCat ? [{ "@type": "ListItem", "position": 3 + parentChain.length, "name": primaryCat.name, "item": SITE_URL + categoryUrl }] : []),
      { "@type": "ListItem", "position": 3 + parentChain.length + (primaryCat ? 1 : 0), "name": product.name }
    ]
  })}</script>
  ${(seo.faqs && seo.faqs.length > 0) ? `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "mainEntity": seo.faqs.map(f => ({
      "@type": "Question",
      "name": f.question,
      "acceptedAnswer": { "@type": "Answer", "text": f.answer }
    }))
  })}</script>` : ''}
</head>
<body>
  ${SITE_HEADER}
  <div class="mobile-overlay"></div>
  <div class="search-overlay"><div class="search-overlay__inner"><form action="/catalog" method="get"><input type="search" name="search" class="search-overlay__input" placeholder="חפשו מוצר..." aria-label="חיפוש מוצר" autocomplete="off"></form></div></div>

  <div class="container">
    <nav class="breadcrumb" aria-label="ניווט פירורי לחם">
      <a href="/">דף הבית</a>
      <span class="breadcrumb__separator"><i class="fas fa-chevron-left"></i></span>
      <a href="/catalog">מוצרים</a>
      ${parentChain.map(ancestor => `
      <span class="breadcrumb__separator"><i class="fas fa-chevron-left"></i></span>
      <a href="${getFullCategoryUrl(ancestor, categories)}">${ancestor.name}</a>`).join('')}
      ${primaryCat ? `
      <span class="breadcrumb__separator"><i class="fas fa-chevron-left"></i></span>
      <a href="${categoryUrl}">${primaryCat.name}</a>` : ''}
      <span class="breadcrumb__separator"><i class="fas fa-chevron-left"></i></span>
      <span class="breadcrumb__current">${h1Text}</span>
    </nav>
  </div>

  <section class="section">
    <div class="container">
      <div class="product-detail__grid">
        <div class="product-gallery">
          <div class="product-gallery__main">
            <picture>
              <source srcset="${imgSrc}" type="image/webp" id="mainProductSource">
              <img src="${imgSrcJpg}" alt="${escAttr(mainImgAlt)}" id="mainProductImg"
                   onerror="this.onerror=null;var s=this.parentElement.querySelector('source');if(s)s.remove();this.src='https://placehold.co/500x500/f0f2f5/5a6577?text=${encodeURIComponent((h1Text || '').substring(0,15)).replace(/'/g, '%27')}'">
            </picture>
          </div>
        </div>
        <div class="product-info">
          <div class="product-info__category">${categoryName}</div>
          <h1 class="product-info__name">${h1Text}</h1>
          ${!isGroup && product.partNumber ? `<div class="product-info__sku">מק"ט: ${product.partNumber}</div>` : ''}
          ${!isGroup && product.unit ? `<div class="product-info__pack">${product.unitsPerPack || ''} ${product.unit || ''}</div>` : ''}
          ${isGroup ? compactPriceHtml : ''}

          <div class="product-actions">
            ${actionsHtml}
          </div>

          <div class="product-trust-badges">
            <div class="product-trust-badges__item"><i class="fas fa-truck"></i><span>24–72 שעות בגוש דן ובמרכז</span></div>
            <a class="product-trust-badges__item" href="/wholesale-buying/"><i class="fas fa-tags"></i><span>מחירי סיטונאות</span></a>
            <div class="product-trust-badges__item"><i class="fas fa-headset"></i><span>שירות אישי</span></div>
            <div class="product-trust-badges__item"><i class="fas fa-file-invoice"></i><span>חשבונית מס</span></div>
          </div>

          <div class="product-highlights">
            <div class="product-highlights__item"><i class="fas fa-check-circle"></i> <span>במלאי - מוכן למשלוח</span></div>
            <div class="product-highlights__item"><i class="fas fa-shipping-fast"></i> <span>${product.leadTimeDays ? product.leadTimeDays + ' ימי עסקים' : '24–72 שעות בגוש דן ובמרכז'}</span></div>
            <div class="product-highlights__item"><i class="fas fa-shield-alt"></i> <span>הזמנה מינימלית: 200₪ + מע״מ · משלוח לפי אזור</span></div>
            ${product.barcode ? `<div class="product-highlights__item"><i class="fas fa-barcode"></i> <span>ברקוד: ${product.barcode}</span></div>` : ''}
            ${product.maxOrderQty ? `<div class="product-highlights__item"><i class="fas fa-cubes"></i> <span>מקס' להזמנה: ${product.maxOrderQty} יח'</span></div>` : ''}
          </div>

          ${bodyDescription ? `<div class="product-description"><h3>תיאור</h3><p>${bodyDescription}</p></div>` : ''}
          ${(!(seo.specs && seo.specs.length) && product.technicalDesc) ? renderTechSpecs(product.technicalDesc) : ''}
          ${product.videoUrl ? `<div style="margin-top:1rem;"><a href="${product.videoUrl}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:8px;background:#dc2626;color:#fff;padding:10px 20px;border-radius:8px;font-weight:600;text-decoration:none;font-size:0.95rem;"><i class="fas fa-play-circle"></i> צפו בסרטון מוצר</a></div>` : ''}
          ${specsHtml}
          ${bulkCtaHtml}
          ${geoContentHtml}
          ${reviewsHtml}
          ${faqsHtml}
        </div>
      </div>

      ${related.length > 0 ? `
      <div class="related-products">${railHtml({ title: `מוצרים נוספים מ${categoryName}`, moreHref: getCategoryUrl(product, categories), moreText: 'לכל המוצרים', cards: relatedHtml })}
      </div>
      ` : ''}
      ${xsellHtml}
    </div>
  </section>

${SITE_FOOTER}

  <a href="https://wa.me/972549922492?text=שלום, אשמח לקבל הצעת מחיר" class="whatsapp-float" target="_blank" rel="noopener" aria-label="שלחו הודעה בוואטסאפ"><i class="fab fa-whatsapp"></i><span class="whatsapp-float__tooltip">צריכים עזרה? דברו איתנו</span></a>
  <script>
  // Rails at the bottom: desktop arrows scroll one view; each arrow hides at its end.
  // RTL: "next" moves left, so it scrolls by a negative amount (data-dir=-1).
  (function () {
    var rails = document.querySelectorAll('.rail');
    for (var i = 0; i < rails.length; i++) (function (rail) {
      var grid = rail.querySelector('.related-products__grid');
      if (!grid) return;
      var sync = function () {
        var max = grid.scrollWidth - grid.clientWidth, x = Math.abs(grid.scrollLeft);
        rail.classList.toggle('is-start', x < 4);
        rail.classList.toggle('is-end', max - x < 4);
      };
      rail.addEventListener('click', function (e) {
        var b = e.target.closest('.rail-btn');
        if (!b) return;
        grid.scrollBy({ left: Number(b.getAttribute('data-dir')) * grid.clientWidth * 0.85, behavior: 'smooth' });
      });
      grid.addEventListener('scroll', sync, { passive: true });
      window.addEventListener('resize', sync);
      sync();
    })(rails[i]);
  })();
  </script>
  <script src="/js/main.min.js?v=20260613"></script>
  <script src="/js/analytics.js?v=20260314"></script>
  <script src="/js/search.js?v=20260613"></script>
  <script>
  (function() {
    var PRODUCT = ${JSON.stringify({
      id: product.id,
      name: isGroup ? group.name : product.name,
      price: product.saleNis || 0,
      unit: product.unit || '',
      imageUrl: imgSrc,
      slug: canonicalSlug,
      categoryName: primaryCat ? primaryCat.name : ''
    })};

    // Facebook Pixel - ViewContent (product page view)
    if (window.YMarketAnalytics && window.YMarketAnalytics.fbViewContent) {
      window.YMarketAnalytics.fbViewContent(PRODUCT);
    }
    // GA4 - view_item
    if (window.YMarketAnalytics && window.YMarketAnalytics.trackViewItem) {
      window.YMarketAnalytics.trackViewItem(PRODUCT);
    }

    // Click-to-zoom lightbox for the main product image (all product pages).
    // The lightbox markup sits AFTER this script, so wire it once the page is parsed —
    // looked up here directly it was still null and tapping the image did nothing (25/11/2026).
    var wireLb = function() {
    var lbMain = document.getElementById('mainProductImg');
    var lb = document.getElementById('imgLightbox');
    if (lbMain && lb) {
      var lbImg = lb.querySelector('.img-lightbox__img');
      var lbClose = lb.querySelector('.img-lightbox__close');
      var openLb = function() {
        lbImg.src = lbMain.currentSrc || lbMain.src;
        lbImg.alt = lbMain.alt || '';
        lb.classList.add('is-open');
        lb.setAttribute('aria-hidden', 'false');
        document.body.style.overflow = 'hidden';
      };
      var closeLb = function() {
        lb.classList.remove('is-open');
        lb.setAttribute('aria-hidden', 'true');
        document.body.style.overflow = '';
      };
      lbMain.addEventListener('click', openLb);
      lbClose.addEventListener('click', closeLb);
      lb.addEventListener('click', function(e) { if (e.target === lb) closeLb(); });
      document.addEventListener('keydown', function(e) { if (e.key === 'Escape' && lb.classList.contains('is-open')) closeLb(); });
    }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireLb); else wireLb();
  })();
  </script>
  ${isGroup ? `<script>
  (function() {
    // ===== Variant group — LIVE cart: each size's +/- adds/removes it directly =====
    var VARIANTS = ${JSON.stringify(variantData)};
    function fmt(n){ return '‏' + Math.round(n*100)/100 + ' ‏₪'; }
    var mainImg = document.getElementById('mainProductImg');
    var mainSrc = document.getElementById('mainProductSource');
    var priceEl = document.getElementById('variantPrice');
    var priceVatEl = document.getElementById('variantPriceVat');
    var labelEl = document.getElementById('variantLabel');
    // Hero preview (which variant the big image shows) — separate from cart state
    function selectVariant(idx) {
      var v = VARIANTS[idx];
      if (!v) return;
      document.querySelectorAll('.vrow').forEach(function(r){ r.classList.toggle('is-hero', parseInt(r.dataset.idx) === idx); });
      if (mainSrc) { mainSrc.srcset = v.img; }
      if (priceEl) { priceEl.textContent = fmt(v.price); }
      // Gross figure must track the selected variant — Google compares the feed price
      // against what this page actually renders.
      if (priceVatEl) { priceVatEl.textContent = fmt(Math.round(v.price * 1.18 * 100) / 100) + ' כולל מע״מ'; }
      if (labelEl) { labelEl.textContent = v.label; }
      if (mainImg) { mainImg.src = v.imgJpg; mainImg.classList.remove('vfade'); void mainImg.offsetWidth; mainImg.classList.add('vfade'); }
      var vpWrap = document.querySelector('.vgroup__price'); if (vpWrap) { vpWrap.classList.remove('vpulse'); void vpWrap.offsetWidth; vpWrap.classList.add('vpulse'); }
    }
    document.querySelectorAll('.vrow__pick').forEach(function(b){ b.addEventListener('click', function(){ selectVariant(parseInt(b.dataset.idx)); }); });

    // Live cart helpers (self-contained: adds full item if not yet in cart)
    function readCart(){ return JSON.parse(localStorage.getItem('ym_cart') || '[]'); }
    function cartQtyOf(id){ var c = readCart(); for (var i=0;i<c.length;i++){ if (c[i].id === id) return c[i].quantity; } return 0; }
    function setVariantQty(v, q){
      q = Math.max(0, Math.floor(q) || 0);
      var c = readCart(), idx = -1;
      for (var i=0;i<c.length;i++){ if (c[i].id === v.id) { idx = i; break; } }
      if (q <= 0) { if (idx >= 0) c.splice(idx,1); }
      else if (idx >= 0) { c[idx].quantity = q; }
      else { c.push({ id: v.id, name: v.name, price: v.price, unit: v.unit, imageUrl: v.img, slug: v.slug, quantity: q }); }
      localStorage.setItem('ym_cart', JSON.stringify(c));
      if (window.YMarket && window.YMarket.updateCartBadge) window.YMarket.updateCartBadge();
      if (q > 0 && window.YMarketAnalytics && window.YMarketAnalytics.trackAddToCart) window.YMarketAnalytics.trackAddToCart({ id: v.id, name: v.name, price: v.price, quantity: q });
      sync();
    }
    function lineTotalEl(idx){ return document.querySelector('.vline-total[data-idx="'+idx+'"]'); }
    function sync() {
      var totalUnits = 0, totalPrice = 0, count = 0;
      VARIANTS.forEach(function(v, i){
        var q = cartQtyOf(v.id);
        var input = document.querySelector('.vqty[data-idx="'+i+'"]');
        if (input) input.value = q;
        var lt = lineTotalEl(i);
        if (q > 0) {
          count++; totalUnits += q; totalPrice += q * v.price;
          if (lt) { var t = fmt(q * v.price); if (lt.textContent !== t) { lt.textContent = t; lt.classList.remove('vsumin'); void lt.offsetWidth; lt.classList.add('vsumin'); } }
        } else if (lt) { lt.textContent = ''; }
        var row = document.querySelector('.vrow[data-idx="'+i+'"]');
        if (row) row.classList.toggle('is-active', q > 0);
      });
      var btn = document.getElementById('addAllBtn');
      var label = document.getElementById('addAllLabel');
      if (label) label.textContent = count === 0 ? 'בחרו מידות וכמויות' : ('מעבר לעגלה · ' + totalUnits + ' פריטים · ' + fmt(totalPrice));
      if (btn) btn.disabled = count === 0;
    }
    document.querySelectorAll('.vqty-dec').forEach(function(b){ b.addEventListener('click', function(){
      var v = VARIANTS[parseInt(b.dataset.idx)]; if (v) setVariantQty(v, cartQtyOf(v.id) - 1);
    }); });
    document.querySelectorAll('.vqty-inc').forEach(function(b){ b.addEventListener('click', function(){
      var v = VARIANTS[parseInt(b.dataset.idx)]; if (!v) return;
      var was = cartQtyOf(v.id); setVariantQty(v, was + 1);
      if (was === 0 && window.YMarket && window.YMarket.showToast) window.YMarket.showToast(v.label + ' נוסף לעגלה');
    }); });
    document.querySelectorAll('.vqty').forEach(function(input){ input.addEventListener('change', function(){
      var v = VARIANTS[parseInt(input.dataset.idx)]; if (v) setVariantQty(v, parseInt(input.value) || 0);
    }); });

    // Bottom button → go to cart (enabled once anything from this group is in cart)
    var goBtn = document.getElementById('addAllBtn');
    if (goBtn) goBtn.addEventListener('click', function(){ if (!goBtn.disabled) window.location.href = '/cart'; });

    window.addEventListener('storage', function(e){ if (e.key === 'ym_cart') sync(); });
    // If the group has a composite "all variants" hero, keep it on load (don't switch
    // to variant 0). Tapping a variant thumbnail still swaps the hero to that variant.
    if (${isGroup && group.groupImageUrl ? 'false' : 'true'}) selectVariant(0);
    sync();
  })();
  </script>` : `<script>
  (function() {
    var PRODUCT = ${JSON.stringify({
      id: product.id,
      name: product.name,
      price: product.saleNis || 0,
      unit: product.unit || '',
      imageUrl: imgSrc,
      slug: product.slug,
    })};
    // ===== Live cart: +/- modify the cart directly; button toggles add/remove =====
    var qtyInput = document.getElementById('qtyInput');
    var decBtn = document.getElementById('qtyDecrease');
    var incBtn = document.getElementById('qtyIncrease');
    var lineTotalEl = document.getElementById('lineTotal');
    var addBtn = document.getElementById('addToCartBtn');
    var row = document.querySelector('.vrow');
    function fmtPrice(n){ return '‏' + (Math.round(n*100)/100).toLocaleString('he-IL') + ' ‏₪'; }
    function cartQty(){
      var cart = JSON.parse(localStorage.getItem('ym_cart') || '[]');
      for (var i=0;i<cart.length;i++){ if (cart[i].id === PRODUCT.id) return cart[i].quantity; }
      return 0;
    }
    function setQty(q){
      q = Math.max(0, Math.floor(q) || 0);
      var cart = JSON.parse(localStorage.getItem('ym_cart') || '[]');
      var idx = -1;
      for (var i=0;i<cart.length;i++){ if (cart[i].id === PRODUCT.id) { idx = i; break; } }
      if (q <= 0) { if (idx >= 0) cart.splice(idx,1); }
      else if (idx >= 0) { cart[idx].quantity = q; }
      else { cart.push({ id: PRODUCT.id, name: PRODUCT.name, price: PRODUCT.price, unit: PRODUCT.unit, imageUrl: PRODUCT.imageUrl, slug: PRODUCT.slug, quantity: q }); }
      localStorage.setItem('ym_cart', JSON.stringify(cart));
      if (window.YMarket && window.YMarket.updateCartBadge) window.YMarket.updateCartBadge();
      if (q > 0 && window.YMarketAnalytics && window.YMarketAnalytics.trackAddToCart) window.YMarketAnalytics.trackAddToCart({ id: PRODUCT.id, name: PRODUCT.name, price: PRODUCT.price, quantity: q });
      sync();
    }
    function sync(){
      var q = cartQty();
      if (qtyInput) qtyInput.value = q;
      if (lineTotalEl) {
        if (q > 0) { lineTotalEl.textContent = fmtPrice(q * PRODUCT.price); lineTotalEl.classList.remove('vsumin'); void lineTotalEl.offsetWidth; lineTotalEl.classList.add('vsumin'); }
        else lineTotalEl.textContent = '';
      }
      if (row) row.classList.toggle('is-active', q > 0);
      if (addBtn) {
        if (q > 0) { addBtn.innerHTML = '<i class="fas fa-trash-alt"></i> הסר מהעגלה'; addBtn.classList.add('vgroup-add--remove'); }
        else { addBtn.innerHTML = '<i class="fas fa-cart-plus"></i> הוסף לעגלה'; addBtn.classList.remove('vgroup-add--remove'); }
      }
    }
    if (decBtn) decBtn.addEventListener('click', function(){ setQty(cartQty() - 1); });
    if (incBtn) incBtn.addEventListener('click', function(){ var was = cartQty(); setQty(was + 1); if (was === 0 && window.YMarket && window.YMarket.showToast) window.YMarket.showToast('המוצר נוסף לעגלה'); });
    if (qtyInput) qtyInput.addEventListener('change', function(){ setQty(parseInt(this.value) || 0); });
    if (addBtn) addBtn.addEventListener('click', function(){
      if (cartQty() > 0) { setQty(0); if (window.YMarket && window.YMarket.showToast) window.YMarket.showToast('הוסר מהעגלה'); }
      else { setQty(1); if (window.YMarket && window.YMarket.showToast) window.YMarket.showToast('המוצר נוסף לעגלה'); }
    });
    // Keep in sync if cart changes in another tab
    window.addEventListener('storage', function(e){ if (e.key === 'ym_cart') sync(); });
    sync();
  })();
  </script>`}
  <div id="imgLightbox" class="img-lightbox" aria-hidden="true">
    <button class="img-lightbox__close" type="button" aria-label="סגור">&times;</button>
    <img class="img-lightbox__img" src="" alt="">
  </div>
</body>
</html>`;
}

function cleanDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      cleanDir(full);
      fs.rmdirSync(full);
    } else {
      fs.unlinkSync(full);
    }
  }
}

// Static "301-equivalent" redirect page left at an old Hebrew product URL after it
// migrates to an English seoSlug. Keeps the already-indexed Hebrew URL alive and
// consolidates signals to the new URL via canonical + meta-refresh.
//
// Deliberately NO robots noindex: noindex and rel=canonical are contradictory
// instructions (drop this page vs. fold it into that one), and Google asks not to
// combine them. These stubs still carry real traffic — a 90-day sample of the top
// 200 old Hebrew URLs found 131 stubs serving 2,142 impressions and 79 clicks — so
// the signal is worth consolidating rather than telling Google to discard it.
// The sitemap generator excludes them on the meta-refresh alone, so dropping
// noindex does not put them back into the sitemap.
function buildRedirectStub(targetPath, name) {
  const safeName = (name || '').replace(/"/g, '&quot;');
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
  <meta charset="UTF-8">
  <title>${safeName} | וואי מרקט</title>
  <link rel="canonical" href="${SITE_URL}${targetPath}">
  <!-- ⚠️ חייב להעביר את ה-query string הלאה: 880 עמודי הפניה כאלה חיים באתר,
       וקישור מקמפיין שנוחת על אחד מהם איבד עד היום את תיוג ה-UTM בשקט —
       ההפניה הובילה לכתובת קבועה, והייחוס נמחק לפני שהאנליטיקס בכלל נטען. -->
  <script>location.replace('${targetPath}' + location.search + location.hash);</script>
  <meta http-equiv="refresh" content="0; url=${targetPath}">
</head>
<body>
  <p>הדף עבר לכתובת חדשה. <a href="${targetPath}">המשך לעמוד המוצר ←</a></p>
</body>
</html>`;
}

function main() {
  if (!fs.existsSync(DATA_PATH)) {
    console.error(`Error: ${DATA_PATH} not found.`);
    process.exit(1);
  }

  const data = sanitizeCatalog(JSON.parse(fs.readFileSync(DATA_PATH, 'utf-8')));
  let products = data.items || [];
  const categories = data.categories || [];
  const variantGroupDefs = data.variantGroups || []; // [{id,name,axis,seoSlug}]

  if (products.length === 0) {
    console.log('No products found in data.');
    return;
  }

  // Build variant-group lookups from the FULL item set
  const allProducts = products;
  const groupDefById = new Map(variantGroupDefs.map(g => [g.id, g]));
  const groupMembers = new Map(); // groupId -> [items], sorted by variantSortOrder
  for (const p of allProducts) {
    if (p.variantGroupId == null) continue;
    if (!groupDefById.has(p.variantGroupId)) continue;
    const arr = groupMembers.get(p.variantGroupId) || [];
    arr.push(p);
    groupMembers.set(p.variantGroupId, arr);
  }
  for (const arr of groupMembers.values()) {
    arr.sort((a, b) => (a.variantSortOrder ?? 0) - (b.variantSortOrder ?? 0));
  }
  // Only groups with 2+ members get a unified page; singletons render normally
  const activeGroupIds = new Set([...groupMembers.entries()].filter(([, m]) => m.length > 1).map(([id]) => id));
  // Resolve the group context object passed to generateProductPage
  const groupContext = (gid) => {
    const def = groupDefById.get(gid);
    const members = groupMembers.get(gid);
    return { id: gid, name: def.name, axis: def.axis, seoSlug: def.seoSlug || (members[0].seoSlug || members[0].slug), groupImageUrl: def.groupImageUrl || null, seoTitle: def.seoTitle || null, seoMetaDesc: def.seoMetaDesc || null, seoImageAlt: def.seoImageAlt || null, reviews: def.reviews || [], variants: members };
  };
  // Cross-sell rails link a grouped item to its group page, priced from its cheapest size.
  for (const gid of activeGroupIds) {
    const ctx = groupContext(gid);
    const prices = ctx.variants.map(v => v.saleNis).filter(n => n > 0);
    if (!prices.length) continue;
    const min = Math.min(...prices);
    GROUP_CARDS.set(gid, {
      gid,
      href: `/products/${ctx.seoSlug}/`,
      name: ctx.name,
      img: ctx.groupImageUrl || productImage(ctx.variants[0]),
      price: min,
      from: prices.some(n => n !== min),
    });
  }

  // Optional single-page mode: `--slug=<slug>` regenerates ONE product page
  // without wiping the products directory. Matches an item slug OR a group slug.
  const slugArg = process.argv.find(a => a.startsWith('--slug='));
  let onlyGroupId = null; // when single-page mode targets a group
  if (slugArg) {
    const wanted = decodeURIComponent(slugArg.slice('--slug='.length));
    const matchedGroup = variantGroupDefs.find(g => g.seoSlug === wanted && activeGroupIds.has(g.id));
    if (matchedGroup) {
      onlyGroupId = matchedGroup.id;
      products = groupMembers.get(matchedGroup.id);
      console.log(`Single-page mode: regenerating variant group "${wanted}" (${products.length} variants, no clean)`);
    } else {
      products = products.filter(p => p.slug === wanted || p.seoSlug === wanted);
      if (products.length === 0) {
        console.error(`No product found with slug "${wanted}"`);
        process.exit(1);
      }
      console.log(`Single-page mode: regenerating only "${wanted}" (no clean)`);
    }
  } else {
    // Full build: clean products directory completely
    if (fs.existsSync(PRODUCTS_DIR)) {
      cleanDir(PRODUCTS_DIR);
      console.log('Cleaned old product pages');
    }
  }

  // Write a unified group page at its canonical slug + redirect stubs for members.
  const generatedGroups = new Set();
  function generateGroup(gid) {
    if (generatedGroups.has(gid)) return;
    generatedGroups.add(gid);
    const ctx = groupContext(gid);
    const rep = ctx.variants[0];
    const html = generateProductPage(rep, categories, allProducts, ctx);
    const groupDir = path.join(PRODUCTS_DIR, ctx.seoSlug);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'index.html'), html, 'utf-8');
    // Redirect each member's own URLs (English seoSlug + Hebrew slug) → group page
    const target = `/products/${ctx.seoSlug}/`;
    for (const m of ctx.variants) {
      for (const memberSlug of [m.seoSlug, m.slug]) {
        if (!memberSlug || memberSlug === ctx.seoSlug) continue;
        const d = path.join(PRODUCTS_DIR, memberSlug);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'index.html'), buildRedirectStub(target, m.name), 'utf-8');
      }
    }
    return ctx.variants.length;
  }

  // Generate each product page as /products/{slug}/index.html
  let count = 0, groupCount = 0;
  for (const product of products) {
    // Grouped variant → defer to unified group page (generated once)
    const gid = product.variantGroupId;
    if (gid != null && activeGroupIds.has(gid)) {
      if (!generatedGroups.has(gid)) { generateGroup(gid); groupCount++; }
      continue;
    }

    if (!product.slug) {
      console.warn(`Skipping product ${product.id}: no slug`);
      continue;
    }

    // URL/directory = English seoSlug when present (Hebrew product NAME is preserved
    // in the page content regardless). Falls back to the Hebrew slug.
    const dirSlug = product.seoSlug || product.slug;
    const html = generateProductPage(product, categories, allProducts);
    const slugDir = path.join(PRODUCTS_DIR, dirSlug);
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, 'index.html'), html, 'utf-8');
    count++;

    // Migrated to an English URL? leave a redirect stub at the old Hebrew URL.
    if (product.seoSlug && product.seoSlug !== product.slug) {
      const oldDir = path.join(PRODUCTS_DIR, product.slug);
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(path.join(oldDir, 'index.html'),
        buildRedirectStub(`/products/${product.seoSlug}/`, product.name), 'utf-8');
    }
  }

  // Hand-maintained redirects for URLs the automatic stub above cannot cover.
  // It only knows the product's CURRENT Hebrew slug, so renaming a product orphans
  // whichever slug preceded the rename — the URL starts returning 404 while Google
  // is still sending traffic to it. build/legacy-redirects.json records those.
  let legacyCount = 0;
  const legacyPath = path.join(__dirname, 'legacy-redirects.json');
  if (fs.existsSync(legacyPath)) {
    const { redirects = {} } = JSON.parse(fs.readFileSync(legacyPath, 'utf-8'));
    for (const [from, to] of Object.entries(redirects)) {
      const rel = from.replace(/^\/products\//, '').replace(/\/$/, '');
      if (!rel || rel.includes('..')) continue;
      const dir = path.join(PRODUCTS_DIR, rel);
      // Never clobber a real page that happens to share the path
      if (fs.existsSync(path.join(dir, 'index.html'))) continue;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), buildRedirectStub(to, ''), 'utf-8');
      legacyCount++;
    }
  }

  console.log(`Generated ${count} product pages + ${groupCount} variant-group pages in ${PRODUCTS_DIR}`);
  if (legacyCount) console.log(`Restored ${legacyCount} legacy redirects from legacy-redirects.json`);

  // Agent price list (pricing.md, pricing/*.md, prices.csv) from this same snapshot,
  // so the prices agents read always match the pages just built.
  try {
    require('./generate-pricing').generatePricing();
  } catch (e) {
    console.error('Pricing files skipped: ' + e.message);
  }
}

main();
