const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { pruefen, jsonHolen, AusweisFehler, AUSSTELLER, EMPFAENGER, ERWARTET, WORKFLOW, FREIGEBER_ID } = require('../lib/githubausweis');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const fremd = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
let abrufe = 0;
const holen = async (url) => {
  abrufe++;
  assert.equal(url, `${AUSSTELLER}/.well-known/jwks`);
  return { keys: [jwk] };
};
const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const s = () => Math.floor(Date.now() / 1000);
const gut = () => ({
  ...ERWARTET, iss: AUSSTELLER, aud: EMPFAENGER, event_name: 'push',
  ref: 'refs/heads/test', workflow_ref: `${WORKFLOW}@refs/heads/test`,
  sha: 'a'.repeat(40), run_id: '1', nbf: s() - 5, exp: s() + 300,
});
function ausweis(angaben = {}, kopf = {}, key = privateKey) {
  const k = `${b({ alg: 'RS256', kid: 'k1', ...kopf })}.${b({ ...gut(), ...angaben })}`;
  return `${k}.${crypto.sign('RSA-SHA256', Buffer.from(k), key).toString('base64url')}`;
}
const nein = (t) => assert.rejects(pruefen(t, { holen }), AusweisFehler);

test('fremder Aussteller löst keinen Schlüsselabruf aus', async () => {
  await nein(ausweis({ iss: 'https://example.org' }));
  assert.equal(abrufe, 0);
});

test('der Zweig bestimmt den Kanal', async () => {
  const t = await pruefen(ausweis(), { holen });
  assert.equal(t.sha, 'a'.repeat(40));
  assert.equal(t.kanal, 'test');
  const main = { ref: 'refs/heads/main', workflow_ref: `${WORKFLOW}@refs/heads/main`, actor_id: FREIGEBER_ID };
  assert.equal((await pruefen(ausweis({ ...main, kanal: 'test' }), { holen })).kanal, 'main');
  // Bot, App oder von Hand gestarteter Lauf: nicht auf alle Stationen
  await nein(ausweis({ ...main, actor_id: '41898282' }));
  await nein(ausweis({ ...main, actor_id: undefined }));
  await nein(ausweis({ ...main, event_name: 'workflow_dispatch' }));
  assert.equal((await pruefen(ausweis({ kanal: 'main', event_name: 'workflow_dispatch' }), { holen })).kanal, 'test');
});

test('anderes Repo, Zweig, Workflow, Ereignis oder eigener Runner: nein', async () => {
  for (const feld of Object.keys(ERWARTET)) await nein(ausweis({ [feld]: 'anders' }));
  await nein(ausweis({ runner_environment: 'self-hosted' }));
  await nein(ausweis({ ref: 'refs/heads/feature', workflow_ref: `${WORKFLOW}@refs/heads/feature` }));
  await nein(ausweis({ ref: 'refs/heads/main' })); // Workflow von test, ref main
  await nein(ausweis({ ref: undefined }));
  await nein(ausweis({ workflow_ref: 'Rosenweg/os-stationen/.github/workflows/andere.yml@refs/heads/test' }));
  for (const event_name of ['pull_request', 'pull_request_target', 'workflow_run']) await nein(ausweis({ event_name }));
  await nein(ausweis({ sha: 'main' }));
});

test('Empfänger und Zeit', async () => {
  await nein(ausweis({ aud: 'https://github.com/Rosenweg' }));
  await nein(ausweis({ aud: [EMPFAENGER] }));
  await nein(ausweis({ exp: s() - 120 }));
  await nein(ausweis({ exp: undefined }));
  await nein(ausweis({ nbf: s() + 600 }));
});

test('Unterschrift: fremder Schlüssel, geändert, alg none, HS256', async () => {
  await nein(ausweis({}, {}, fremd));
  const [k, , u] = ausweis().split('.');
  await nein(`${k}.${b({ ...gut(), sha: 'b'.repeat(40) })}.${u}`);
  await nein(`${b({ alg: 'none', kid: 'k1' })}.${b(gut())}.`);
  await nein(ausweis({}, { alg: 'HS256' }));
  await nein('');
  await nein('a.b.c');
  await nein(undefined);
});

test('unbekannte kid lädt nicht bei jedem Versuch nach', async () => {
  const vorher = abrufe;
  for (let i = 0; i < 5; i++) await nein(ausweis({}, { kid: `x${i}` }));
  assert.equal(abrufe, vorher);
});

test('Schlüsselabruf prüft das Zertifikat auch bei NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
  const https = require('https');
  const echt = https.get;
  let opt;
  https.get = (u, o) => { opt = o; return { on() {} }; };
  try { jsonHolen('https://example.org'); } finally { https.get = echt; }
  assert.equal(opt.rejectUnauthorized, true);
});
