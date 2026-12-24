// Läufe mit demselben Schlüssel nacheinander statt gleichzeitig (z. B. zwei
// Provisionier-Läufe desselben Antrags nach einem Doppelklick). Ein Fehler im
// vorderen Lauf hält den nächsten nicht auf; jeder Aufrufer bekommt sein eigenes
// Ergebnis. Der Schlüssel wird freigegeben, sobald nichts mehr ansteht.
function erstelleSeriell() {
  const ketten = new Map();
  function seriell(schluessel, fn) {
    const vorher = ketten.get(schluessel) || Promise.resolve();
    const lauf = vorher.catch(() => {}).then(fn);
    const ende = lauf.catch(() => {});
    ketten.set(schluessel, ende);
    ende.then(() => { if (ketten.get(schluessel) === ende) ketten.delete(schluessel); });
    return lauf;
  }
  seriell.offen = () => ketten.size;
  return seriell;
}
module.exports = { erstelleSeriell };
