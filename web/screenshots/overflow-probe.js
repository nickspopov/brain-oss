// Overflow probe for the Brain web UI (spec §5.2, §5.3), ported from the mock's mock-final/overflow-probe.js.
// The rules are the mock's, unchanged; only the declared scrollers are named by a `data-scroll` attribute instead of
// the mock's classes, and the probe is a function so a page that renders after `load` (the React app) can be probed
// once it has settled. web/screenshots/fleet.spec.ts adds this file with page.addInitScript and calls
// `window.__probeRun()` on every screen; the result is in `window.__probe` = { w, h, bad: string[], info: string[] }.
// Outside Playwright it still runs once on `load` like the mock (result in body[data-probe] or posted to the parent).
// Failures (must be 0):
//   P  the page scrolls sideways (document wider than the viewport)
//   X  content wider than its own box, and the box neither ellipsizes, clips by design nor is a declared scroller
//   B  an element sticks out of its parent's box (left/right) or out of the viewport
//   W  a one-line (nowrap) leaf wraps onto several lines
//   T  text taller than its box (runs out at the bottom)
//   O  two neighbours in one row overlap
//   V  an open overlay (menu, palette) sticks out of the viewport
// Information (reviewed by eye against the overflow policy, spec.md §5):
//   E  one-line ellipsis is cutting text here      C  a 2/3-line clamp is cutting text here
/* global addEventListener, getComputedStyle, parent */
(() => {
  const probe = () => {
    const SCROLLERS = '[data-scroll]';                               // declared sideways scrollers (policy: tables, code, pill rows on a phone); the mock's .scroller>.in, .filters, .panel, .menu
    const OVERLAYS = '.menu,.palette,[data-overlay],[role="menu"],[role="listbox"]';   // the mock's classes, plus the app's markers for open menus and pickers
    // the mock's list, plus visually hidden labels (.sr-only clips to 1 px by design) and form fields (text scrolls inside them natively)
    const SKIP = 'svg,svg *,script,style,head,head *,.caret,br,wbr,.sr-only,input,textarea,select';
    const vw = document.documentElement.clientWidth, bad = [], info = [];
    const txt = el => (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 48);
    const id = el => el.tagName.toLowerCase() + (el.className && el.className.baseVal === undefined && el.className ? '.' + String(el.className).trim().split(/\s+/).join('.') : '');
    const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    // edge-to-edge blocks on a phone (negative side margins inside the page padding) are by design while they stay in the viewport
    const bleeds = [...document.querySelectorAll('body *')].filter(e => vis(e) && (parseFloat(getComputedStyle(e).marginRight) < 0 || parseFloat(getComputedStyle(e).marginLeft) < 0));
    const bleedOk = (el, by) => bleeds.some(b => el !== b && el.contains(b) && b.getBoundingClientRect().right <= vw + 1 && by <= -parseFloat(getComputedStyle(b).marginRight) + 1);
    const clipper = el => { for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).overflowX !== 'visible') return a; return null; };
    if (document.documentElement.scrollWidth > vw + 1) bad.push(`P page ${document.documentElement.scrollWidth} > viewport ${vw}`);
    for (const el of document.querySelectorAll('body *')) {
      if (el.matches(SKIP) || !vis(el)) continue;
      const cs = getComputedStyle(el), r = el.getBoundingClientRect();
      const inScroller = el.closest(SCROLLERS), isScroller = el.matches(SCROLLERS);
      const clips = cs.overflowX !== 'visible';
      // X / E / C
      const hostsOverlay = !!el.querySelector(OVERLAYS);   // an open menu is absolutely positioned: it overlays, it does not stretch its host
      if (el.matches(OVERLAYS) && (r.right > vw + 1 || r.left < -1)) bad.push(`V ${id(el)} [${Math.round(r.left)}..${Math.round(r.right)}] out of the viewport ${vw}`);
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && !hostsOverlay && !(inScroller && !isScroller)) {
        if (cs.textOverflow === 'ellipsis' && clips) info.push(`E ${id(el)} | ${txt(el)}`);
        else if (!isScroller && !clips && !bleedOk(el, el.scrollWidth - el.clientWidth)) bad.push(`X ${id(el)} ${el.scrollWidth}>${el.clientWidth} | ${txt(el)}`);
        else if (!isScroller && clips && cs.textOverflow !== 'ellipsis' && !cs.webkitLineClamp.match(/\d/)) bad.push(`X(clipped) ${id(el)} ${el.scrollWidth}>${el.clientWidth} | ${txt(el)}`);
      }
      if (/\d/.test(cs.webkitLineClamp) && el.scrollHeight > el.clientHeight + 1) info.push(`C ${id(el)} | ${txt(el)}`);
      // B: out of the parent's box or of the viewport
      const p = el.parentElement;
      if (p && !['fixed', 'absolute', 'sticky'].includes(cs.position) && !inScroller) {
        const pr = p.getBoundingClientRect(), pcs = getComputedStyle(p);
        const neg = parseFloat(cs.marginLeft) < 0 || parseFloat(cs.marginRight) < 0;      // edge-to-edge cards on a phone are by design
        if (pcs.overflowX === 'visible' && pcs.display !== 'contents' && pcs.display !== 'inline' && !neg && (r.right > pr.right + 1 || r.left < pr.left - 1)) bad.push(`B ${id(el)} [${Math.round(r.left)}..${Math.round(r.right)}] out of ${id(p)} [${Math.round(pr.left)}..${Math.round(pr.right)}] | ${txt(el)}`);
        if ((r.right > vw + 1 || r.left < -1) && !clipper(el)) bad.push(`B ${id(el)} [${Math.round(r.left)}..${Math.round(r.right)}] out of the viewport ${vw} | ${txt(el)}`);
      }
      // W: a nowrap leaf on several lines
      const tops = new Set([...el.getClientRects()].map(q => Math.round(q.top / 4)));   // an ellipsized inline reports several rects on ONE line; a wrap has several tops
      if (cs.whiteSpace === 'nowrap' && el.children.length === 0 && tops.size > 1) bad.push(`W ${id(el)} | ${txt(el)}`);
      // T: text taller than its box
      if (el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 2 && !hostsOverlay && cs.overflowY === 'visible' && cs.display !== 'inline' && !el.matches('html,body,.app,.main,.sidebar')) bad.push(`T ${id(el)} ${el.scrollHeight}>${el.clientHeight} | ${txt(el)}`);
      // O: neighbours in a flex row overlap
      if ((cs.display === 'flex' || cs.display === 'inline-flex') && !cs.flexDirection.startsWith('column')) {
        const kids = [...el.children].filter(k => vis(k) && !k.matches(SKIP) && !['fixed', 'absolute'].includes(getComputedStyle(k).position));
        for (let i = 1; i < kids.length; i++) {
          const a = kids[i - 1].getBoundingClientRect(), b = kids[i].getBoundingClientRect();
          const sameRow = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2;
          if (sameRow && a.right > b.left + 1.5 && parseFloat(getComputedStyle(kids[i]).marginLeft) >= 0) bad.push(`O ${id(kids[i - 1])} overlaps ${id(kids[i])} by ${Math.round(a.right - b.left)} in ${id(el)} | ${txt(el)}`);
        }
      }
    }
    return { w: vw, h: document.documentElement.scrollHeight, bad, info };
  };
  window.__probeRun = () => (window.__probe = probe());
  addEventListener('load', () => {
    if (window.__probeManual) return;
    const out = JSON.stringify(window.__probeRun());
    if (parent !== window) parent.postMessage(out, '*');
    else document.body.setAttribute('data-probe', out);
  });
})();
