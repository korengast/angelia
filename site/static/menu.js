// The phone menu (<details class="menu">) opens without this file. This closes it: when a link in it is
// used, on a tap outside it, when Tab leaves it, on Escape, and when the browser brings the page back with Back.
const menu = document.querySelector('.menu');
if (menu) {
  // pointerdown, not click: Safari on iPhone sends the document no click for a tap on plain text.
  document.addEventListener('pointerdown', (e) => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
  menu.addEventListener('click', (e) => { if (e.target.closest('a')) menu.open = false; });
  menu.addEventListener('focusout', (e) => { if (e.relatedTarget && !menu.contains(e.relatedTarget)) menu.open = false; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); } });
  addEventListener('pageshow', (e) => { if (e.persisted) menu.open = false; });
}
