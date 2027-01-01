// The "Copy" button beside every command block of the website and the guide: copies the
// block's text exactly (as written, comments included: the shell ignores them), says
// "Copied" for a moment, and works without the clipboard API (an older browser, or a page
// not served over HTTPS) through a hidden text area. An external script, not inline: the
// site's content security policy hashes inline scripts.

/** The script for blocks matching `selector`. */
export function copyJs(selector) {
  return `// Copy buttons for ${selector} blocks. Generated: see scripts/copy-button.mjs.
(function () {
  function copy(text, done) {
    function fallback() {
      var t = document.createElement("textarea");
      t.value = text;
      t.setAttribute("readonly", "");
      t.style.position = "fixed";
      t.style.top = "0";
      t.style.opacity = "0";
      document.body.appendChild(t);
      t.select();
      try {
        if (document.execCommand("copy")) done();
      } catch (e) {}
      document.body.removeChild(t);
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }
  document.querySelectorAll(${JSON.stringify(selector)}).forEach(function (el) {
    if (el.parentNode && el.parentNode.classList && el.parentNode.classList.contains("cc-copy-wrap")) return;
    var text = el.textContent.replace(/\\s+$/, "");
    if (!text) return;
    var wrap = document.createElement("div");
    wrap.className = "cc-copy-wrap";
    el.parentNode.insertBefore(wrap, el);
    wrap.appendChild(el);
    var b = document.createElement("button");
    b.type = "button";
    b.className = "cc-copy";
    b.textContent = "Copy";
    b.setAttribute("aria-label", "Copy to the clipboard");
    b.addEventListener("click", function () {
      copy(text, function () {
        b.textContent = "Copied";
        b.classList.add("ok");
        setTimeout(function () {
          b.textContent = "Copy";
          b.classList.remove("ok");
        }, 1600);
      });
    });
    wrap.appendChild(b);
  });
})();
`;
}

/** The button's style: on the right of the block, outside its horizontal scroll, hidden in print. */
export const COPY_CSS = `.cc-copy-wrap{position:relative}
.cc-copy-wrap>pre,.cc-copy-wrap>.cc-term{padding-right:84px}
.cc-copy{position:absolute;top:10px;right:10px;font:600 .78rem/1 system-ui,sans-serif;padding:6px 10px;border-radius:7px;border:1px solid currentColor;background:transparent;color:inherit;opacity:.75;cursor:pointer}
.cc-copy-wrap>.cc-term+.cc-copy{color:#d7e3f4}
.cc-copy:hover,.cc-copy:focus-visible{opacity:1}
.cc-copy:focus-visible{outline:2px solid #7fb3ff;outline-offset:2px}
.cc-copy.ok{border-color:#3fb950;color:#3fb950}
@media print{.cc-copy{display:none!important}.cc-copy-wrap>pre,.cc-copy-wrap>.cc-term{padding-right:18px}}
`;
