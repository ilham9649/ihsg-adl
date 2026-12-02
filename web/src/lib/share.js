// ──────────────────────────────────────────────
// Share — the header's Share button.
// ──────────────────────────────────────────────
// On a phone it opens the system share sheet (Instagram, WhatsApp, anything the
// reader has installed). On a desktop, where that sheet is thin or missing, it
// opens a small menu: copy the link, or one of the common networks.
//
// It shares the address as it is when clicked, so a page's state that lives in
// the URL goes with it (Bandarmology's #CODE). The networks' share pages are
// plain links opened in a new tab: no third-party script is loaded, and the CSP
// stays 'self'.

const btn = document.getElementById('share-btn');
const menu = document.getElementById('share-menu');

const NETWORKS = {
  whatsapp: (url, text) => `https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`,
  x: (url, text) => `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`,
  telegram: (url, text) => `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`,
  threads: (url, text) => `https://www.threads.net/intent/post?text=${encodeURIComponent(`${text} ${url}`)}`,
  linkedin: url => `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`,
  facebook: url => `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`,
};

const shareText = () => document.title;

function open() {
  const url = location.href, text = shareText();
  for (const a of menu.querySelectorAll('a[data-share]')) a.href = NETWORKS[a.dataset.share](url, text);
  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  menu.querySelector('[role="menuitem"]').focus();
}

function close({ focus = false } = {}) {
  if (menu.hidden) return;
  menu.hidden = true;
  btn.setAttribute('aria-expanded', 'false');
  if (focus) btn.focus();
}

async function copyLink(item) {
  const label = item.textContent;
  try {
    await navigator.clipboard.writeText(location.href);
    item.textContent = 'Link copied';
  } catch {
    item.textContent = 'Copy failed';
  }
  setTimeout(() => { item.textContent = label; close(); }, 1200);
}

if (btn && menu) {
  // Touch devices get the system sheet; a mouse gets the menu.
  const nativeSheet = () => typeof navigator.share === 'function' && matchMedia('(pointer: coarse)').matches;

  btn.addEventListener('click', async () => {
    if (nativeSheet()) {
      try {
        await navigator.share({ title: shareText(), url: location.href });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return; // the reader closed the sheet
        // Any other failure: fall through to the menu.
      }
    }
    menu.hidden ? open() : close();
  });

  menu.addEventListener('click', e => {
    const item = e.target.closest('[data-share]');
    if (!item) return;
    if (item.dataset.share === 'copy') copyLink(item);
    else close();
  });

  document.addEventListener('click', e => {
    if (!e.target.closest('.share')) close();
  });

  document.addEventListener('keydown', e => {
    if (menu.hidden) return;
    if (e.key === 'Escape') { close({ focus: true }); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const i = items.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
      items[next].focus();
    }
  });
}
