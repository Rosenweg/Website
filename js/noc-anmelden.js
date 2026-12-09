// NOC (noc.rosenweg4303.ch, noc-actions.html): Knopf "Anmelden" fuer die volle Sicht.
// Sichtbar nur ohne Wandbild-Token und ohne Anmeldung; danach laedt die Seite die
// geschuetzten Endpunkte (siehe noc-cockpit.js / noc-actions.js, holen()).
(function () {
  const knopf = document.getElementById('noc-anmelden');
  if (!knopf) return;
  const hatToken = () => {
    if (/(^|[#&?])token=/.test(location.hash + location.search)) return true;
    try { return !!sessionStorage.getItem('noc_wandbild_token'); } catch (e) { return false; }
  };
  const auth = window.AuthentikAuth;
  if (!auth || hatToken() || auth.isLoggedIn?.()) return;
  knopf.hidden = false;
  knopf.addEventListener('click', () => auth.login(location.pathname));
})();
