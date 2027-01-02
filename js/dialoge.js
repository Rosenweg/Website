// Dialoge der ISP-Seiten (Hintergrund «fixed inset-0»): schliessen nur mit ✕ oder
// «Abbrechen», nie mit einem Klick daneben. Sonst geht eine halb ausgefüllte Eingabe
// verloren (Rückmeldung Stefan, #429). Jeder eingefügte Dialog bekommt oben rechts ein ✕.
(function () {
  function ausstatten(m) {
    // nur die Dialoge der Seiten (abgedunkelter Hintergrund, Inhalt mittig), nicht z. B.
    // die Suche der Navigation (nav.js, items-start)
    if (!(m instanceof HTMLElement) || !['fixed', 'inset-0', 'bg-black/40', 'items-center'].every(k => m.classList.contains(k))) return;
    // Klick auf den Hintergrund schliesst nicht (falls eine Seite das noch so vorsieht)
    if (/this\.remove\(\)/.test(m.getAttribute('onclick') || '')) m.removeAttribute('onclick');
    const panel = m.firstElementChild;
    if (!panel || panel.querySelector(':scope > [data-dialog-x]')) return;
    if (getComputedStyle(panel).position === 'static') panel.style.position = 'relative';
    const x = document.createElement('button');
    x.type = 'button';
    x.dataset.dialogX = '';
    x.title = 'Schliessen';
    x.setAttribute('aria-label', 'Schliessen');
    x.textContent = '✕';
    x.className = 'absolute top-2 right-2 text-gray-500 hover:text-gray-900 text-lg leading-none px-1';
    x.addEventListener('click', () => m.remove());
    panel.prepend(x);
  }
  function start() {
    document.querySelectorAll('.fixed.inset-0.items-center').forEach(ausstatten);
    new MutationObserver(l => l.forEach(r => r.addedNodes.forEach(ausstatten))).observe(document.body, { childList: true, subtree: true });   // auch in #modal-host
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
