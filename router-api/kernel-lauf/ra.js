// Aufruf der router-api im Namensraum: node ra.js METHODE PFAD [JSON]; wartet auf Jobs.
const [m, p, b] = process.argv.slice(2);
const H = { Authorization: 'Bearer labtoken' };
(async () => {
  let r = await (await fetch('http://127.0.0.1:8080' + p, { method: m, headers: H, body: b || undefined })).json();
  while (r.job_id) {
    await new Promise(x => setTimeout(x, 300));
    const j = await (await fetch('http://127.0.0.1:8080/jobs/' + r.job_id, { headers: H })).json();
    if (j.status === 'pending') continue;
    r = j.status === 'done' ? j.result : { FEHLER: j.error || j };
  }
  const kurz = { ...r };
  if (Array.isArray(kurz.steps)) kurz.steps = kurz.steps.filter(s => !s.ok).map(s => `${s.step}: ${s.error}`);
  console.log(JSON.stringify(kurz));
})().catch(e => console.log('AUFRUF-FEHLER', e.message));
