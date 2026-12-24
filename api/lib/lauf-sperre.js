// Merkt, für welche Schlüssel gerade ein Lauf unterwegs ist (z. B. Provisionieren
// eines Netzwerk-Antrags aus einer HTTP-Anfrage). Kein Warten: wer zu spät kommt,
// wird abgewiesen (Entscheid Stefan 24.12.2026: «zweiter Klick wird abgewiesen»).
// Gilt je Prozess; der Aufrufer gibt im finally frei.
function erstelleLaufSperre() {
  const belegt = new Set();
  return {
    nehmen(schluessel) { const k = String(schluessel); if (belegt.has(k)) return false; belegt.add(k); return true; },
    freigeben(schluessel) { belegt.delete(String(schluessel)); },
    // fn nur ausführen, wenn frei; sonst besetzt() (ohne fn zu starten). Freigabe auch bei Fehler.
    async mit(schluessel, fn, besetzt) {
      if (!this.nehmen(schluessel)) return besetzt();
      try { return await fn(); } finally { this.freigeben(schluessel); }
    },
    offen() { return belegt.size; },
  };
}
// Express-Einstieg je :id – nach der Anmeldung einhängen. Besetzt -> sofort 409 mit meldung,
// der Handler läuft nicht. Der Handler ruft im finally frei(req).
function erstelleEinstieg(sperre, meldung) {
  return {
    mw(req, res, next) {
      const k = String(parseInt(req.params.id, 10));
      if (!sperre.nehmen(k)) return res.status(409).json({ error: meldung });
      req.laufSperreSchluessel = k;
      next();
    },
    // nur freigeben, was diese Anfrage selbst genommen hat (ein abgewiesener Aufruf gibt nichts frei)
    frei(req) { if (req && req.laufSperreSchluessel !== undefined) { sperre.freigeben(req.laufSperreSchluessel); delete req.laufSperreSchluessel; } },
  };
}
module.exports = { erstelleLaufSperre, erstelleEinstieg };
