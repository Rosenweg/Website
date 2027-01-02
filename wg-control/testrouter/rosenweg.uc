// Rosenweg-Testrouter: Hintergrundmodul der Weboberfläche.
// Achtung: Aus diesem Modul heraus keine ubus-Aufrufe machen (auch nicht an andere Dienste):
// im rpcd blockieren sie bis zum Zeitlimit. Alles wird über Befehle und Dateien gelesen.
// Liegt auf dem Router unter /usr/share/rpcd/ucode/rosenweg und wird von rpcd
// als ubus-Objekt «rosenweg» angeboten. Zugriff nur mit Anmeldung (rpcd-Sitzung).

'use strict';

import { popen, readfile, writefile, stat, unlink } from 'fs';
import { cursor } from 'uci';

const TUNNEL = 'rw';
const STANDARD_KANAL = { radio0: '1', radio1: '36' };

function lies(befehl) {
	let fd = popen(befehl + ' 2>/dev/null');
	if (!fd)
		return '';
	let aus = fd.read('all') ?? '';
	fd.close();
	return aus;
}

function shellquote(s) {
	return `'${replace(s, "'", "'\\''")}'`;
}

// Erst antworten, dann anwenden: sonst reisst die Verbindung mitten in der Antwort ab.
function spaeter(befehl) {
	system(`( sleep 2; ${befehl} ) >/dev/null 2>&1 &`);
}

function zuleitung(name) {
	let s = null;
	try { s = json(lies(`ubus call network.interface.${name} status`)); } catch (e) { s = null; }
	if (!s)
		return null;
	return {
		name,
		aktiv: !!s.up,
		geraet: s.l3_device ?? s.device ?? null,
		adresse: s['ipv4-address']?.[0]?.address ?? null,
		seit: s.uptime ?? null
	};
}

function system_stand() {
	let mem = readfile('/proc/meminfo') ?? '';
	let zahl = (name) => { let m = match(mem, regexp(name + ':\\s+([0-9]+) kB')); return m ? +m[1] * 1024 : null; };
	let version = match(readfile('/etc/openwrt_release') ?? '', /DISTRIB_RELEASE='([^']*)'/);
	return {
		name: trim(readfile('/proc/sys/kernel/hostname') ?? ''),
		modell: trim(readfile('/tmp/sysinfo/model') ?? ''),
		version: version ? version[1] : null,
		laufzeit: +split(readfile('/proc/uptime') ?? '0', ' ')[0],
		last: +split(readfile('/proc/loadavg') ?? '0', ' ')[0],
		speicher_frei: zahl('MemAvailable'),
		speicher_total: zahl('MemTotal')
	};
}

function tunnel() {
	let t = { handschlag: null, empfangen: 0, gesendet: 0 };
	let m = match(lies(`wg show ${TUNNEL} latest-handshakes`), /\t([0-9]+)/);
	if (m && +m[1] > 0)
		t.handschlag = time() - +m[1];
	m = match(lies(`wg show ${TUNNEL} transfer`), /\t([0-9]+)\t([0-9]+)/);
	if (m) {
		t.empfangen = +m[1];
		t.gesendet = +m[2];
	}
	return t;
}

function namen() {
	let n = {};
	for (let zeile in split(readfile('/tmp/dhcp.leases') ?? '', '\n')) {
		let f = split(zeile, ' ');
		if (length(f) >= 4)
			n[uc(f[1])] = { adresse: f[2], name: f[3] == '*' ? null : f[3] };
	}
	return n;
}

// Von Hand vergebene Namen: uci dhcp, Abschnitte «host» mit dem Namen rwn_<mac ohne Doppelpunkte>.
// Nur sinnvoll für Geräte mit fester MAC-Adresse; Telefone mit Zufalls-Adresse wechseln sie je Netz.
function eigene_namen(uci) {
	let n = {};
	uci.foreach('dhcp', 'host', s => {
		if (match(s['.name'], /^rwn_[0-9a-f]{12}$/) && s.mac && s.rw_name)
			n[uc(s.mac)] = s.rw_name;
	});
	return n;
}

function geraete(uci) {
	let liste = [], bekannt = namen(), eigene = eigene_namen(uci), akt = null;
	let roh = lies('for d in $(ls /sys/class/net | grep -E "^phy[0-9]+-ap[0-9]+"); do iw dev $d station dump; done');
	for (let zeile in split(roh, '\n')) {
		let m = match(zeile, /^Station ([0-9a-fA-F:]+) \(on phy([0-9]+)-ap[0-9]+(-c([0-9]+))?\)/);
		if (m) {
			let b = bekannt[uc(m[1])] ?? {};
			akt = {
				mac: uc(m[1]), name: eigene[uc(m[1])] ?? b.name ?? null, benannt: !!eigene[uc(m[1])], adresse: b.adresse ?? null,
				vlan: m[4] ? +m[4] : null, band: m[2] == '0' ? '2.4' : '5', signal: null, seit: null
			};
			push(liste, akt);
			continue;
		}
		if (!akt)
			continue;
		if ((m = match(zeile, /^\s+signal:\s+(-?[0-9]+)/)))
			akt.signal = +m[1];
		else if ((m = match(zeile, /^\s+connected time:\s+([0-9]+)/)))
			akt.seit = +m[1];
	}
	return liste;
}

// Liest «iw dev» einmal: Schnittstelle -> { art, ssid, kanal }
function schnittstellen() {
	let alle = {}, akt = null;
	for (let zeile in split(lies('iw dev'), '\n')) {
		let m = match(zeile, /^\s+Interface (\S+)/);
		if (m) {
			akt = alle[m[1]] = { art: null, ssid: null, kanal: null };
			continue;
		}
		if (!akt)
			continue;
		if ((m = match(zeile, /^\s+type (\S+)/)))
			akt.art = m[1];
		else if ((m = match(zeile, /^\s+ssid (.+)$/)))
			akt.ssid = m[1];
		else if ((m = match(zeile, /^\s+channel ([0-9]+)/)))
			akt.kanal = +m[1];
	}
	return alle;
}

function funk(uci, ifs) {
	let aus = [];
	for (let radio in ['radio0', 'radio1']) {
		let ap = ifs[`phy${substr(radio, 5)}-ap0`];
		push(aus, {
			radio,
			band: uci.get('wireless', radio, 'band') == '2g' ? '2.4' : '5',
			aus: uci.get('wireless', radio, 'disabled') == '1'
				|| uci.get('wireless', uci.get('wireless', radio, 'band') == '2g' ? 'rw2' : 'rw5', 'disabled') == '1',
			laeuft: !!ap?.kanal,
			kanal: ap?.kanal ?? null,
			ssid: ap?.ssid ?? null
		});
	}
	return aus;
}

function uplink(uci, ifs) {
	let ssid = uci.get('wireless', 'uplink', 'ssid');
	if (!ssid)
		return null;
	let u = { ssid, radio: uci.get('wireless', 'uplink', 'device'), verbunden: false, signal: null, kanal: null };
	for (let dev, i in ifs) {
		if (i.art != 'managed')
			continue;
		let link = lies(`iw dev ${dev} link`);
		if (match(link, /^Connected to/)) {
			u.verbunden = true;
			u.kanal = i.kanal;
			let m = match(link, /signal:\s+(-?[0-9]+)/);
			if (m)
				u.signal = +m[1];
		}
	}
	return u;
}

// Text aus «iw dev <gerät> scan», Zeile «Authentication suites: …»; «none» = offen.
// «PSK» wird als WPA2 behandelt.
function verschluesselung(e) {
	if (!e || match(e, /^none$/i))
		return { art: 'none', text: 'offen' };
	if (match(e, /802\.1X/i))
		return { art: null, text: 'Firmen-Anmeldung (nicht unterstützt)' };
	let sae = !!match(e, /SAE/), psk = !!match(e, /PSK/);
	if (sae && psk)
		return { art: 'sae-mixed', text: 'WPA2/WPA3' };
	if (sae)
		return { art: 'sae', text: 'WPA3' };
	if (psk)
		return { art: 'psk2', text: 'WPA2' };
	return { art: null, text: 'unbekannt' };
}

// iw schreibt Zeichen ausserhalb von ASCII als \xNN.
function ssid_lesen(s) {
	return replace(s, /\\x([0-9a-fA-F]{2})/g, (_, h) => chr(hex(h)));
}

// «iw» statt «iwinfo»: iwinfo bricht auf diesem Gerät mit «No event received» ab und die Suche blieb leer
// (02.01.2027). grep, damit nicht die ganze Ausgabe (rund 8 kB je Sender) in den Speicher muss.
function suche(dev) {
	let netze = [], akt = null;
	let text = lies(`iw dev ${dev} scan 2>/dev/null | grep -E '^BSS |^[[:space:]](freq|signal|SSID|capability|RSN|WPA):|Authentication suites:'`);
	for (let zeile in split(text, '\n')) {
		let m;
		if (match(zeile, /^BSS /)) {
			akt = { ssid: null, signal: null, kanal: null, band: null, schutz: 'none' };
			push(netze, akt);
			continue;
		}
		if (!akt)
			continue;
		if ((m = match(zeile, /^\s+SSID: (.*)$/)))
			akt.ssid = ssid_lesen(m[1]);
		else if ((m = match(zeile, /^\s+freq: ([0-9]+)/))) {
			let f = +m[1];
			akt.band = f < 3000 ? '2.4' : '5';
			akt.kanal = f == 2484 ? 14 : (f < 3000 ? (f - 2407) / 5 : (f - 5000) / 5);
		}
		else if ((m = match(zeile, /^\s+signal: (-?[0-9]+)/)))
			akt.signal = +m[1];
		else if ((m = match(zeile, /Authentication suites: (.+)$/)))
			akt.schutz = akt.schutz in ['none', 'unbekannt'] ? m[1] : `${akt.schutz} ${m[1]}`;
		// Verschlüsselt (Bit «Privacy»), aber ohne RSN/WPA: WEP.
		else if ((m = match(zeile, /^\s+capability: .*\(0x([0-9a-fA-F]+)\)/)) && (hex(m[1]) & 0x10) && akt.schutz == 'none')
			akt.schutz = 'unbekannt';
	}
	return netze;
}

const methods = {
	status: {
		call: function() {
			let uci = cursor(), ifs = schnittstellen(), s = system_stand();
			s.kabel = zuleitung('wan');
			s.funk_zuleitung = zuleitung('wwan');
			s.uplink = uplink(uci, ifs);
			s.tunnel = tunnel();
			s.funk = funk(uci, ifs);
			s.geraete = geraete(uci);
			s.umleitung = trim(readfile('/tmp/rosenweg-portal') ?? 'aus') == 'ein';
			return s;
		}
	},

	// Verlauf der letzten Stunden für die Grafiken (schreibt /usr/sbin/rosenweg-stats, jede Minute eine Zeile).
	verlauf: {
		call: function() {
			let v = { t: [], last: [], frei: [], tun_rx: [], tun_tx: [], up_rx: [], up_tx: [], geraete: [] };
			let namen_ = ['t', 'last', 'frei', 'tun_rx', 'tun_tx', 'up_rx', 'up_tx', 'geraete'];
			for (let zeile in split(readfile('/tmp/rosenweg-verlauf') ?? '', '\n')) {
				let f = split(zeile, ' ');
				if (length(f) != 8)
					continue;
				for (let i = 0; i < 8; i++)
					push(v[namen_[i]], +f[i]);
			}
			return v;
		}
	},

	// Fragt wie die Telefone: liefert das Netz die Haus-Kennung, und ist die Anlage erreichbar? Im
	// Tunnelbetrieb geht die Frage durch den Tunnel an den Router von VLAN 9; der eigene Namensdienst
	// fragt den Uplink und nennte dessen Haus.
	pruefen: {
		call: function() {
			let gw = cursor().get('network', 'c9', 'gateway');
			if (!match(gw ?? '', /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/))
				gw = null;
			let txt = lies(`nslookup -type=txt location. ${gw ?? '127.0.0.1'}`);
			let m = match(txt, /text = "([^"]*)"/);
			let ping = lies(`ping -c 1 -W 2 ${gw ?? '100.64.2.1'}`);
			let p = match(ping, /time=([0-9.]+)/);
			return { kennung: m ? m[1] : null, anlage_ms: p ? +p[1] : null };
		}
	},

	suchen: {
		args: { band: 'band' },
		call: function(req) {
			let radio = req.args?.band == '2.4' ? 'radio0' : 'radio1';
			// Der Uplink kann suchen, auch wenn «Rosenweg» aus ist.
			let ifs = schnittstellen(), phy = `phy${substr(radio, 5)}`;
			let dev = filter([`${phy}-sta0`, `${phy}-ap0`], n => ifs[n])[0];
			if (!dev)
				return { fehler: 'Dieses Funkband ist ausgeschaltet.' };
			let beste = {};
			for (let n in suche(dev)) {
				if (!n.ssid || n.signal == null || !n.kanal)
					continue;
				let v = verschluesselung(n.schutz);
				let alt = beste[n.ssid];
				if (!alt || n.signal > alt.signal)
					beste[n.ssid] = {
						ssid: n.ssid, signal: n.signal, kanal: n.kanal,
						band: n.band ?? (radio == 'radio0' ? '2.4' : '5'), art: v.art, schutz: v.text,
						radar: n.kanal >= 52 && n.kanal <= 144
					};
			}
			let netze = sort(values(beste), (a, b) => b.signal - a.signal);
			return { netze };
		}
	},

	uplink_setzen: {
		args: { ssid: 'ssid', schluessel: 'schluessel', band: 'band', kanal: 0, art: 'art' },
		call: function(req) {
			let a = req.args ?? {};
			let ssid = a.ssid, key = a.schluessel ?? '', art = a.art;
			if (type(ssid) != 'string' || length(ssid) < 1 || length(ssid) > 32)
				return { fehler: 'Netzname fehlt oder ist zu lang.' };
			if (!(art in ['none', 'psk2', 'sae', 'sae-mixed']))
				return { fehler: 'Diese Art der Anmeldung wird nicht unterstützt.' };
			if (art != 'none' && (length(key) < 8 || length(key) > 63))
				return { fehler: 'Das Passwort muss 8 bis 63 Zeichen lang sein.' };
			let kanal = +a.kanal;
			if (!(kanal >= 1 && kanal <= 173))
				return { fehler: 'Kanal ungültig.' };
			let radio = a.band == '2.4' ? 'radio0' : 'radio1';
			let anderes = radio == 'radio0' ? 'radio1' : 'radio0';

			let uci = cursor();
			uci.delete('wireless', 'uplink');
			uci.set('wireless', 'uplink', 'wifi-iface');
			uci.set('wireless', 'uplink', 'device', radio);
			uci.set('wireless', 'uplink', 'mode', 'sta');
			uci.set('wireless', 'uplink', 'network', 'wwan');
			uci.set('wireless', 'uplink', 'ssid', ssid);
			uci.set('wireless', 'uplink', 'encryption', art);
			if (art != 'none')
				uci.set('wireless', 'uplink', 'key', key);
			// Ein Funkmodul kann nur auf einem Kanal arbeiten: «Rosenweg» zieht auf den Kanal des Uplinks um.
			uci.set('wireless', radio, 'channel', `${kanal}`);
			uci.set('wireless', anderes, 'channel', STANDARD_KANAL[anderes]);
			uci.commit('wireless');

			uci.set('network', 'wwan', 'interface');
			uci.set('network', 'wwan', 'proto', 'dhcp');
			uci.set('network', 'wwan', 'metric', '20');
			// Namen löst der Router über den Uplink auf (Tunnel-Endpunkt, API). peerdns=0 stammte aus dem
			// alten Aufbau mit Namensdienst durch den Tunnel und liess ihn ohne DNS (Absturz 15.12.2026).
			uci.delete('network', 'wwan', 'peerdns');
			uci.set('network', 'wwan', 'hostname', 'rosenweg-testrouter');
			uci.set('network', 'wan', 'metric', '10');
			uci.commit('network');

			uci.foreach('firewall', 'zone', function(z) {
				if (z.name != 'wan')
					return;
				let netze = type(z.network) == 'array' ? z.network : split(z.network ?? '', ' ');
				if (!('wwan' in netze)) {
					push(netze, 'wwan');
					uci.set('firewall', z['.name'], 'network', netze);
				}
			});
			uci.commit('firewall');

			// Stürzt der Router beim Umstellen ab, schaltet /etc/init.d/wlanschutz den Funk beim Neustart aus.
			writefile('/etc/wlan-probe', '');
			spaeter('/sbin/reload_config; sleep 90; rm -f /etc/wlan-probe');
			return { ok: true };
		}
	},

	uplink_entfernen: {
		call: function() {
			let uci = cursor();
			uci.delete('wireless', 'uplink');
			for (let r in ['radio0', 'radio1'])
				uci.set('wireless', r, 'channel', STANDARD_KANAL[r]);
			uci.commit('wireless');
			uci.delete('network', 'wwan');
			uci.commit('network');
			uci.foreach('firewall', 'zone', function(z) {
				if (z.name != 'wan')
					return;
				let netze = type(z.network) == 'array' ? z.network : split(z.network ?? '', ' ');
				uci.set('firewall', z['.name'], 'network', filter(netze, n => n != 'wwan'));
			});
			uci.commit('firewall');
			writefile('/etc/wlan-probe', '');
			spaeter('/sbin/reload_config; sleep 90; rm -f /etc/wlan-probe');
			return { ok: true };
		}
	},

	funk_schalten: {
		args: { ein: true },
		call: function(req) {
			// Nur die eigenen AP-Schnittstellen (rw2/rw5/rw6), nie die Funkmodule: auf ihnen hängt auch
			// der WLAN-Uplink, und mit ihm Tunnel, Abgleich und Fernwartung.
			let uci = cursor(), ein = !!req.args?.ein, ifs = [];
			uci.foreach('wireless', 'wifi-iface', s => { if (match(s['.name'], /^rw[0-9]+$/)) push(ifs, s['.name']); });
			for (let r in ['radio0', 'radio1'])
				uci.set('wireless', r, 'disabled', '0');
			if (!ein) {
				for (let i in ifs) uci.set('wireless', i, 'disabled', '1');
				uci.commit('wireless');
				writefile('/etc/rosenweg/funk-aus', '');
				spaeter('/sbin/wifi reload');
				return { ok: true };
			}
			// Einschalten gestaffelt: erst 5 GHz, nach 40 s und nur mit genug Speicher 2,4 GHz. Beide
			// Funkmodule mit allen VLANs auf einmal hochzufahren, hat das Gerät am 15.12.2026 umgeworfen.
			let erst = filter(ifs, i => i != 'rw2'), dann = filter(ifs, i => i == 'rw2');
			for (let i in erst) uci.set('wireless', i, 'disabled', '0');
			uci.commit('wireless');
			unlink('/etc/rosenweg/funk-aus');
			writefile('/etc/wlan-probe', '');
			let zweit = join('; ', map(dann, i => `uci set wireless.${i}.disabled=0`));
			spaeter('/sbin/wifi reload; sleep 40; '
				+ (length(dann) ? `[ "$(awk '/MemAvailable/ {print $2}' /proc/meminfo)" -gt 6000 ] && { ${zweit}; uci commit wireless; /sbin/wifi reload; }; ` : '')
				+ 'sleep 90; rm -f /etc/wlan-probe');
			return { ok: true };
		}
	},

	// Einem Gerät einen Namen geben (leerer Name = wieder den Namen zeigen, den das Gerät selbst meldet).
	geraet_benennen: {
		args: { mac: 'mac', name: 'name' },
		call: function(req) {
			let mac = lc(req.args?.mac ?? ''), name = trim(req.args?.name ?? '');
			if (!match(mac, /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/))
				return { fehler: 'Geräte-Adresse ungültig.' };
			if (length(name) > 40 || match(name, /[[:cntrl:]]/) || index(name, "'") >= 0 || index(name, '"') >= 0 || index(name, '\\') >= 0)
				return { fehler: 'Name: höchstens 40 Zeichen, ohne Anführungszeichen.' };
			let uci = cursor(), abschnitt = 'rwn_' + replace(mac, ':', '');
			uci.delete('dhcp', abschnitt);
			if (length(name)) {
				// Bewusst ohne «name»/«ip»: nur ein Merkzettel, dnsmasq vergibt die Adresse wie bisher.
				uci.set('dhcp', abschnitt, 'host');
				uci.set('dhcp', abschnitt, 'mac', mac);
				uci.set('dhcp', abschnitt, 'rw_name', name);
			}
			uci.commit('dhcp');
			return { ok: true };
		}
	},

	// Neues root-Passwort (gilt für diese Oberfläche und für SSH mit Passwort, falls dort erlaubt).
	// Wer hier ankommt, ist bereits angemeldet; das bisherige Passwort prüft die Seite vorher mit einer Anmeldung.
	passwort_setzen: {
		args: { neu: 'neu' },
		call: function(req) {
			let neu = req.args?.neu;
			if (type(neu) != 'string' || length(neu) < 12 || length(neu) > 128)
				return { fehler: 'Das Passwort muss mindestens 12 Zeichen lang sein.' };
			if (match(neu, /[[:cntrl:]]/))
				return { fehler: 'Das Passwort darf keine Steuerzeichen enthalten.' };
			let fd = popen('passwd root >/dev/null 2>&1', 'w');
			if (!fd)
				return { fehler: 'Das Passwort konnte nicht gesetzt werden.' };
			fd.write(`${neu}\n${neu}\n`);
			let rc = fd.close();
			if (rc != 0)
				return { fehler: 'Das Passwort konnte nicht gesetzt werden.' };
			return { ok: true };
		}
	},

	// Anmeldung an der Rosenweg-API (macht /usr/sbin/rosenweg-anmelden). Hier nur der Stand, nie ein Geheimnis.
	anmeldung: {
		call: function() {
			let st = null, v = null;
			try { st = json(readfile('/tmp/rosenweg-anmeldung')); } catch (e) { st = null; }
			try { v = json(readfile('/etc/rosenweg/vorgabe.json')); } catch (e) { v = null; }
			return {
				angemeldet: !!stat('/etc/rosenweg/token'),
				name: v?.name ?? null,
				modus: v?.modus ?? null,
				netze: length(v?.netze ?? []),
				passwoerter: length(v?.ppsk ?? []),
				abgleich: +(trim(readfile('/tmp/rosenweg-abgleich') ?? '')) || null,
				stand: st
			};
		}
	},

	// Einmal-Code der Technik-Seite einlösen. Läuft im Hintergrund weiter (Tunnel und WLAN werden neu
	// eingerichtet); die Oberfläche fragt den Stand über «anmeldung» ab.
	anmelden: {
		args: { code: 'code' },
		call: function(req) {
			let code = req.args?.code;
			if (type(code) != 'string')
				return { fehler: 'Der Code fehlt.' };
			code = replace(uc(code), /[^A-Z0-9]/g, '');
			if (length(code) != 12)
				return { fehler: 'Der Code hat zwölf Zeichen.' };
			writefile('/tmp/rosenweg-anmeldung', sprintf('%J\n', { zustand: 'laeuft', text: 'Anmeldung läuft …', zeit: time() }));
			system(`( echo ${code} | /usr/sbin/rosenweg-anmelden anmelden ) >/dev/null 2>&1 &`);
			return { ok: true };
		}
	},

	neustart: {
		call: function() {
			spaeter('/sbin/reboot');
			return { ok: true };
		}
	}
};

return { rosenweg: methods };
