#!/usr/bin/env node
/*
 * Sources (readable; edit these, never the generated files):
 *   src/index.src.html          home page: el markup with data-i18n* attributes
 *                               and the I18N dictionary inside its <script>
 *   src/privacy.src.html        privacy page (el); src/<lang>/privacy.src.html
 *                               for en/it/de/fr/es
 *   src/404.src.html            404 page (absolute /... paths, noindex)
 *   src/protect.js              right-click / devtools-shortcut blocker
 *
 * Generated (what the site serves):
 *   index.html, en|it|de|fr|es/index.html   home page rendered per language, so
 *                                           the raw HTML is already in the right
 *                                           language without running JS
 *   privacy.html, en|it|de|fr|es/privacy.html, 404.html
 *   protect.js
 *
 * Every page gets <meta name="referrer"> and <script src="/protect.js?v=1" defer>.
 * Production build (default): inline JS and protect.js obfuscated, <style>
 * minified, JSON-LD whitespace removed, HTML whitespace collapsed. The very last
 * step adds a Content-Security-Policy <meta> whose script-src lists the sha256
 * of each inline <script> exactly as written to disk. The home pages' CSP also
 * allows the contact form's hCaptcha (CONTACT_FORM_CSP); the other pages' does not.
 *
 * Run: node build.js          production build
 *      node build.js --dev    same pages without obfuscation/minification, for
 *                             debugging (run `node build.js` again before committing)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { JSDOM } = require('jsdom');
const JavaScriptObfuscator = require('javascript-obfuscator');
const CleanCSS = require('clean-css');
const { minify: minifyHtml } = require('html-minifier-terser');

const DEV = process.argv.includes('--dev');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'src');
const HOME_SOURCE = 'index.src.html';
const LANGS = ['el', 'en', 'it', 'de', 'fr', 'es'];
const OUTPUT_PATH = {
  el: 'index.html',
  en: 'en/index.html',
  it: 'it/index.html',
  de: 'de/index.html',
  fr: 'fr/index.html',
  es: 'es/index.html'
};

// Hand-written pages: copied from src/ (path inside src/ -> output path),
// with only the shared <head> tags added and the code minified.
const STATIC_PAGES = [
  ['privacy.src.html', 'privacy.html'],
  ['en/privacy.src.html', 'en/privacy.html'],
  ['it/privacy.src.html', 'it/privacy.html'],
  ['de/privacy.src.html', 'de/privacy.html'],
  ['fr/privacy.src.html', 'fr/privacy.html'],
  ['es/privacy.src.html', 'es/privacy.html'],
  ['404.src.html', '404.html']
];

const PROTECT_SOURCE = 'protect.js';           // in src/
const PROTECT_OUTPUT = 'protect.js';           // in the site root
const PROTECT_SCRIPT_SRC = '/protect.js?v=1';  // bump ?v= when protect.js changes
const REFERRER_POLICY = 'strict-origin-when-cross-origin';

// Extra sources for the pages with the contact form (the 6 home pages): the
// Web3Forms client script, and the hCaptcha widget it loads. hCaptcha's own list:
// https://docs.hcaptcha.com/#content-security-policy-settings (no specific
// subdomains, because its asset hosts change).
const HCAPTCHA_SOURCES = ' https://hcaptcha.com https://*.hcaptcha.com';
const CONTACT_FORM_CSP = {
  script: ' https://web3forms.com' + HCAPTCHA_SOURCES,
  style: HCAPTCHA_SOURCES,
  connect: HCAPTCHA_SOURCES,
  frame: HCAPTCHA_SOURCES
};
const NO_EXTRA_CSP = { script: '', style: '', connect: '', frame: '' };

function contentSecurityPolicy(scriptHashes, contactForm) {
  const extra = contactForm ? CONTACT_FORM_CSP : NO_EXTRA_CSP;
  return [
    "default-src 'self'",
    "script-src 'self'" + extra.script + scriptHashes.map((h) => ` 'sha256-${h}'`).join(''),
    "style-src 'self' 'unsafe-inline'" + extra.style,
    "img-src 'self'",
    "font-src 'self'",
    'connect-src https://api.web3forms.com' + extra.connect,
    'frame-src https://maps.google.com https://www.google.com' + extra.frame,
    "form-action 'self' https://api.web3forms.com",
    "base-uri 'self'",
    "object-src 'none'"
  ].join('; ');
}

// A production page may be at most 25% larger than the plain page (see
// buildPage). Each page starts at the first stringArrayThreshold; a page that
// comes out larger is rebuilt with the next, lower one (the base64 decoder
// alone is ~2 KB, which matters on the small pages with a one-line script).
const MAX_GROWTH = 1.25;
const STRING_ARRAY_THRESHOLDS = [0.75, 0.5, 0.25, 0];

const OBFUSCATOR_OPTIONS = {
  compact: true,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: STRING_ARRAY_THRESHOLDS[0],
  stringArrayRotate: true,   // called rotateStringArray before javascript-obfuscator 4
  stringArrayShuffle: true,  // called shuffleStringArray before javascript-obfuscator 4
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  selfDefending: false,
  debugProtection: false,
  disableConsoleOutput: false,
  transformObjectKeys: false,
  seed: 1953                 // fixed seed: same source gives the same output and hashes
};

const HTML_MINIFIER_OPTIONS = {
  collapseWhitespace: true,
  conservativeCollapse: true,  // whitespace runs become one space, never removed
  removeComments: true,
  caseSensitive: true,         // keep tag/attribute names exactly as they are
  minifyJS: false,
  minifyCSS: false,
  // The minifier always strips the spaces in the viewport content; keep the tag as is.
  // assertSameMarkup() fails the build if any other attribute or text changes.
  ignoreCustomFragments: [/<meta name="viewport"[^>]*>/]
};

// Per-language <head> metadata (title/description/OG/Twitter). This is the
// single source of truth for meta tags going forward — edit here, not in
// the generated files.
const META = {
  el: {
    title: 'Testa',
    description: 'TESTA – Ι. Ρουμελιώτης & Σια Ο.Ε: βιοτεχνία κλειδαριών, κυλίνδρων και κλειδιών ασφαλείας στην Αθήνα από το 1953. Ποιότητα Made in Greece με 5 χρόνια εγγύηση.',
    ogSiteName: 'TESTA · Ι. Ρουμελιώτης & Σια Ο.Ε',
    ogTitle: 'TESTA · Ι. Ρουμελιώτης & Σια Ο.Ε — Ασφάλεια που κρατά, από το 1953',
    ogDescription: 'Βιοτεχνία κλειδαριών, κυλίνδρων και κλειδιών ασφαλείας στην Αθήνα από το 1953. Ποιότητα Made in Greece με 5 χρόνια εγγύηση.',
    ogLocale: 'el_GR',
    twitterTitle: 'TESTA · Ι. Ρουμελιώτης & Σια Ο.Ε — Ασφάλεια που κρατά, από το 1953',
    twitterDescription: 'Βιοτεχνία κλειδαριών, κυλίνδρων και κλειδιών ασφαλείας στην Αθήνα από το 1953. Ποιότητα Made in Greece με 5 χρόνια εγγύηση.'
  },
  en: {
    title: 'Testa',
    description: 'TESTA – I. Roumeliotis & Sia O.E: lock, cylinder and security key workshop in Athens since 1953. Made in Greece quality with a 5-year warranty.',
    ogSiteName: 'TESTA · I. Roumeliotis & Sia O.E',
    ogTitle: 'TESTA · I. Roumeliotis & Sia O.E — Security that lasts, since 1953',
    ogDescription: 'Lock, cylinder and security key workshop in Athens since 1953. Made in Greece quality with a 5-year warranty.',
    ogLocale: 'en_US',
    twitterTitle: 'TESTA · I. Roumeliotis & Sia O.E — Security that lasts, since 1953',
    twitterDescription: 'Lock, cylinder and security key workshop in Athens since 1953. Made in Greece quality with a 5-year warranty.'
  },
  it: {
    title: 'Testa',
    description: 'TESTA – I. Roumeliotis & Sia O.E: officina di serrature, cilindri e chiavi di sicurezza ad Atene dal 1953. Qualità Made in Greece con 5 anni di garanzia.',
    ogSiteName: 'TESTA · I. Roumeliotis & Sia O.E',
    ogTitle: 'TESTA · I. Roumeliotis & Sia O.E — Sicurezza che dura, dal 1953',
    ogDescription: 'Officina di serrature, cilindri e chiavi di sicurezza ad Atene dal 1953. Qualità Made in Greece con 5 anni di garanzia.',
    ogLocale: 'it_IT',
    twitterTitle: 'TESTA · I. Roumeliotis & Sia O.E — Sicurezza che dura, dal 1953',
    twitterDescription: 'Officina di serrature, cilindri e chiavi di sicurezza ad Atene dal 1953. Qualità Made in Greece con 5 anni di garanzia.'
  },
  de: {
    title: 'Testa',
    description: 'TESTA – I. Roumeliotis & Sia O.E: Werkstatt für Schlösser, Zylinder und Sicherheitsschlüssel in Athen seit 1953. Made in Greece Qualität mit 5 Jahren Garantie.',
    ogSiteName: 'TESTA · I. Roumeliotis & Sia O.E',
    ogTitle: 'TESTA · I. Roumeliotis & Sia O.E — Sicherheit, die hält, seit 1953',
    ogDescription: 'Werkstatt für Schlösser, Zylinder und Sicherheitsschlüssel in Athen seit 1953. Made in Greece Qualität mit 5 Jahren Garantie.',
    ogLocale: 'de_DE',
    twitterTitle: 'TESTA · I. Roumeliotis & Sia O.E — Sicherheit, die hält, seit 1953',
    twitterDescription: 'Werkstatt für Schlösser, Zylinder und Sicherheitsschlüssel in Athen seit 1953. Made in Greece Qualität mit 5 Jahren Garantie.'
  },
  fr: {
    title: 'Testa',
    description: 'TESTA – I. Roumeliotis & Sia O.E : atelier de serrures, cylindres et clés de sécurité à Athènes depuis 1953. Qualité Made in Greece avec 5 ans de garantie.',
    ogSiteName: 'TESTA · I. Roumeliotis & Sia O.E',
    ogTitle: 'TESTA · I. Roumeliotis & Sia O.E — Une sécurité durable, depuis 1953',
    ogDescription: 'Atelier de serrures, cylindres et clés de sécurité à Athènes depuis 1953. Qualité Made in Greece avec 5 ans de garantie.',
    ogLocale: 'fr_FR',
    twitterTitle: 'TESTA · I. Roumeliotis & Sia O.E — Une sécurité durable, depuis 1953',
    twitterDescription: 'Atelier de serrures, cylindres et clés de sécurité à Athènes depuis 1953. Qualité Made in Greece avec 5 ans de garantie.'
  },
  es: {
    title: 'Testa',
    description: 'TESTA – I. Roumeliotis & Sia O.E: taller de cerraduras, cilindros y llaves de seguridad en Atenas desde 1953. Calidad Made in Greece con 5 años de garantía.',
    ogSiteName: 'TESTA · I. Roumeliotis & Sia O.E',
    ogTitle: 'TESTA · I. Roumeliotis & Sia O.E — Seguridad que perdura, desde 1953',
    ogDescription: 'Taller de cerraduras, cilindros y llaves de seguridad en Atenas desde 1953. Calidad Made in Greece con 5 años de garantía.',
    ogLocale: 'es_ES',
    twitterTitle: 'TESTA · I. Roumeliotis & Sia O.E — Seguridad que perdura, desde 1953',
    twitterDescription: 'Taller de cerraduras, cilindros y llaves de seguridad en Atenas desde 1953. Calidad Made in Greece con 5 años de garantía.'
  }
};

function canonicalUrl(lang) {
  return lang === 'el' ? 'https://www.testa.gr/' : `https://www.testa.gr/${lang}/`;
}

function extractI18N(html) {
  const startMarker = 'var I18N = {';
  const startIdx = html.indexOf(startMarker);
  if (startIdx === -1) throw new Error('I18N dictionary not found in source file');
  let i = startIdx + startMarker.length - 1; // at the opening {
  let depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  const objText = html.slice(startIdx + 'var I18N = '.length, i);
  // eslint-disable-next-line no-new-func
  const I18N = new Function('return (' + objText + ');')();
  return I18N;
}

function readSource(relPath) {
  let text = fs.readFileSync(path.join(SRC, relPath), 'utf8');
  // A leading BOM becomes body text in JSDOM, which empties <head>.
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  // Whitespace after </html> would be parsed into <body> and add a blank line.
  return text.trimEnd();
}

function writeOutput(relPath, text) {
  const outPath = path.join(ROOT, relPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, text, 'utf8');
}

function renderHome(sourceHtml, I18N, lang) {
  const dom = new JSDOM(sourceHtml);
  const doc = dom.window.document;

  // <html lang="">
  doc.documentElement.setAttribute('lang', lang);

  // <title>
  const titleEl = doc.querySelector('title');
  if (titleEl) titleEl.textContent = META[lang].title;

  // meta description
  const descMeta = doc.querySelector('meta[name="description"]');
  if (descMeta) descMeta.setAttribute('content', META[lang].description);

  // canonical
  const canonical = doc.querySelector('link[rel="canonical"]');
  if (canonical) canonical.setAttribute('href', canonicalUrl(lang));

  // hreflang alternates — identical set on every page, just verify present
  LANGS.concat('x-default').forEach((code) => {
    const href = code === 'x-default' ? canonicalUrl('el') : canonicalUrl(code);
    const el = doc.querySelector(`link[rel="alternate"][hreflang="${code}"]`);
    if (!el) throw new Error(`[${lang}] missing hreflang alternate for ${code}`);
    el.setAttribute('href', href);
  });

  // OpenGraph / Twitter
  const setMeta = (selector, value) => {
    const el = doc.querySelector(selector);
    if (el) el.setAttribute('content', value);
  };
  setMeta('meta[property="og:site_name"]', META[lang].ogSiteName);
  setMeta('meta[property="og:title"]', META[lang].ogTitle);
  setMeta('meta[property="og:description"]', META[lang].ogDescription);
  setMeta('meta[property="og:url"]', canonicalUrl(lang));
  setMeta('meta[property="og:locale"]', META[lang].ogLocale);
  setMeta('meta[name="twitter:title"]', META[lang].twitterTitle);
  setMeta('meta[name="twitter:description"]', META[lang].twitterDescription);

  // Body content translation — this is what makes the raw HTML correct
  // without relying on JS running first.
  const counts = { text: 0, html: 0, placeholder: 0, alt: 0, aria: 0, title: 0 };
  const translate = (attr, kind, apply) => {
    doc.querySelectorAll(`[${attr}]`).forEach((el) => {
      const entry = I18N[el.getAttribute(attr)];
      if (entry && entry[lang] != null) {
        apply(el, entry[lang]);
        counts[kind]++;
      }
    });
  };
  translate('data-i18n', 'text', (el, v) => { el.textContent = v; });
  translate('data-i18n-html', 'html', (el, v) => { el.innerHTML = v; });
  translate('data-i18n-placeholder', 'placeholder', (el, v) => el.setAttribute('placeholder', v));
  translate('data-i18n-alt', 'alt', (el, v) => el.setAttribute('alt', v));
  translate('data-i18n-aria', 'aria', (el, v) => el.setAttribute('aria-label', v));
  translate('data-i18n-title', 'title', (el, v) => el.setAttribute('title', v));

  // Language switcher initial state (is-active class + visible label)
  // matches the page's own language before any JS runs.
  const langOptions = doc.querySelectorAll('.lang-option');
  let activeLabel = null;
  langOptions.forEach((btn) => {
    const isActive = btn.getAttribute('data-lang') === lang;
    btn.classList.toggle('is-active', isActive);
    if (isActive) activeLabel = btn.textContent;
  });
  const langCurrentLabel = doc.getElementById('langCurrentLabel');
  if (langCurrentLabel && activeLabel) langCurrentLabel.textContent = activeLabel;

  // Non-root pages live one directory down — fix root-relative asset
  // paths (images/, files/) accordingly. CSS @font-face URLs already use
  // absolute "/fonts/..." paths so they need no adjustment.
  if (lang !== 'el') {
    doc.querySelectorAll('img[src^="images/"]').forEach((img) => {
      img.setAttribute('src', '../' + img.getAttribute('src'));
    });
    doc.querySelectorAll('link[href^="images/"]').forEach((link) => {
      link.setAttribute('href', '../' + link.getAttribute('href'));
    });
    doc.querySelectorAll('a[href^="files/"]').forEach((a) => {
      a.setAttribute('href', '../' + a.getAttribute('href'));
    });
  }

  // Patch the inline <script> for correct navigation base + current lang.
  let scriptPatched = false;
  doc.querySelectorAll('script:not([src])').forEach((s) => {
    if (s.textContent.includes('var LANG_BASE =')) {
      s.textContent = s.textContent
        .replace(/var LANG_BASE = '[^']*';/, `var LANG_BASE = '${lang === 'el' ? '' : '../'}';`)
        .replace(/var currentLang = '[^']*';/, `var currentLang = '${lang}';`);
      scriptPatched = true;
    }
  });
  if (!scriptPatched) throw new Error(`[${lang}] could not patch LANG_BASE/currentLang in inline script`);

  return { doc, counts };
}

// <meta name="referrer"> after the viewport meta, protect.js at the end of <head>.
function addSharedHead(doc, label) {
  const head = doc.head;
  if (head.querySelector('meta[name="referrer"], meta[http-equiv], script[src^="/protect.js"]')) {
    throw new Error(`[${label}] the source already has a referrer/CSP/protect.js tag; the build adds these`);
  }
  const anchor = head.querySelector('meta[name="viewport"]') || head.querySelector('meta[charset]');
  if (!anchor) throw new Error(`[${label}] no <meta name="viewport"> or <meta charset> in <head>`);
  const referrer = doc.createElement('meta');
  referrer.setAttribute('name', 'referrer');
  referrer.setAttribute('content', REFERRER_POLICY);
  anchor.after('\n', referrer);
  const protect = doc.createElement('script');
  protect.setAttribute('src', PROTECT_SCRIPT_SRC);
  protect.setAttribute('defer', '');
  head.append(protect, '\n');
}

function scriptType(scriptEl) {
  return (scriptEl.getAttribute('type') || '').trim().toLowerCase();
}

function obfuscate(code, stringArrayThreshold) {
  // At threshold 0 no string of the code goes into the string array, but the
  // obfuscator still emits the array and its decoder for its own rotation
  // check. That is ~2 KB of dead weight, so the array is switched off then.
  const options = { ...OBFUSCATOR_OPTIONS, stringArrayThreshold, stringArray: stringArrayThreshold > 0 };
  return JavaScriptObfuscator.obfuscate(code, options).getObfuscatedCode();
}

// Removes the whitespace between JSON tokens; string contents stay byte for byte.
function compactJson(text, label) {
  const BACKSLASH = String.fromCharCode(92);
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === BACKSLASH) escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      out += ch;
    }
  }
  if (JSON.stringify(JSON.parse(out)) !== JSON.stringify(JSON.parse(text))) {
    throw new Error(`[${label}] JSON-LD content changed while removing whitespace`);
  }
  return out;
}

const cleanCss = new CleanCSS({ level: 1 });
function minifyCss(css, label) {
  const result = cleanCss.minify(css);
  if (result.errors.length) throw new Error(`[${label}] CSS: ${result.errors.join('; ')}`);
  result.warnings.forEach((w) => console.warn(`[${label}] CSS warning: ${w}`));
  return result.styles;
}

// Inline scripts in a serialized page: [{ attrs, body }]. Script bodies are
// checked below never to contain "</script", so this match is exact.
function inlineScripts(html) {
  const found = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (/\ssrc\s*=/i.test(' ' + m[1])) continue;
    found.push({ attrs: m[1], body: m[2] });
  }
  return found;
}

function isJsonLdAttrs(attrs) {
  return /\btype\s*=\s*"application\/ld\+json"/i.test(attrs);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('base64');
}

// Last step: hash the inline scripts as they are in the final text and put
// the CSP <meta> right after <meta charset>. Nothing changes the page afterwards.
function addCsp(html, label, readable, contactForm) {
  const executable = inlineScripts(html).filter((s) => !isJsonLdAttrs(s.attrs));
  const hashes = executable.map((s) => sha256(s.body));
  const charset = /<meta charset="utf-8">/i.exec(html);
  if (!charset) throw new Error(`[${label}] <meta charset="UTF-8"> not found`);
  const at = charset.index + charset[0].length;
  const meta = `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(hashes, contactForm)}">`;
  const out = html.slice(0, at) + (readable ? '\n' : '') + meta + html.slice(at);

  // Re-parse the final page the way a browser would and confirm the hashes.
  const doc = new JSDOM(out).window.document;
  const cspMeta = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
  const parsed = [...doc.querySelectorAll('script:not([src])')].filter((s) => scriptType(s) !== 'application/ld+json');
  if (!cspMeta || cspMeta.getAttribute('content') !== contentSecurityPolicy(hashes, contactForm)) {
    throw new Error(`[${label}] CSP meta not found after insertion`);
  }
  if (parsed.length !== hashes.length || parsed.some((s, i) => sha256(s.textContent) !== hashes[i])) {
    throw new Error(`[${label}] inline script hashes do not match the final page`);
  }
  return { html: out, hashes };
}

// stringArrayThreshold === null: readable page (no obfuscation/minification).
// contactForm: the page has the contact form (adds CONTACT_FORM_CSP).
async function finishPage(doc, label, stringArrayThreshold, contactForm) {
  const readable = stringArrayThreshold === null;
  doc.querySelectorAll('script:not([src])').forEach((s) => {
    const type = scriptType(s);
    if (type === 'application/ld+json') {
      if (!readable) s.textContent = compactJson(s.textContent, label);
    } else if (type === '' || type === 'text/javascript') {
      if (!readable) s.textContent = obfuscate(s.textContent, stringArrayThreshold);
    } else {
      throw new Error(`[${label}] unexpected <script type="${type}">`);
    }
  });
  if (!readable) {
    doc.querySelectorAll('style').forEach((st) => { st.textContent = minifyCss(st.textContent, label); });
  }

  let html = serialize(doc);

  const scriptsBefore = inlineScripts(html);
  scriptsBefore.forEach((s) => {
    if (/<\/script|<!--|<script/i.test(s.body)) throw new Error(`[${label}] inline script contains </script, <!-- or <script`);
    if (s.body.includes('\r')) throw new Error(`[${label}] inline script contains CR`);
  });

  if (!readable) {
    const unminified = html;
    html = await minifyHtml(html, HTML_MINIFIER_OPTIONS);
    const scriptsAfter = inlineScripts(html);
    const same = scriptsAfter.length === scriptsBefore.length &&
      scriptsAfter.every((s, i) => s.body === scriptsBefore[i].body);
    if (!same) throw new Error(`[${label}] HTML minifier changed an inline script`);
    assertSameMarkup(unminified, html, label);
  }

  // JSDOM writes defer="" (and the minifier would write defer="defer"); keep
  // the tag exactly as <script ... defer>.
  const protectTag = `<script src="${PROTECT_SCRIPT_SRC}" defer=""></script>`;
  const parts = html.split(protectTag);
  if (parts.length !== 2) throw new Error(`[${label}] expected one protect.js tag, found ${parts.length - 1}`);
  html = parts.join(`<script src="${PROTECT_SCRIPT_SRC}" defer></script>`);

  return addCsp(html, label, readable, contactForm);
}

// The minified page must have the same elements, in the same order, with the
// same attributes (names and values) and the same text apart from whitespace
// runs, which become a single space.
function assertSameMarkup(beforeHtml, afterHtml, label) {
  const describe = (html) => {
    const doc = new JSDOM(html).window.document;
    return [...doc.querySelectorAll('*')].map((el) => {
      const attrs = [...el.attributes].map((a) => `${a.name}=${JSON.stringify(a.value)}`).join(' ');
      const text = [...el.childNodes].filter((n) => n.nodeType === 3)
        .map((n) => n.data).join('').replace(/[ \t\n\r\f]+/g, ' ');
      return `<${el.tagName} ${attrs}> ${JSON.stringify(text)}`;
    });
  };
  const before = describe(beforeHtml);
  const after = describe(afterHtml);
  const n = Math.max(before.length, after.length);
  for (let i = 0; i < n; i++) {
    if (before[i] !== after[i]) {
      throw new Error(`[${label}] HTML minifier changed the markup at element ${i}:\n  before: ${String(before[i]).slice(0, 300)}\n  after:  ${String(after[i]).slice(0, 300)}`);
    }
  }
}

function serialize(doc) {
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML + '\n';
}

// makeDoc() returns a fresh rendered document each time (finishPage changes it).
// The size limit is measured against the plain page: rendered from the source
// without the build's head tags and without minification, i.e. the page as the
// site served it before obfuscation was added.
async function buildPage(makeDoc, label, contactForm) {
  const plainBytes = Buffer.byteLength(serialize(makeDoc()));
  const withHead = () => { const doc = makeDoc(); addSharedHead(doc, label); return doc; };
  if (DEV) return { ...(await finishPage(withHead(), label, null, contactForm)), plainBytes, threshold: '-' };
  for (const threshold of STRING_ARRAY_THRESHOLDS) {
    const built = await finishPage(withHead(), label, threshold, contactForm);
    if (Buffer.byteLength(built.html) <= plainBytes * MAX_GROWTH) {
      return { ...built, plainBytes, threshold };
    }
  }
  throw new Error(`[${label}] more than ${Math.round((MAX_GROWTH - 1) * 100)}% larger than the plain page even with stringArrayThreshold 0`);
}

function reportRow(out, built, extra) {
  const bytes = Buffer.byteLength(built.html);
  return {
    out,
    bytes,
    plain: built.plainBytes,
    growth: ((bytes / built.plainBytes - 1) * 100).toFixed(1) + '%',
    threshold: built.threshold,
    inlineScripts: built.hashes.length,
    ...extra
  };
}

async function main() {
  const report = [];
  const sourceHtml = readSource(HOME_SOURCE);
  const I18N = extractI18N(sourceHtml);

  // Sanity check: every language must have a value for every key.
  const missing = [];
  for (const key of Object.keys(I18N)) {
    for (const lang of LANGS) {
      if (I18N[key][lang] == null) missing.push(`${key}.${lang}`);
    }
  }
  if (missing.length) {
    throw new Error('Missing I18N entries, aborting build: ' + missing.join(', '));
  }

  for (const lang of LANGS) {
    const out = OUTPUT_PATH[lang];
    let counts;
    const built = await buildPage(() => {
      const rendered = renderHome(sourceHtml, I18N, lang);
      counts = rendered.counts;
      return rendered.doc;
    }, out, true);
    writeOutput(out, built.html);
    report.push(reportRow(out, built, counts));
  }

  for (const [srcRel, out] of STATIC_PAGES) {
    const source = readSource(srcRel);
    const built = await buildPage(() => new JSDOM(source).window.document, out, false);
    writeOutput(out, built.html);
    report.push(reportRow(out, built));
  }

  const protectSource = fs.readFileSync(path.join(SRC, PROTECT_SOURCE), 'utf8');
  const protectJs = DEV ? protectSource : obfuscate(protectSource, STRING_ARRAY_THRESHOLDS[0]) + '\n';
  writeOutput(PROTECT_OUTPUT, protectJs);
  report.push({ out: PROTECT_OUTPUT, bytes: Buffer.byteLength(protectJs), plain: Buffer.byteLength(protectSource) });

  console.log(DEV ? 'DEV build (no obfuscation/minification)' : 'Production build');
  console.table(report);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
