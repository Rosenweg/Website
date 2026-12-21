#!/bin/bash
# Runner-Waechter: schaltet die selbst gehosteten GitHub-Runner nach Bedarf zu
#
# Auf einem Proxmox-Knoten (pve2) als root, ueber rw-runner-waechter.timer,
# installiert als /usr/local/bin/rw-runner-waechter.
#
# Kaskade (Linux-Runner, Gruppe rosenweg-privat):
#   1 (pve2) - 2 (pve3) - 3 (pve2) - 4 (pve3)
#   * Runner 1 laeuft immer.
#   * Runner N+1 wird nur gestartet, wenn ALLE Vorgaenger laufen und busy
#     sind (busy-Flag der GitHub-API), mindestens ein Job mit unserem Label
#     wartet und die Last des Zielknotens unter LAST_MAX liegt.
#     Pro Durchlauf hoechstens einer.
#   * Abgeschaltet wird rueckwaerts: nur der hoechste laufende Runner, und
#     nur wenn er nicht busy ist, seit IDLE_MIN Minuten nichts zu tun hatte
#     und kein Job wartet. Pro Durchlauf hoechstens einer.
#   * Ein Runner mit laufendem Job wird nie gestoppt (busy wird unmittelbar
#     vor dem Stoppen nochmals geprueft).
#   * Gestartet/gestoppt werden nur die systemd-Dienste im Container, nie der
#     Container und nie die Windows-VM (win-runner bleibt dauerhaft an).
#
# Zusaetzlich meldet er pro Lauf dreimal (alle ~20 s) Zustand, aktuellen Job samt
# Fortschritt, Warteschlange und Auslastung ans NOC. API-Last: Laufliste je
# Repo mit ETag (304 zaehlt nicht), nur laufende Laeufe holen Jobs.
#
# Seit 01.12.2026 zusaetzlich (Ausfall 30.11.: Thin-Pool pve2 voll, CT 140 read-only, Runner 1
# 1,5 Tage tot, aber als "idle" gezaehlt, also kein Zuschalten):
#   * Tot-Erkennung: Dienst aktiv, aber bei GitHub laenger als TOT_MIN offline -> Neustart
#     (hoechstens alle TOT_MIN), in der Kaskade zaehlt er wie busy (die naechsten werden
#     zugeschaltet), Exit 1 -> Dienstwacht meldet.
#   * Aufraeumen je Runner-CT: Arbeitsordner (_work) und Build-Caches (~/.cache/rosenweg-*,
#     go-build, ~/.gradle-<runner> = GRADLE_USER_HOME je Runner aus der .env), wenn die Platte des CT >= AUFRAEUMEN_AB % ist oder das letzte Aufraeumen
#     AUFRAEUMEN_TAGE her ist. Nur wenn kein Job wartet und kein Runner des CT busy ist; die
#     laufenden Dienste des CT werden dafuer kurz gestoppt (busy unmittelbar vorher nochmals
#     geprueft) und wieder gestartet, danach pct fstrim (Platz zurueck an den Thin-Pool).
#     Ab NOT_AB % auch waehrend Jobs: _work der gestoppten Runner des CT.
#   * Thin-Pool je Knoten (lvs data_percent): ab POOL_MAX % Fehler -> Exit 1 -> Dienstwacht.
#
# Seit 02.12.2026 zusaetzlich (Vorfall 02.12.: Gradle-/Kotlin-Daemons mit je 4-6 GB liefen 90 Min,
# CT 140 am Speicherlimit, Auslagern, IO-Druck 90 %, Load 189, alle Runner hingen; dazu blieb
# `lock: fstrim` stehen und blockierte `pct set`):
#   * Waisen-Daemons: java-Prozesse von Gradle/Kotlin eines Runners (Zuordnung ueber den Pfad
#     rosenweg-runner-N im Kommando bzw. GRADLE_USER_HOME) werden beendet (SIGTERM, nach 15 s
#     SIGKILL), wenn der Runner keinen Runner.Worker hat; ausserdem Daemons aelter als
#     DAEMON_MAX_MIN (60) und im Leerlauf, solange kein Job dieses Runners so lange laeuft.
#   * Speicherwache je Runner-CT: (memory.current - inactive_file) / memory.max >= MEM_MAX (90) %
#     nach der Waisen-Bereinigung -> Stoerung (Exit 1 -> Dienstwacht).
#   * Veraltete fstrim-Sperre (`lock: fstrim`, kein fstrim-Prozess fuer den CT, seit FSTRIM_SPERRE_MIN
#     Minuten): `pct unlock`. Eigenes fstrim mit timeout.
#   * gradle.properties je Runner (Heap-/Worker-Grenzen) werden stuendlich und nach jedem Aufraeumen
#     sichergestellt (GRADLE_JVMARGS, KOTLIN_JVMARGS, GRADLE_WORKERS).
#
# Aufruf: rw-runner-waechter [--trocken]   (Trockenlauf: nur ausgeben)
#         FREIMELDUNG='{...}' rw-runner-waechter --ausgleich   (nur Ausgleich, von rw-runner-freimeldung)
# Fehler -> Exit 1 + Journal; das failed-Unit faellt der Dienstwacht auf.
set -euo pipefail

KONF=${RW_WAECHTER_KONF:-/etc/rosenweg-runner-waechter.conf}
[ -r "$KONF" ] || { echo "rw-runner-waechter: $KONF fehlt" >&2; exit 1; }
# shellcheck disable=SC1090
. "$KONF"
export TROCKEN="${TROCKEN:-0}"
export MODUS=voll
for a in "$@"; do
  case "$a" in
    --trocken) TROCKEN=1 ;;
    # Freimeldung (rw-runner-freimeldung.sh): nur der Ausgleich fuer die Kandidaten in FREIMELDUNG
    --ausgleich) MODUS=ausgleich ;;
  esac
done
export FREIMELDUNG="${FREIMELDUNG:-}"
export ORG="${ORG:-Rosenweg}" APP_ID="${APP_ID:-5960072}" APP_KEY="${APP_KEY:-/etc/rosenweg-github-app.pem}"
export LABEL="${LABEL:-rosenweg}" IDLE_MIN="${IDLE_MIN:-15}" LAST_MAX="${LAST_MAX:-12}"
export STATE="${STATE:-/var/lib/rw-runner-waechter/state.json}"
# Runner in Kaskaden-Reihenfolge: name|knoten-ip|ct|verzeichnis-suffix (Dienstname)
export RUNNER="${RUNNER:-rosenweg-runner-1|100.64.2.21|140
rosenweg-runner-2|100.64.2.22|145
rosenweg-runner-3|100.64.2.21|140
rosenweg-runner-4|100.64.2.22|145}"
# Bericht ans NOC (api/routes/nocrunner.js); ohne Token kein Bericht
export BERICHT_BASE="${BERICHT_BASE:-}" BERICHT_TOKEN="${BERICHT_TOKEN:-}"
# Ein Lauf = eine Entscheidung + weitere Messungen im Abstand MESS_S (NOC-Anzeige alle ~20 s)
export MESS_S="${MESS_S:-20}" MESSUNGEN="${MESSUNGEN:-3}" WIN_VM="${WIN_VM:-142}"
# Release-Warteschlange (Flutter-Apps, app.yml): erst mit RELEASE_QUEUE=1 aktiv. Dann startet der
# Waechter faellige Releases per workflow_dispatch (veroeffentlichen=true), hoechstens
# RELEASE_PARALLEL_MAX (2) gleichzeitig, ein weiteres nur bei mindestens 2 freien macOS-Plaetzen (von 5).
export RELEASE_QUEUE="${RELEASE_QUEUE:-0}" RELEASE_PARALLEL_MAX="${RELEASE_PARALLEL_MAX:-2}" RELEASE_PRUEF_S="${RELEASE_PRUEF_S:-300}"
export RELEASE_WORKFLOW="${RELEASE_WORKFLOW:-app.yml}" RELEASE_BRANCH="${RELEASE_BRANCH:-main}" STAU_S="${STAU_S:-1200}"
export LOKAL_IP="${LOKAL_IP:-100.64.2.21}"
export TOT_MIN="${TOT_MIN:-5}" AUFRAEUMEN_AB="${AUFRAEUMEN_AB:-70}" AUFRAEUMEN_TAGE="${AUFRAEUMEN_TAGE:-7}"
export FSTRIM_MIN="${FSTRIM_MIN:-60}" IO_MAX="${IO_MAX:-15}" NOT_AB="${NOT_AB:-88}" POOL_MAX="${POOL_MAX:-85}" POOL_VG="${POOL_VG:-pve}" POOL_LV="${POOL_LV:-data}"
export DAEMON_MAX_MIN="${DAEMON_MAX_MIN:-60}" MEM_MAX="${MEM_MAX:-90}" FSTRIM_SPERRE_MIN="${FSTRIM_SPERRE_MIN:-5}" FSTRIM_TIMEOUT_S="${FSTRIM_TIMEOUT_S:-600}"
export GRADLE_JVMARGS="${GRADLE_JVMARGS:--Xmx4g -XX:MaxMetaspaceSize=768m -XX:+UseParallelGC}" KOTLIN_JVMARGS="${KOTLIN_JVMARGS:--Xmx1536m}" GRADLE_WORKERS="${GRADLE_WORKERS:-4}"
export GRADLE_PRUEF_MIN="${GRADLE_PRUEF_MIN:-60}"
export WIN_AUFR_MIN="${WIN_AUFR_MIN:-5}"
# NOC-Unterseite Actions-Laeufe: waiting/pending/requested nur in Repos mit Push in den letzten AKTIV_TAGE Tagen
export AKTIV_TAGE="${AKTIV_TAGE:-7}"
# Ausgleich eigene <-> GitHub (10.12.2026): erst mit AUSGLEICH=1 aktiv. Wartet ein Lauf eines
# oeffentlichen Repos mit Runner-Wahl (rosenweg-basis runner-wahl.yml) laenger als AUSGLEICH_WARTE_S
# auf der einen Seite, waehrend die andere Leerlauf hat, bricht der Waechter ihn ab und startet ihn
# neu (die Wahl entscheidet dann neu). Nur Laeufe ohne laufenden Job, hoechstens AUSGLEICH_PRO_LAUF
# je Minute, jeder Lauf nur einmal. GITHUB_MAX = gleichzeitige Jobs auf GitHub-Runnern (Gratis: 20).
export AUSGLEICH="${AUSGLEICH:-0}" AUSGLEICH_WARTE_S="${AUSGLEICH_WARTE_S:-120}" AUSGLEICH_PRO_LAUF="${AUSGLEICH_PRO_LAUF:-1}"
export GITHUB_MAX="${GITHUB_MAX:-20}"
# Webhook workflow_job (10.12.2026): die API (BERICHT_BASE) fuehrt den Stand der Jobs. Die volle
# Abfrage aller Repos laeuft nur noch alle ABGLEICH_MIN Minuten (Abgleich, schickt die offenen Jobs
# mit) oder wenn der Stand der API veraltet/nicht lesbar ist; dazwischen nur Runner-Liste + Stand.
export ABGLEICH_MIN="${ABGLEICH_MIN:-10}"
[ -r "$APP_KEY" ] || { echo "rw-runner-waechter: App-Schluessel $APP_KEY fehlt" >&2; exit 1; }
mkdir -p "$(dirname "$STATE")"

exec python3 -I - <<'PY'
import base64, calendar, fcntl, json, os, re, shlex, subprocess, sys, time, urllib.request, urllib.error, syslog

E = os.environ
TROCKEN = E["TROCKEN"] == "1"
ORG, LABEL = E["ORG"], E["LABEL"]
IDLE_S = int(E["IDLE_MIN"]) * 60
LAST_MAX = float(E["LAST_MAX"])
now = int(time.time())
calls = {"gesamt": 0, "304": 0}

def log(msg, err=False):
    pre = "TROCKEN: " if TROCKEN else ""
    print(pre + msg, flush=True)
    syslog.syslog(syslog.LOG_ERR if err else syslog.LOG_INFO, "rw-runner-waechter: " + pre + msg)

def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=60, **kw)

# ── GitHub-App-Token (JWT per openssl, kein Schluessel in Argumenten) ──
def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
def app_token():
    """Installationstoken, bis kurz vor Ablauf wiederverwendet: ETags gelten je
    Zugangsdaten (Vary: Authorization), mit jedem neuen Token waere der Cache leer."""
    ablage = os.path.join(os.path.dirname(E["STATE"]), "token.json")
    try:
        c = json.load(open(ablage))
        if c["ablauf"] > time.time() + 300: return c["token"]
    except Exception:
        pass
    token, ablauf = app_token_neu()
    try:
        ende = calendar.timegm(time.strptime(ablauf[:19], "%Y-%m-%dT%H:%M:%S")) if ablauf else time.time() + 1800
        fd = os.open(ablage + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f: json.dump({"token": token, "ablauf": ende}, f)
        os.replace(ablage + ".tmp", ablage)
    except Exception:
        pass
    return token

def app_token_neu():
    kopf = b64(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    nutz = b64(json.dumps({"iat": now - 60, "exp": now + 540, "iss": E["APP_ID"]}).encode())
    sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", E["APP_KEY"]],
                         input=(kopf + "." + nutz).encode(), capture_output=True, timeout=20)
    if sig.returncode: raise RuntimeError("JWT signieren fehlgeschlagen")
    jwt = kopf + "." + nutz + "." + b64(sig.stdout)
    inst = api("/orgs/%s/installation" % ORG, jwt)
    tok = api("/app/installations/%d/access_tokens" % inst["id"], jwt, post=True)
    return tok["token"], tok.get("expires_at", "")

etags = {}   # pfad -> (etag, daten); ueberlebt nur diesen Lauf plus Zustandsdatei
def api(pfad, token, post=False, etag=False):
    kopf = {"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "rw-runner-waechter"}
    if etag and pfad in etags: kopf["If-None-Match"] = etags[pfad][0]
    r = urllib.request.Request("https://api.github.com" + pfad, method="POST" if post else "GET", headers=kopf)
    for versuch in (1, 2):
        calls["gesamt"] += 1
        try:
            with urllib.request.urlopen(r, timeout=30) as f:
                d = json.load(f)
                if etag and f.headers.get("ETag"): etags[pfad] = (f.headers["ETag"], d)
                return d
        except urllib.error.HTTPError as e:
            if e.code == 304 and pfad in etags:
                calls["304"] += 1
                return etags[pfad][1]
            if e.code >= 500 and versuch == 1:
                time.sleep(2); continue   # GitHub haengt manchmal kurz
            raise RuntimeError("GitHub %s fuer %s" % (e.code, pfad.split("?")[0]))

def seiten(pfad, token, feld):
    out, n = [], 1
    while True:
        d = api(pfad + ("&" if "?" in pfad else "?") + "per_page=100&page=%d" % n, token)
        out += d[feld]
        if len(d[feld]) < 100: return out
        n += 1

# ── Bericht ans NOC (api/routes/nocrunner.js) - Fehler hier stoeren den Lauf nie ──
def bericht_senden(daten):
    if not (E.get("BERICHT_BASE") and E.get("BERICHT_TOKEN")):
        return
    try:
        r = urllib.request.Request(E["BERICHT_BASE"].rstrip("/") + "/api/isp/noc/runner",
            data=json.dumps(daten).encode(), method="POST",
            headers={"Content-Type": "application/json", "X-Runner-Token": E["BERICHT_TOKEN"]})
        urllib.request.urlopen(r, timeout=15).read()
    except Exception as e:
        syslog.syslog(syslog.LOG_WARNING, "rw-runner-waechter: Bericht ans NOC fehlgeschlagen: %s" % e)

# ── Runner-Tabelle ──
runner = []
for z in E["RUNNER"].strip().splitlines():
    name, ip, ct = z.strip().split("|")
    runner.append({"name": name, "ip": ip, "ct": ct, "unit": "actions.runner.%s.%s.service" % (ORG, name)})

def ssh(ip, cmd):
    return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "root@" + ip] + cmd

def ctl(r, *args):
    """systemctl im Container des Runners (lokal per pct, sonst per ssh zum Knoten)."""
    cmd = ["pct", "exec", r["ct"], "--", "systemctl"] + list(args)
    if r["ip"] != E["LOKAL_IP"]:
        cmd = ssh(r["ip"], [" ".join(cmd)])
    return run(cmd)

def knoten_last(ip):
    cmd = ["cat", "/proc/loadavg"]
    if ip != E["LOKAL_IP"]: cmd = ssh(ip, cmd)
    return float(run(cmd).stdout.split()[0])

def knoten_io_druck(ip):
    """Anteil der Zeit (avg60, %), in der Prozesse auf die Platte warten (/proc/pressure/io, "some").
    01.12.2026: pve3 lag bei Load 169 / 55 % IO-Wartezeit lahm, waehrend die Last beim Zuschalten
    noch klein war; der IO-Druck zeigt das frueher. None = nicht lesbar (dann nur die Last)."""
    cmd = ["cat", "/proc/pressure/io"]
    if ip != E["LOKAL_IP"]: cmd = ssh(ip, cmd)
    m = re.search(r"^some .*avg60=([0-9.]+)", run(cmd).stdout, re.M)
    return float(m.group(1)) if m else None

# ── Auslastung: CT-Last/RAM und Anteil je Runner-Dienst (cgroup), Windows-VM ──
MESS_SH = r"""
echo L $(cut -d' ' -f1 /proc/loadavg) $(nproc)
awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print "M",t,a}' /proc/meminfo
for u in "$@"; do
  cg=$(systemctl show "$u" -p ControlGroup --value 2>/dev/null)
  [ -n "$cg" ] && [ -r /sys/fs/cgroup$cg/memory.current ] && echo "U $u $(cat /sys/fs/cgroup$cg/memory.current) $(awk '/usage_usec/{print $2}' /sys/fs/cgroup$cg/cpu.stat)"
done
"""
def messen_ct(ip, ct, units):
    cmd = ["pct", "exec", ct, "--", "sh", "-c", MESS_SH, "x"] + units
    if ip != E["LOKAL_IP"]:
        cmd = ssh(ip, [" ".join(shlex.quote(x) for x in cmd)])
    p = run(cmd)
    aus = {"last": None, "kerne": None, "ram_gesamt": None, "ram_frei": None, "dienste": {}}
    for z in p.stdout.splitlines():
        t = z.split()
        try:
            if t[0] == "L": aus["last"], aus["kerne"] = float(t[1]), int(t[2])
            elif t[0] == "M": aus["ram_gesamt"], aus["ram_frei"] = int(t[1]) * 1024, int(t[2]) * 1024
            elif t[0] == "U": aus["dienste"][t[1]] = (int(t[2]), int(t[3]) if len(t) > 3 else None)
        except (ValueError, IndexError):
            pass
    return aus

# ── Aufraeumen und Platte (01.12.2026) ──
# Nur feste Pfade unter /home/runner; das Runner-Verzeichnis kommt aus WorkingDirectory der
# Unit und muss /home/runner/actions-runner[-N] sein, sonst wird nichts geloescht.
AUFRAEUMEN_SH = r"""
set -u
for d in "$@"; do
  case "$d" in /home/runner/actions-runner|/home/runner/actions-runner-[0-9]*) ;; *) echo "UEBERSPRUNGEN $d"; continue;; esac
  [ -d "$d/_work" ] && find "$d/_work" -mindepth 1 -maxdepth 1 -exec rm -rf {} + && echo "GELEERT $d/_work"
done
if [ "${CACHES:-0}" = 1 ]; then
  for c in /home/runner/.cache/rosenweg-* /home/runner/.cache/go-build /home/runner/.gradle-rosenweg-runner-*; do
    [ -d "$c" ] && rm -rf "$c" && echo "GELOESCHT $c"
  done
fi
df --output=pcent / | tail -1 | tr -dc 0-9; echo
"""

def ct_befehl(ip, cmd):
    return cmd if ip == E["LOKAL_IP"] else ssh(ip, [" ".join(shlex.quote(x) for x in cmd)])

def ct_platte(ip, ct):
    p = run(ct_befehl(ip, ["pct", "exec", ct, "--", "df", "--output=pcent", "/"]))
    try: return int(re.sub(r"\D", "", p.stdout.splitlines()[-1]))
    except (IndexError, ValueError): return None

def arbeitsordner(r):
    p = run(ct_befehl(r["ip"], ["pct", "exec", r["ct"], "--", "systemctl", "show", "-p", "WorkingDirectory", "--value", r["unit"]]))
    return p.stdout.strip()

def pool_prozent(ip):
    cmd = ct_befehl(ip, ["lvs", "--noheadings", "-o", "data_percent", "%s/%s" % (E["POOL_VG"], E["POOL_LV"])])
    p = run(cmd)
    try: return float(p.stdout.strip().replace(",", "."))
    except ValueError: return None

def aufraeumen(ip, ct, rs, caches):
    """_work der Runner rs (und mit caches die Build-Caches) im CT leeren, danach fstrim."""
    ordner = [o for o in (arbeitsordner(r) for r in rs) if o]
    cmd = ["pct", "exec", ct, "--", "env", "CACHES=%d" % int(caches), "sh", "-c", AUFRAEUMEN_SH, "x"] + ordner
    p = subprocess.run(ct_befehl(ip, cmd), capture_output=True, text=True, timeout=900)
    zeilen = [z for z in p.stdout.splitlines() if z.strip()]
    nachher = zeilen[-1] if zeilen and zeilen[-1].isdigit() else "?"
    gradle_grenzen(ip, ct, rs)   # die Caches (inkl. ~/.gradle-<runner>) sind weg, die Grenzen sofort wieder setzen
    return len([z for z in zeilen if z.startswith(("GELEERT", "GELOESCHT"))]), nachher, fstrim_ct(ip, ct)

# ── Waisen-Daemons, Speicherwache, fstrim-Sperre, Gradle-Grenzen (02.12.2026) ──
# Laeuft im CT als root. Ein Runner = rosenweg-runner-N; Zuordnung eines Prozesses ueber den Pfad im
# Kommando (~/.cache/rosenweg-flutter-ci-rosenweg-runner-N/jdk-*/bin/java) oder GRADLE_USER_HOME.
WACHE_SH = r"""
set -u
alter_max=$((DAEMON_MAX_MIN * 60))
schluessel() {
  k=$(tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null | grep -o 'rosenweg-runner-[0-9][0-9]*' | head -1)
  [ -n "$k" ] || k=$(tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | grep '^GRADLE_USER_HOME=' | grep -o 'rosenweg-runner-[0-9][0-9]*' | head -1)
  echo "$k"
}
# scan <worker-datei> <daemon-datei>: "key etimes" je Runner.Worker; "pid etimes key rss_kb cpu_ticks muster" je Daemon
scan() {
  : > "$1"; : > "$2"
  ps -eo pid=,etimes=,comm=,rss= | while read -r pid et comm rss; do
    case "$comm" in
      Runner.Worker)
        k=$(schluessel "$pid"); echo "${k:-UNBEKANNT} $et" >> "$1";;
      java)
        cl=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)
        case "$cl" in
          *GradleDaemon*|*KotlinCompileDaemon*|*kotlin-daemon*) art=daemon;;
          *GradleWorkerMain*|*gradle-launcher*|*GradleWrapperMain*) art=client;;
          *) continue;;
        esac
        k=$(schluessel "$pid"); [ -n "$k" ] || continue
              tk=$(awk '{print $14+$15}' "/proc/$pid/stat" 2>/dev/null)
        echo "$pid $et $k $rss ${tk:-0} $art" >> "$2";;
    esac
  done
}
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
scan "$t/w1" "$t/d1"; sleep 3; scan "$t/w2" "$t/d2"
if grep -q '^UNBEKANNT ' "$t/w2" "$t/w1"; then echo "HINWEIS Runner.Worker ohne erkennbaren Runner, Waisenpruefung uebersprungen"; exit 0; fi
: > "$t/kill"
while read -r pid et k rss tick art; do
  w_alt=$(grep -c "^$k " "$t/w1"); w_neu=$(grep -c "^$k " "$t/w2")
  if [ "$w_alt" = 0 ] && [ "$w_neu" = 0 ]; then
    echo "$pid $k $et $rss Waise(kein Job dieses Runners)" >> "$t/kill"; continue
  fi
  [ "$art" = daemon ] && [ "$et" -gt "$alter_max" ] || continue
  # laeuft ein Job dieses Runners schon so lange, gehoert der Daemon vermutlich dazu
  [ "$(awk -v k="$k" '$1==k && $2+0>m {m=$2+0} END{print m+0}' "$t/w2")" -lt "$alter_max" ] || continue
  # nur im Leerlauf (hoechstens 6 CPU-Ticks in 3 s), sonst arbeitet ein laufender Job damit
  t1=$(awk -v p="$pid" '$1==p {print $5}' "$t/d1")
  [ -n "$t1" ] && [ $((tick - t1)) -le 6 ] || continue
  echo "$pid $k $et $rss zu alt(${et}s, im Leerlauf)" >> "$t/kill"
done < "$t/d2"
[ -s "$t/kill" ] || { echo "KEINE"; exit 0; }
while read -r pid k et rss grund; do
  echo "BEENDEN $pid $k $((rss / 1024))MB $grund"
  [ "${TROCKEN:-0}" = 1 ] || kill -TERM "$pid" 2>/dev/null
done < "$t/kill"
[ "${TROCKEN:-0}" = 1 ] && exit 0
i=0; while [ $i -lt 15 ]; do
  alle=1; while read -r pid _; do kill -0 "$pid" 2>/dev/null && alle=0; done < "$t/kill"
  [ $alle = 1 ] && break; sleep 1; i=$((i + 1))
done
while read -r pid k _; do
  [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = java ] && kill -KILL "$pid" 2>/dev/null && echo "KILL $pid $k (SIGTERM reichte nicht)"
done < "$t/kill"
exit 0
"""

def daemons_aufraeumen(ip, ct):
    """Waisen- und Alt-Daemons im CT beenden. Gibt (Anzahl, Zeilen) zurueck."""
    cmd = ["pct", "exec", ct, "--", "env", "TROCKEN=%d" % int(TROCKEN), "DAEMON_MAX_MIN=" + E["DAEMON_MAX_MIN"], "sh", "-c", WACHE_SH, "x"]
    p = subprocess.run(ct_befehl(ip, cmd), capture_output=True, text=True, timeout=120)
    zeilen = [z for z in p.stdout.splitlines() if z.strip()]
    if p.returncode: zeilen.append("Fehler: " + p.stderr.strip()[-120:])
    return sum(1 for z in zeilen if z.startswith("BEENDEN")), zeilen

SPEICHER_SH = r"""
d=/sys/fs/cgroup/lxc/$1
[ -r "$d/memory.max" ] || exit 0
echo "$(cat "$d/memory.current") $(cat "$d/memory.max") $(awk '$1=="inactive_file"{print $2}' "$d/memory.stat")"
"""

def ct_speicher(ip, ct):
    """(genutzt_b, max_b) des CT-cgroups; genutzt = memory.current ohne inactive_file (Datei-Puffer sind kein Mangel).
    None, wenn nicht lesbar oder ohne Limit."""
    t = run(ct_befehl(ip, ["sh", "-c", SPEICHER_SH, "x", ct])).stdout.split()
    try: return int(t[0]) - int(t[2]), int(t[1])
    except (IndexError, ValueError): return None

def fstrim_laeuft(ip, ct):
    ps = run(ct_befehl(ip, ["ps", "-eo", "pid=,args="])).stdout
    return any(re.search(r"\bpct fstrim %s\b|\bfstrim\b.*lxc/%s/" % (ct, ct), z) for z in ps.splitlines())

def fstrim_sperre(ip, ct, zustand):
    """Stehengebliebene Proxmox-Sperre `lock: fstrim` loesen (blockiert pct set). Nur wenn die Sperre schon
    FSTRIM_SPERRE_MIN Minuten gesehen wird und kein fstrim fuer den CT laeuft. True = geloest."""
    sp = zustand.setdefault("_sperre", {})
    k = "%s/%s" % (ip, ct)
    if not re.search(r"^lock:\s*fstrim\s*$", run(ct_befehl(ip, ["pct", "config", ct])).stdout, re.M):
        sp.pop(k, None); return False
    seit = sp.setdefault(k, now)
    if fstrim_laeuft(ip, ct):
        sp[k] = now; return False
    if now - seit < int(E["FSTRIM_SPERRE_MIN"]) * 60:
        return False
    log("CT %s: veraltete Sperre `lock: fstrim` (kein fstrim-Prozess, seit %d Min) -> pct unlock" % (ct, (now - seit) // 60), err=True)
    if not TROCKEN:
        u = run(ct_befehl(ip, ["pct", "unlock", ct]))
        if u.returncode: raise RuntimeError("pct unlock %s: %s" % (ct, u.stderr.strip()))
    sp.pop(k, None)
    return True

def fstrim_ct(ip, ct):
    """pct fstrim mit timeout (der haengende fstrim hinterliess am 02.12. die Sperre); nach einem Abbruch Sperre loesen."""
    t = int(E["FSTRIM_TIMEOUT_S"])
    try:
        p = subprocess.run(ct_befehl(ip, ["timeout", "-k", "20", str(t), "pct", "fstrim", ct]), capture_output=True, text=True, timeout=t + 60)
    except subprocess.TimeoutExpired:
        run(ct_befehl(ip, ["pct", "unlock", ct]))
        return "Zeitueberschreitung, Sperre geloest"
    if p.returncode in (124, 137):
        run(ct_befehl(ip, ["pct", "unlock", ct]))
        return "nach %d s abgebrochen (timeout), Sperre geloest" % t
    return (p.stdout.strip() or p.stderr.strip())[-80:]

# Sicherheit: /home/runner gehoert dem Benutzer runner, dessen Jobs Dateien/Verzeichnisse durch Symlinks
# ersetzen koennen. Darum liest und schreibt der ganze Schritt als runner (nie als root), lehnt Symlinks
# ab und ersetzt die Datei atomar per mktemp im selben Verzeichnis + mv (ersetzt einen Symlink selbst).
GRADLE_INNEN_SH = r"""
for n in "$@"; do
  case "$n" in rosenweg-runner-[0-9]*) ;; *) continue;; esac
  d=/home/runner/.gradle-$n; f=$d/gradle.properties
  if [ -L "$d" ] || [ -L "$f" ]; then echo "SYMLINK $d uebersprungen"; continue; fi
  [ -d "$d" ] || mkdir -m 755 "$d" || continue
  if [ -e "$f" ] && [ ! -f "$f" ]; then echo "SYMLINK $f keine normale Datei, uebersprungen"; continue; fi
  neu=$(mktemp "$d/.gradle.properties.XXXXXX") || continue
  { [ -f "$f" ] && grep -v -E "^(org\.gradle\.jvmargs|kotlin\.daemon\.jvmargs|org\.gradle\.workers\.max)[=:]" "$f"
    printf '%s\n' "org.gradle.jvmargs=$GRADLE_JVMARGS" "kotlin.daemon.jvmargs=$KOTLIN_JVMARGS" "org.gradle.workers.max=$GRADLE_WORKERS"; } > "$neu"
  chmod 644 "$neu"
  if cmp -s "$neu" "$f" 2>/dev/null; then rm -f "$neu"; else mv -f "$neu" "$f" && echo "GESETZT $f" || rm -f "$neu"; fi
done
"""
# aeusserer Teil (root): nur Benutzerwechsel, kein Pfadzugriff
GRADLE_SH = r"""
id runner >/dev/null 2>&1 || exit 0
innen=$1; shift
exec runuser -u runner -- sh -c "$innen" x "$@"
"""

def gradle_grenzen(ip, ct, rs):
    """Heap-/Worker-Grenzen in ~/.gradle-<runner>/gradle.properties sicherstellen (idempotent; Flutter-Projekte setzen -Xmx8G)."""
    if TROCKEN: return []
    cmd = ["pct", "exec", ct, "--", "env", "GRADLE_JVMARGS=" + E["GRADLE_JVMARGS"], "KOTLIN_JVMARGS=" + E["KOTLIN_JVMARGS"],
           "GRADLE_WORKERS=" + E["GRADLE_WORKERS"], "sh", "-c", GRADLE_SH, "x", GRADLE_INNEN_SH] + [r["name"] for r in rs]
    p = subprocess.run(ct_befehl(ip, cmd), capture_output=True, text=True, timeout=60)
    zeilen = [z for z in p.stdout.splitlines() if z.startswith(("GESETZT", "SYMLINK"))]
    for z in zeilen: log("Gradle-Grenzen: " + z, err=z.startswith("SYMLINK"))
    return zeilen

def messen_vm(vmid):
    p = run(["qm", "status", vmid, "--verbose"])
    w = dict(z.split(": ", 1) for z in p.stdout.splitlines() if ": " in z)
    try:
        return {"cpu": float(w.get("cpu", 0)), "kerne": int(w.get("cpus", 0) or 0),
                "ram": int(w.get("mem", 0)), "ram_gesamt": int(w.get("maxmem", 0))}
    except ValueError:
        return None

# ── Windows-Runner aufraeumen (03.12.2026) ──
# Abgebrochene Jobs lassen Prozesse zurueck, die _work\_temp sperren; der naechste setup-msys2 bricht
# dann ab ("msys64 already exists"). Ohne laufenden Job werden deshalb Reste beendet, aber NUR:
# Besitzer gh-runner UND Programm unter C:\actions-runner\_work UND aelter als 10 Minuten.
# gh-runner ist auf der VM am Desktop angemeldet: nie pauschal nach Konto beenden. C:\msys64 (feste
# Installation) und Git bleiben unberuehrt. Geloescht wird hier nichts (liefe als SYSTEM, Gefahr durch
# Verknuepfungen); _temp leert der Runner beim naechsten Job selbst.
WIN_PS = r"""
$ErrorActionPreference = 'SilentlyContinue'
if (Get-Process -Name Runner.Worker) { 'BUSY'; exit }
$grenze = (Get-Date).AddMinutes(-10)
foreach ($p in @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like 'C:\actions-runner\_work\*' -and $_.CreationDate -lt $grenze })) {
  if ((Invoke-CimMethod -InputObject $p -MethodName GetOwner).User -ne 'gh-runner') { continue }
  if (Get-Process -Name Runner.Worker) { 'BUSY'; exit }
  Stop-Process -Id $p.ProcessId -Force
  'BEENDET ' + $p.Name + ' (' + $p.ProcessId + ') ' + $p.ExecutablePath
}
"""

def win_aufraeumen(vmid):
    """Gibt Zeilen der VM zurueck (BUSY oder BEENDET ...)."""
    enc = base64.b64encode(WIN_PS.encode("utf-16-le")).decode()
    p = subprocess.run(["qm", "guest", "exec", vmid, "--timeout", "40", "--", "powershell", "-NoProfile",
                        "-NonInteractive", "-EncodedCommand", enc], capture_output=True, text=True, timeout=55)
    if p.returncode != 0:
        raise RuntimeError("qm guest exec: %s" % (p.stderr.strip()[:200] or p.returncode))
    return [z.strip() for z in json.loads(p.stdout or "{}").get("out-data", "").splitlines() if z.strip()]

# ── Jobs: laufende und wartende, mit Fortschritt ──
def iso(t):
    return calendar.timegm(time.strptime(t, "%Y-%m-%dT%H:%M:%SZ")) if t else None

mac_laeuft = [0]
lauf_zaehler = {}
# Laeufe mit offenen Jobs auf eigenen Runnern (self-hosted). GitHub meldet einen Lauf als "queued",
# solange irgendein Job darin wartet, auch wenn ein anderer Job schon auf unserem Runner laeuft
# (10.12.2026: alle vier Runner busy, im NOC kein einziger Job). Die Folgemessungen lesen darum
# nicht nur in_progress-Laeufe, sondern auch diese.
laeufe_eigen = set()
# fertige Jobs eigener Runner, die in einem noch offenen Lauf gesehen wurden (fuer "letzte Jobs")
fertig_eigen = []
# alle wartenden Jobs fuer eigene Runner (Linux und Windows), nur fuers NOC
wartend_eigen = []
# Jobs je Lauf aus der ersten Messung (fuer den Ausgleich): run_id -> (repo, lauf, jobs)
lauf_jobs = {}

def eigener_runner(j):
    """Job laeuft/lief auf einem unserer Runner (nicht GitHub-gehostet)."""
    g = j.get("runner_group_name") or ""
    return bool(j.get("runner_name")) and g != "GitHub Actions" and not str(j.get("runner_name")).startswith("GitHub Actions")

def job_eintrag(repo, lauf_name, branch, pr, j):
    """Eintrag fuer die NOC-Liste "letzte Jobs" aus einem fertigen Job."""
    a, b = iso(j.get("started_at")), iso(j.get("completed_at"))
    return {"id": j["id"], "repo": repo, "workflow": lauf_name, "job": j.get("name", ""), "branch": branch, "pr": pr,
            "runner": j.get("runner_name") or "", "url": j.get("html_url", ""), "seit": j.get("started_at"),
            "ende": j.get("completed_at"), "dauer_s": int(b - a) if a and b else None, "ergebnis": j.get("conclusion") or ""}

def jobs_lesen(tok, laeufe, dauern):
    """laeufe: [(repo, lauf)] -> (laufend {runner_name: info}, wartend [info])"""
    laufend, wartend = {}, []
    mac_laeuft[0] = 0
    lauf_zaehler.clear()
    laeufe_eigen.clear(); del fertig_eigen[:]; del wartend_eigen[:]; lauf_jobs.clear()
    jetzt = time.time()
    for repo, lauf in laeufe:
        d = api("/repos/%s/%s/actions/runs/%d/jobs?filter=latest&per_page=100" % (ORG, repo, lauf["id"]), tok, etag=True)
        lauf_jobs[lauf["id"]] = (repo, lauf, d["jobs"])
        pr = (lauf.get("pull_requests") or [{}])[0].get("number")
        # offene Laeufe der ganzen Organisation fuers NOC: je Lauf Jobs nach Ort
        # (NOC-Unterseite noc-actions.html: dazu Ereignis, Zeiten, Lauf-Nr. und Runner-Arten)
        z = {"repo": repo, "workflow": lauf.get("name", ""), "branch": lauf.get("head_branch", ""), "pr": pr,
             "status": lauf.get("status", ""), "url": lauf.get("html_url", ""),
             "event": lauf.get("event", ""), "run_id": lauf.get("id"), "versuch": lauf.get("run_attempt"),
             "erstellt": lauf.get("created_at"), "gestartet": lauf.get("run_started_at"),
             "alter_s": int(jetzt - iso(lauf["created_at"])) if lauf.get("created_at") else None,
             "eigen": 0, "github": 0, "mac": 0, "wartend": 0, "fertig": 0, "gesamt": 0, "arten": []}
        for j in d["jobs"]:
            z["gesamt"] += 1
            lab = j.get("labels", [])
            art = "eigen" if "self-hosted" in lab else "macos" if any("macos" in l for l in lab) else "github"
            if j["status"] != "completed" and art not in z["arten"]: z["arten"].append(art)
            if j["status"] == "completed": z["fertig"] += 1
            elif j["status"] == "in_progress":
                z[{"eigen": "eigen", "macos": "mac", "github": "github"}[art]] += 1
            elif j["status"] in ("queued", "waiting", "pending", "requested"): z["wartend"] += 1
        lauf_zaehler[lauf["id"]] = z
        for j in d["jobs"]:
            if j["status"] != "completed" and ("self-hosted" in j.get("labels", []) or eigener_runner(j)):
                laeufe_eigen.add(lauf["id"])
            if j["status"] == "completed" and eigener_runner(j):
                fertig_eigen.append(job_eintrag(repo, lauf.get("name", ""), lauf.get("head_branch", ""), pr, j))
            if j["status"] == "queued" and "self-hosted" in j.get("labels", []):
                wartend_eigen.append({"repo": repo, "workflow": lauf.get("name", ""), "job": j["name"], "url": j["html_url"],
                                      "branch": lauf.get("head_branch", ""), "pr": pr, "erstellt": j.get("created_at"),
                                      "wartezeit_s": int(jetzt - iso(j["created_at"])) if j.get("created_at") else None})
        for j in d["jobs"]:
            schluessel = "%s/%s/%s" % (repo, lauf.get("name", ""), re.sub(r"\(.*\)", "", j["name"]).strip())
            if j["status"] == "completed" and j.get("conclusion") == "success" and j.get("started_at") and j.get("completed_at"):
                dauer = int(iso(j["completed_at"]) - iso(j["started_at"]))
                l = dauern.setdefault(schluessel, [])
                if j["id"] not in [x[0] for x in l]:
                    l.append([j["id"], dauer]); del l[:-5]
            elif j["status"] == "in_progress" and any("macos" in l for l in j.get("labels", [])):
                mac_laeuft[0] += 1
            elif j["status"] == "in_progress" and j.get("runner_name"):
                schritte = j.get("steps") or []
                fertig = sum(1 for x in schritte if x["status"] == "completed")
                akt = next((x["name"] for x in schritte if x["status"] == "in_progress"), None)
                lauf_s = int(jetzt - iso(j["started_at"])) if j.get("started_at") else 0
                mediane = sorted(x[1] for x in dauern.get(schluessel, []))
                med = mediane[len(mediane) // 2] if mediane else None
                info = {"id": j["id"], "repo": repo, "workflow": lauf.get("name", ""), "job": j["name"],
                        "branch": lauf.get("head_branch", ""), "pr": pr, "url": j["html_url"],
                        "seit": j.get("started_at"), "runner": j["runner_name"], "eigen": eigener_runner(j),
                        "schritt": akt, "schritte_fertig": fertig, "schritte_gesamt": len(schritte),
                        "laufzeit_s": lauf_s, "schaetzung_gesamt_s": med}
                if med: info["prozent"] = min(99, int(100 * lauf_s / med)); info["rest_s"] = max(0, med - lauf_s)
                else: info["prozent"] = int(100 * fertig / len(schritte)) if schritte else None
                laufend[j["runner_name"]] = info
            elif j["status"] == "queued" and LABEL in j.get("labels", []):
                wartend.append({"repo": repo, "workflow": lauf.get("name", ""), "job": j["name"], "url": j["html_url"],
                                "wartezeit_s": int(jetzt - iso(j["created_at"])) if j.get("created_at") else None})
    return laufend, wartend

LETZTE_MAX = 15

def letzte_pflegen(tok, zustand, laufend):
    """Liste "letzte Jobs" der eigenen Runner im Zustand fuehren. Quellen: fertige Jobs in noch
    offenen Laeufen (ohne Zusatzaufruf) und Jobs, die beim letzten Lauf liefen und jetzt nicht
    mehr: die holt ein Aufruf je Job (/actions/jobs/<id>, hoechstens 10 je Lauf), denn ist der
    ganze Lauf fertig, taucht er in keiner Laufliste mehr auf."""
    lz = zustand.setdefault("_letzte_jobs", [])
    lief = zustand.setdefault("_jobs_laufend", {})
    bekannt = {x["id"] for x in lz}
    for f in fertig_eigen:
        if f["id"] not in bekannt: lz.append(f); bekannt.add(f["id"])
    aktuell = {str(i["id"]): i for i in laufend.values() if i.get("eigen") and i.get("id")}
    weg = [k for k in lief if k not in aktuell]
    for k in weg[:10]:
        i = lief.pop(k)
        if int(k) in bekannt: continue
        try:
            j = api("/repos/%s/%s/actions/jobs/%s" % (ORG, i["repo"], k), tok)
        except RuntimeError as e:
            log("letzte Jobs: %s" % e); continue
        if j.get("status") == "completed":
            lz.append(job_eintrag(i["repo"], i.get("workflow", ""), i.get("branch", ""), i.get("pr"), j)); bekannt.add(j["id"])
    for k in weg[10:]:
        if now - lief[k].get("t", now) > 86400: lief.pop(k)   # Rest im naechsten Lauf, nach einem Tag vergessen
    for k, i in aktuell.items():
        lief[k] = {"repo": i["repo"], "workflow": i["workflow"], "branch": i["branch"], "pr": i["pr"], "t": now}
    lz.sort(key=lambda x: x.get("ende") or "")
    del lz[:-LETZTE_MAX]
    return list(reversed(lz))

def laeufe_lesen(tok, repos, aktive):
    """queued/in_progress in allen Repos (die Kaskade braucht sie), waiting/pending/requested
    (Freigabe, Concurrency, eben angelegt) nur fuers NOC und nur in Repos mit Aktivitaet:
    Push in den letzten AKTIV_TAGE Tagen oder ein offener Lauf. Alles mit ETag."""
    laeufe = []
    for repo in repos:
        for status in ("queued", "in_progress"):
            d = api("/repos/%s/%s/actions/runs?status=%s&per_page=50" % (ORG, repo, status), tok, etag=True)
            laeufe += [(repo, x) for x in d["workflow_runs"]]
    mit_lauf = {r for r, _ in laeufe}
    for repo in repos:
        if repo not in aktive and repo not in mit_lauf: continue
        for status in ("waiting", "pending", "requested"):
            d = api("/repos/%s/%s/actions/runs?status=%s&per_page=50" % (ORG, repo, status), tok, etag=True)
            laeufe += [(repo, x) for x in d["workflow_runs"]]
    # ein Lauf kann zwischen zwei Abfragen den Status wechseln: nur einmal zaehlen
    return list({x["id"]: (r, x) for r, x in laeufe}.values())


# ── Ausgleich eigene <-> GitHub (10.12.2026) ──
def post_leer(pfad, token):
    """POST ohne Rumpf; Antwort (oft leer) wird nicht gelesen."""
    calls["gesamt"] += 1
    r = urllib.request.Request("https://api.github.com" + pfad, method="POST", data=b"", headers={
        "Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "rw-runner-waechter"})
    with urllib.request.urlopen(r, timeout=30) as f:
        return f.status

def jobart(j):
    """eigen-linux / eigen-windows / gh-linux / gh-windows / mac / None"""
    lab = j.get("labels") or []
    if "self-hosted" in lab:
        return "eigen-windows" if "rosenweg-windows" in lab else "eigen-linux" if LABEL in lab else None
    if any("macos" in l for l in lab): return "mac"
    if any(l.startswith("windows") for l in lab): return "gh-windows"
    if any(l.startswith("ubuntu") for l in lab): return "gh-linux"
    return None

AUSGL_STATE = os.path.join(os.path.dirname(E["STATE"]), "ausgleich.json")

def ausgleich(tok, api_runner, runner, lage=None):
    """Abbrechen + neu starten, wenn eine Seite Leerlauf hat und auf der anderen ein Lauf wartet.
    Gibt Logzeilen zurueck. Fasst nur Laeufe an, in denen kein Job laeuft. Eigene Zustandsdatei
    mit Sperre: der minuetliche Lauf und die Freimeldung (--ausgleich) koennen gleichzeitig laufen.
    lage (Freimeldung): {"gh_platz": bool} ersetzt die Zaehlung aus lauf_jobs fuer GitHub."""
    with open(AUSGL_STATE + ".lock", "w") as sperre:
        fcntl.flock(sperre, fcntl.LOCK_EX)
        try: az = json.load(open(AUSGL_STATE))
        except Exception: az = {}
        az.setdefault("offen", {}); az.setdefault("erledigt", {})
        try:
            return ausgleich_schritt(tok, az, api_runner, runner, lage)
        finally:
            if not TROCKEN:
                tmp = AUSGL_STATE + ".tmp"
                json.dump(az, open(tmp, "w")); os.replace(tmp, AUSGL_STATE)

def neu_starten(tok, repo, rid, warten_s):
    """Wartet bis der abgebrochene Lauf fertig ist (hoechstens warten_s), dann rerun. True = gestartet."""
    ende = time.time() + warten_s
    while True:
        if api("/repos/%s/%s/actions/runs/%s" % (ORG, repo, rid), tok).get("status") == "completed":
            post_leer("/repos/%s/%s/actions/runs/%s/rerun" % (ORG, repo, rid), tok)
            return True
        if time.time() >= ende: return False
        time.sleep(3)

# Jobs, die veroeffentlichen: ein Lauf mit so einem Job (nicht uebersprungen) wird nie neu gestartet
WAHL_JOB = re.compile(r"(^|/ )wahl( /|$)")   # "release / wahl / wahl": Runner-Wahl, kein Release
RELEASE_JOB = re.compile(r"(^|/ )(release|veroeffentlich\w*|play|stationen|nachtrag|publish)( /|$)", re.I)

def ausgleich_schritt(tok, az, api_runner, runner, lage):
    zeilen = []
    # 1. abgebrochene Laeufe neu starten, sobald sie fertig sind (Abbruch braucht Sekunden)
    for rid, z in list(az["offen"].items()):
        if neu_starten(tok, z["repo"], rid, 0):
            zeilen.append("Ausgleich: %s Lauf %s neu gestartet" % (z["repo"], rid))
            az["offen"].pop(rid)
        elif now - z["zeit"] > 600:
            zeilen.append("Ausgleich: %s Lauf %s nach 10 Min nicht abgebrochen, aufgegeben" % (z["repo"], rid))
            az["offen"].pop(rid)
    for rid, t in list(az["erledigt"].items()):
        if now - t > 86400: az["erledigt"].pop(rid)
    if E["AUSGLEICH"] != "1": return zeilen
    # 2. Lage: Leerlauf eigene (online, nicht busy, keiner wartet) und Platz bei GitHub
    alle = [j for _, _, jobs in lauf_jobs.values() for j in jobs]
    offen = [j for j in alle if j["status"] in ("queued", "in_progress")]
    zahl = lambda art, st=None: sum(1 for j in offen if jobart(j) == art and (st is None or j["status"] == st))
    gh_belegt = sum(1 for j in offen if (jobart(j) or "").startswith(("gh-", "mac")))
    win = [r for r in api_runner.values() if "rosenweg-windows" in [l["name"] for l in r.get("labels", [])]]
    leer = {"linux": any(r["online"] and not r["busy"] for r in runner) and zahl("eigen-linux", "queued") == 0,
            "windows": any(r.get("status") == "online" and not r.get("busy") for r in win) and zahl("eigen-windows", "queued") == 0}
    gh_platz = gh_belegt < int(E["GITHUB_MAX"])
    if lage is not None:
        gh_platz = bool(lage.get("gh_platz"))
        # Freimeldung: lauf_jobs kennt nur die Kandidaten, die Belegung kommt aus dem API-Stand
        gh_belegt = int(lage["gh_belegt"]) if lage.get("gh_belegt") is not None else "?"
    # 3. Kandidaten: oeffentliches Repo, Lauf mit Runner-Wahl, kein Job laeuft, ein Job wartet
    #    laenger als AUSGLEICH_WARTE_S auf der Seite, deren Gegenseite frei ist
    kand = []
    for rid, (repo, lauf, jobs) in lauf_jobs.items():
        if str(rid) in az["offen"] or str(rid) in az["erledigt"]: continue
        if (lauf.get("repository") or {}).get("private", True): continue
        if (lauf.get("head_repository") or {}).get("full_name", "") != (lauf.get("repository") or {}).get("full_name"): continue
        if not any(WAHL_JOB.search(j["name"]) for j in jobs): continue
        if any(j["status"] == "in_progress" for j in jobs): continue
        # Nur PR-Laeufe (auch mit fertigen Teilen: voller Neustart, GitHub-Minuten gratis) und
        # Push-Laeufe auf den Standard-Branch; ob deren Commit noch HEAD ist, prueft die Ausfuehrung
        # (11.12.2026: ein neu gestarteter alter Deploy-Lauf von main baute aeltere :latest-Images).
        # Nie: Tags, workflow_dispatch (Release-Warteschlange), Zeitplan, Laeufe mit Release-Jobs.
        if lauf.get("event") not in ("pull_request", "push"): continue
        # Release-Jobs: nur solange keiner angefangen hat (alle warten noch oder sind uebersprungen).
        # Ein wartender Release ist noch nichts veroeffentlicht - Abbruch und Neustart sind harmlos
        # (Stefan 13.12.2026: Geraet .97 wartete ueber 1 1/2 h auf eigene, GitHub war frei).
        if any(RELEASE_JOB.search(j["name"]) and not WAHL_JOB.search(j["name"]) and j["status"] != "queued"
               and not (j["status"] == "completed" and j.get("conclusion") == "skipped")
               for j in jobs): continue
        for j in jobs:
            if j["status"] != "queued" or not j.get("created_at"): continue
            alter = now - iso(j["created_at"])
            if alter < int(E["AUSGLEICH_WARTE_S"]): continue
            art = jobart(j)
            grund = None
            if art == "gh-linux" and leer["linux"]: grund = "eigener Linux-Runner frei"
            elif art == "gh-windows" and leer["windows"]: grund = "win-runner frei"
            elif art in ("eigen-linux", "eigen-windows") and gh_platz: grund = "GitHub %s/%s belegt" % (gh_belegt, E["GITHUB_MAX"])
            if grund:
                kand.append((alter, rid, repo, j["name"], art, grund)); break
    kand.sort(reverse=True)   # die am laengsten wartenden zuerst
    # Je Durchgang: zu GitHub so viele, wie dort Plaetze frei sind (Stefan 13.12.2026: 39 wartend,
    # GitHub 1/20, aber nur 1 Lauf je Durchgang verschoben), mindestens AUSGLEICH_PRO_LAUF; zu den
    # eigenen hoechstens AUSGLEICH_PRO_LAUF (dort entscheidet ohnehin der freie Runner).
    gh_frei = int(E["GITHUB_MAX"]) - gh_belegt if isinstance(gh_belegt, int) else 0
    grenze = {"gh": max(int(E["AUSGLEICH_PRO_LAUF"]), gh_frei), "eigen": int(E["AUSGLEICH_PRO_LAUF"])}
    taten = {"gh": 0, "eigen": 0}
    for alter, rid, repo, job, art, grund in kand:
        ziel = "gh" if art.startswith("eigen-") else "eigen"
        if taten[ziel] >= grenze[ziel]: continue
        lauf = lauf_jobs[rid][1]
        if lauf.get("event") == "push":
            # Push nur auf den Standard-Branch und nur, solange der Commit dort noch HEAD ist
            rinfo = api("/repos/%s/%s" % (ORG, repo), tok)
            zweig = lauf.get("head_branch") or ""
            if zweig != rinfo.get("default_branch"):
                zeilen.append("Ausgleich: %s Lauf %s push auf %s (nicht Standard-Branch) -> bleibt" % (repo, rid, zweig))
                az["erledigt"][str(rid)] = now   # wird nie mehr passend: nicht wieder pruefen
                continue
            head = api("/repos/%s/%s/commits/%s" % (ORG, repo, zweig), tok).get("sha")
            if not head or head != lauf.get("head_sha"):
                zeilen.append("Ausgleich: %s Lauf %s nicht mehr HEAD von %s -> bleibt" % (repo, rid, zweig))
                az["erledigt"][str(rid)] = now   # wird nie mehr passend: nicht wieder pruefen
                continue
        # unmittelbar vorher nochmals: laeuft inzwischen ein Job, nicht anfassen
        frisch = api("/repos/%s/%s/actions/runs/%s/jobs?filter=latest&per_page=100" % (ORG, repo, rid), tok)["jobs"]
        if any(j["status"] == "in_progress" for j in frisch):
            zeilen.append("Ausgleich: %s Lauf %s inzwischen gestartet -> bleibt" % (repo, rid)); continue
        taten[ziel] += 1
        zeilen.append("Ausgleich: %s Lauf %s (%s wartet %d s auf %s, %s) -> abbrechen und neu starten" % (
            repo, rid, job, alter, art, grund))
        if TROCKEN: continue
        post_leer("/repos/%s/%s/actions/runs/%s/cancel" % (ORG, repo, rid), tok)
        az["erledigt"][str(rid)] = now
        # Abbruch dauert Sekunden: gleich neu starten, sonst im naechsten Lauf
        if neu_starten(tok, repo, rid, 20):
            zeilen.append("Ausgleich: %s Lauf %s neu gestartet" % (repo, rid))
        else:
            az["offen"][str(rid)] = {"repo": repo, "zeit": now}
    return zeilen

# ── Release-Warteschlange ──
def b64dec(t): return base64.b64decode(t).decode("utf-8", "replace")

def tag_da(tok, repo, tag):
    d = api("/repos/%s/%s/git/matching-refs/tags/%s" % (ORG, repo, tag), tok, etag=True)
    return any(x["ref"] == "refs/tags/" + tag for x in d)

def release_schritt(tok, zustand, frei_eigene, laeuft_runner_voll):
    """Fuehrt die Warteschlange. Gibt den Bericht fuer das NOC zurueck (oder None)."""
    rel = zustand.setdefault("_rel", {"apps": {}, "laeuft": {}, "uebersprungen": {}, "letzte": None, "repos": [], "repos_zeit": 0, "pruef_zeit": 0})
    aktiv = E["RELEASE_QUEUE"] == "1"
    # 1. Flutter-App-Repos (Aufrufer von basis app.yml), stuendlich neu bestimmen.
    # Nur echte Aufrufer: eine nicht auskommentierte uses:-Zeile. rosenweg-basis selbst
    # nennt den Aufruf nur im Kommentar und hat kein workflow_dispatch mit veroeffentlichen
    # (07.12.2026: stand faelschlich in der Reihe, Start 422, alle Releases seit 06.12. blockiert).
    aufrufer = re.compile(r"^[ \t-]*uses:[ \t]*Rosenweg/rosenweg-basis/\.github/workflows/app\.yml@", re.M)
    if now - rel["repos_zeit"] > 3600 or not rel["repos"] or rel.get("repos_regel") != 3:
        liste, ordner = [], {}
        for repo in repos:
            if repo == "rosenweg-basis": continue
            try:
                d = api("/repos/%s/%s/contents/.github/workflows/%s" % (ORG, repo, E["RELEASE_WORKFLOW"]), tok, etag=True)
                inhalt = b64dec(d.get("content", ""))
                if aufrufer.search(inhalt):
                    liste.append(repo)
                    # App in einem Unterordner (with: ordner: app, z. B. rosenweg-passwort):
                    # dort liegt die pubspec.yaml mit der Version (21.12.2026)
                    m = re.search(r"^[ \t]*ordner:[ \t]*['\"]?([A-Za-z0-9_./-]+?)['\"]?[ \t]*(?:#.*)?$", inhalt, re.M)
                    if m and m.group(1).strip("/") not in ("", "."): ordner[repo] = m.group(1).strip("/")
            except RuntimeError:
                pass   # 404: kein solcher Workflow
        rel["repos"], rel["ordner"], rel["repos_zeit"], rel["repos_regel"] = liste, ordner, now, 3
        # Was nicht (mehr) in der Reihe steht, wartet auch nicht mehr
        for r in [r for r in rel["apps"] if r not in liste]:
            del rel["apps"][r]
    # 2. Faellige Versionen (alle RELEASE_PRUEF_S): pubspec-Version ohne Tag
    if now - rel["pruef_zeit"] >= int(E["RELEASE_PRUEF_S"]):
        rel["pruef_zeit"] = now
        for repo in rel["repos"]:
            try:
                pfad = (rel.get("ordner", {}).get(repo, "") + "/pubspec.yaml").lstrip("/")
                f = api("/repos/%s/%s/contents/%s?ref=%s" % (ORG, repo, pfad, E["RELEASE_BRANCH"]), tok, etag=True)
                m = re.search(r"^version:\s*([0-9]+\.[0-9]+\.[0-9]+)", b64dec(f["content"]), re.M)
                if not m: continue
                tag = "v" + m.group(1)
                if tag_da(tok, repo, tag):
                    rel["apps"].pop(repo, None); continue
                c = api("/repos/%s/%s/commits?path=%s&sha=%s&per_page=1" % (ORG, repo, pfad, E["RELEASE_BRANCH"]), tok, etag=True)
                seit = c[0]["commit"]["committer"]["date"] if c else time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
                rel["apps"][repo] = {"tag": tag, "seit": seit}
            except RuntimeError as e:
                log("Release-Pruefung %s: %s" % (repo, e), err=False)
    # 3. Laufende Releases beobachten
    for repo, l in list(rel["laeuft"].items()):
        try:
            d = api("/repos/%s/%s/actions/workflows/%s/runs?event=workflow_dispatch&per_page=5" % (ORG, repo, E["RELEASE_WORKFLOW"]), tok)
            seit_t = iso(l["seit"])
            lauf = next((x for x in d["workflow_runs"] if x["id"] == l.get("run_id")), None) or \
                   next((x for x in d["workflow_runs"] if iso(x["created_at"]) >= seit_t - 30), None)
            if lauf: l["run_id"], l["url"] = lauf["id"], lauf["html_url"]
            if lauf and lauf["status"] == "completed":
                ok = tag_da(tok, repo, l["tag"])
                if ok:
                    rel["letzte"] = {"repo": repo, "tag": l["tag"], "ergebnis": "fertig", "seit": l["seit"]}
                    log("Release fertig: %s %s" % (repo, l["tag"]))
                    del rel["laeuft"][repo]
                elif lauf.get("conclusion") == "success":
                    # Lauf gruen, aber kein Tag: seit dem letzten Release hat sich keine Plattform geaendert
                    # (nur Version/Doku, app.yml baut nichts und legt kein Release an). Kein Fehler, kein
                    # zweiter Versuch, nicht wieder einreihen (Schluessel Repo+Tag; neue Version = neuer Schluessel).
                    rel.setdefault("leer", {})["%s %s" % (repo, l["tag"])] = {"repo": repo, "tag": l["tag"], "seit": l["seit"], "url": l.get("url")}
                    rel["letzte"] = {"repo": repo, "tag": l["tag"], "ergebnis": "ohne Aenderung (kein Release)", "seit": l["seit"]}
                    log("Release %s %s: nichts geaendert seit dem letzten Release, kein Release angelegt" % (repo, l["tag"]))
                    del rel["laeuft"][repo]
                elif l.get("versuche", 0) < 1 and not TROCKEN:
                    log("Release %s %s fehlgeschlagen -> ein neuer Versuch" % (repo, l["tag"]))
                    release_starten(tok, repo, l["tag"], rel, versuche=1)
                else:
                    rel["uebersprungen"]["%s %s" % (repo, l["tag"])] = {"repo": repo, "tag": l["tag"], "seit": l["seit"], "url": l.get("url")}
                    rel["letzte"] = {"repo": repo, "tag": l["tag"], "ergebnis": "fehlgeschlagen", "seit": l["seit"]}
                    log("Release %s %s uebersprungen (zweimal fehlgeschlagen)" % (repo, l["tag"]), err=True)
                    del rel["laeuft"][repo]
            elif not lauf and now - iso(l["seit"]) > 900:
                # nach 15 Minuten kein Lauf zu sehen: Start ist ins Leere gegangen
                log("Release %s %s: kein Lauf gefunden -> zurueck in die Warteschlange" % (repo, l["tag"]), err=True)
                del rel["laeuft"][repo]
        except RuntimeError as e:
            log("Release-Lauf %s: %s" % (repo, e))
    # 4. Naechstes starten, nach Merge-Zeit
    wartend = sorted(((v["seit"], r, v["tag"]) for r, v in rel["apps"].items()
                      if r not in rel["laeuft"] and "%s %s" % (r, v["tag"]) not in rel["uebersprungen"]
                      and "%s %s" % (r, v["tag"]) not in rel.get("leer", {})))
    # 5 macOS-Plaetze je Organisation, ein Release belegt 2 (macOS + iOS): ein weiteres nur,
    # wenn noch 2 frei sind. Linux, Android und Windows haben keine eigene Grenze.
    parallel = int(E["RELEASE_PARALLEL_MAX"]) if mac_laeuft[0] <= 3 else max(1, len(rel["laeuft"]))
    hinweis = None
    if aktiv:
        while wartend and len(rel["laeuft"]) < parallel:
            seit, repo, tag = wartend.pop(0)
            if TROCKEN:
                log("Release wuerde starten: %s %s (faellig seit %s)" % (repo, tag, seit)); break
            code = release_starten(tok, repo, tag, rel)
            if code is True: continue
            if code in (404, 422):
                # Workflow kennt kein workflow_dispatch/veroeffentlichen: nur diese App ueberspringen,
                # die Reihe geht weiter (sonst haelt eine App alle anderen auf)
                rel["uebersprungen"]["%s %s" % (repo, tag)] = {"repo": repo, "tag": tag, "seit": seit, "url": None,
                                                              "grund": "Start HTTP %s" % code}
                log("Release %s %s uebersprungen: Start HTTP %s (workflow_dispatch mit veroeffentlichen?)" % (repo, tag, code), err=True)
                continue
            hinweis = "Start nicht moeglich (Berechtigung Actions: Write der GitHub-App?)"; break
    else:
        hinweis = "Warteschlange ausgeschaltet (RELEASE_QUEUE=0): Releases starten wie bisher beim Merge"
    return {"aktiv": aktiv, "parallel_max": parallel, "hinweis": hinweis,
            "laeuft": [{"repo": r, "tag": l["tag"], "seit": l["seit"], "versuche": l.get("versuche", 0), "url": l.get("url")} for r, l in rel["laeuft"].items()],
            "wartend": [{"repo": r, "tag": t, "seit": s_} for s_, r, t in wartend][:20],
            "uebersprungen": list(rel["uebersprungen"].values())[-10:],
            "letzte": rel["letzte"]}

def release_starten(tok, repo, tag, rel, versuche=0):
    """workflow_dispatch mit veroeffentlichen=true am Zweig main. True, sonst der HTTP-Code (oder False)."""
    daten = json.dumps({"ref": E["RELEASE_BRANCH"], "inputs": {"veroeffentlichen": "true"}}).encode()
    r = urllib.request.Request("https://api.github.com/repos/%s/%s/actions/workflows/%s/dispatches" % (ORG, repo, E["RELEASE_WORKFLOW"]),
        data=daten, method="POST", headers={"Authorization": "Bearer " + tok, "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "rw-runner-waechter", "Content-Type": "application/json"})
    calls["gesamt"] += 1
    try:
        urllib.request.urlopen(r, timeout=30).read()
    except urllib.error.HTTPError as e:
        log("Release-Start %s %s: HTTP %s" % (repo, tag, e.code), err=True)
        return e.code
    except urllib.error.URLError as e:
        log("Release-Start %s %s: %s" % (repo, tag, e.reason), err=True)
        return False
    rel["laeuft"][repo] = {"tag": tag, "seit": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time())), "versuche": versuche, "run_id": None}
    schalten("Release gestartet: %s %s%s" % (repo, tag, " (zweiter Versuch)" if versuche else ""))
    return True

if E["MODUS"] == "ausgleich":
    # Freimeldung (API, Webhook workflow_job completed): nur die genannten Kandidaten pruefen,
    # wenige Aufrufe (Runner-Liste, je Kandidat Lauf + Jobs). Schutzregeln wie im vollen Lauf.
    try:
        fm = json.loads(E["FREIMELDUNG"] or "{}")
        tok = app_token()
        api_runner = {r["name"]: r for r in seiten("/orgs/%s/actions/runners" % ORG, tok, "runners")}
        for r in runner:
            info = api_runner.get(r["name"], {})
            r["online"] = info.get("status") == "online"
            r["busy"] = bool(info.get("busy")) and r["online"]
        for k in (fm.get("kandidaten") or [])[:3]:
            repo, rid = str(k.get("repo", "")), int(k.get("run_id") or 0)
            if not re.match(r"^[A-Za-z0-9._-]{1,100}$", repo) or rid <= 0: continue
            lauf = api("/repos/%s/%s/actions/runs/%d" % (ORG, repo, rid), tok)
            jobs = api("/repos/%s/%s/actions/runs/%d/jobs?filter=latest&per_page=100" % (ORG, repo, rid), tok)["jobs"]
            lauf_jobs[rid] = (repo, lauf, jobs)
        gh_belegt = None
        try:
            with urllib.request.urlopen(E["BERICHT_BASE"].rstrip("/") + "/api/github/actions-stand", timeout=10) as f:
                gh_belegt = (json.load(f).get("gh") or {}).get("belegt")
        except Exception as e:
            log("Freimeldung: Stand der API nicht lesbar (%s), Belegung im Log fehlt" % e)
        zeilen = ausgleich(tok, api_runner, runner, {"gh_platz": bool(fm.get("gh_platz")), "gh_belegt": gh_belegt})
        log("Freimeldung %s: %d Kandidat(en)%s" % (fm.get("seite", "?"), len(lauf_jobs), "; " + "; ".join(zeilen) if zeilen else ", nichts zu tun"))
        sys.exit(0)
    except SystemExit: raise
    except Exception as e:
        log("Freimeldung: %s" % e, err=True)
        sys.exit(1)

try:
    tok = app_token()
    api_runner = {r["name"]: r for r in seiten("/orgs/%s/actions/runners" % ORG, tok, "runners")}
    try: zustand = json.load(open(E["STATE"]))
    except Exception: zustand = {}
    # Stand aus dem Webhook (API); veraltet, nicht lesbar oder Abgleich faellig -> volle Abfrage
    live_stand = None
    if E["BERICHT_BASE"]:
        try:
            with urllib.request.urlopen(E["BERICHT_BASE"].rstrip("/") + "/api/github/actions-stand", timeout=10) as f:
                live_stand = json.load(f)
        except Exception as e:
            log("Stand der API nicht lesbar: %s" % e)
    abgleich_faellig = now - zustand.get("_abgleich", 0) >= int(E["ABGLEICH_MIN"]) * 60
    voll_abfragen = abgleich_faellig or not (live_stand and live_stand.get("gueltig"))
    repos, aktive, n = [], set(), 1
    while voll_abfragen:
        d = api("/orgs/%s/repos?per_page=100&page=%d" % (ORG, n), tok)
        repos += [x["name"] for x in d if not x.get("archived")]
        aktive |= {x["name"] for x in d if not x.get("archived") and x.get("pushed_at")
                   and now - iso(x["pushed_at"]) < int(E["AKTIV_TAGE"]) * 86400}
        if len(d) < 100: break
        n += 1

    dauern = zustand.setdefault("_dauern", {})
    for pfad, (et, daten) in (zustand.get("_etags") or {}).items(): etags[pfad] = (et, daten)

    jobs_bericht, jobs_gelesen = None, None
    if voll_abfragen:
        jobs_gelesen = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        laeufe = laeufe_lesen(tok, repos, aktive)
        laufend, wartend_liste = jobs_lesen(tok, laeufe, dauern)
        eigen_laeufe = set(laeufe_eigen)
        warteschlange = sorted(wartend_eigen, key=lambda w: -(w.get("wartezeit_s") or 0))[:15]
        try:
            letzte_jobs = letzte_pflegen(tok, zustand, laufend)
        except Exception as e:
            log("letzte Jobs: %s" % e, err=True); letzte_jobs = []
        offen = sorted(lauf_zaehler.values(), key=lambda z: -(z["alter_s"] or 0))[:200]
        wartend = len(wartend_liste)
        wartezeiten = [w.get("wartezeit_s") or 0 for w in wartend_liste]
        # Abgleich fuer die API: alle offenen Jobs der gelesenen Laeufe
        jobs_bericht = [{"id": j["id"], "run_id": lauf["id"], "repo": repo, "privat": bool((lauf.get("repository") or {}).get("private", True)),
                         "workflow": lauf.get("name", ""), "name": j.get("name", ""), "branch": lauf.get("head_branch", ""),
                         "status": j["status"], "labels": j.get("labels", []), "runner": j.get("runner_name") or "",
                         "url": j.get("html_url"), "erstellt": j.get("created_at"), "seit": j.get("started_at")}
                        for repo, lauf, jobs in lauf_jobs.values() for j in jobs if j["status"] in ("queued", "in_progress")]
        if live_stand is not None or abgleich_faellig: zustand["_abgleich"] = now
        log("Abgleich: volle Abfrage (%s)" % ("faellig" if abgleich_faellig else "Stand der API veraltet/nicht lesbar"))
    else:
        # Stand aus dem Webhook: wartende Linux-Jobs fuer die Kaskade, Stau, macOS fuer die Releases
        laeufe, laufend, eigen_laeufe, warteschlange, letzte_jobs, offen = [], {}, set(), [], [], []
        el = live_stand.get("eigen_linux") or {}
        wartend = int(el.get("wartend") or 0)
        wartezeiten = [int(x) for x in (el.get("wartezeiten_s") or [])]
        mac_laeuft[0] = int((live_stand.get("gh") or {}).get("mac_laufend") or 0)
    stau = {"wartend": wartend, "lange": sum(1 for w in wartezeiten if w > int(E["STAU_S"])),
            "aeltester_s": max(wartezeiten, default=0)}

    for r in runner:
        a = ctl(r, "is-active", r["unit"])
        r["aktiv"] = a.stdout.strip() == "active"
        info = api_runner.get(r["name"], {})
        r["online"] = info.get("status") == "online"
        r["busy"] = bool(info.get("busy")) and r["online"]
        z = zustand.setdefault(r["name"], {"aktiv_seit": now, "zuletzt_busy": now})
        if r["busy"] or not r["aktiv"]:
            z["zuletzt_busy"] = now
        if not r["aktiv"]: z["aktiv_seit"] = now
        # Tot: Dienst laeuft, GitHub sieht ihn aber nicht (z.B. CT read-only, Listener stuerzt ab)
        if r["aktiv"] and not r["online"]:
            z.setdefault("offline_seit", now)
        else:
            z.pop("offline_seit", None)
        r["tot"] = r["aktiv"] and now - z.get("offline_seit", now) >= int(E["TOT_MIN"]) * 60

    stoerungen = []
    for r in runner:
        if not r["tot"]: continue
        z = zustand[r["name"]]
        minuten = (now - z["offline_seit"]) // 60
        stoerungen.append("%s seit %d Min offline, Dienst laeuft" % (r["name"], minuten))
        if now - z.get("neustart", 0) >= int(E["TOT_MIN"]) * 60:
            z["neustart"] = now
            log("%s ist tot (seit %d Min offline bei GitHub, Dienst aktiv) -> Neustart" % (r["name"], minuten), err=True)
            if not TROCKEN: ctl(r, "restart", r["unit"])

    log("Zustand: wartend=%d; %s" % (wartend, ", ".join(
        "%s=%s" % (r["name"][-1], "busy" if r["busy"] else ("tot" if r["tot"] else ("idle" if r["aktiv"] else "aus"))) for r in runner)))

    letzter = zustand.get("_letzter")
    def schalten(text):
        global letzter
        letzter = {"zeit": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "text": text}
        zustand["_letzter"] = letzter
        log(text)

    # Runner 1 immer an
    r1 = runner[0]
    if not r1["aktiv"]:
        schalten("Runner 1 ist aus -> starte %s" % r1["name"])
        if not TROCKEN: ctl(r1, "start", r1["unit"])
    else:
        # ── Zuschalten: niedrigster ausgeschalteter, alle Vorgaenger an und busy ──
        ziel = next((i for i, r in enumerate(runner) if not r["aktiv"]), None)
        if ziel is not None and wartend > 0 and all(r["aktiv"] and (r["busy"] or r["tot"]) for r in runner[:ziel]):
            r = runner[ziel]
            last = knoten_last(r["ip"])
            io = knoten_io_druck(r["ip"])
            if last >= LAST_MAX:
                log("Zuschalten %s verzichtet: Last %s %.1f >= %.1f" % (r["name"], r["ip"], last, LAST_MAX))
            elif io is not None and io >= float(E["IO_MAX"]):
                log("Zuschalten %s verzichtet: IO-Druck %s %.1f %% >= %s %%" % (r["name"], r["ip"], io, E["IO_MAX"]))
            else:
                schalten("Zuschalten %s (Vorgaenger busy%s, %d Job(s) warten, Last %.1f)" % (
                    r["name"], " oder tot" if any(x["tot"] for x in runner[:ziel]) else "", wartend, last))
                if not TROCKEN:
                    p = ctl(r, "start", r["unit"])
                    if p.returncode: raise RuntimeError("Start %s: %s" % (r["name"], p.stderr.strip()))
                    zustand[r["name"]] = {"aktiv_seit": now, "zuletzt_busy": now}
                    r["aktiv"] = True
        else:
            # ── Abschalten: nur der hoechste laufende Runner > 1 ──
            hoch = max((i for i, r in enumerate(runner) if r["aktiv"]), default=0)
            if hoch > 0:
                r = runner[hoch]; z = zustand[r["name"]]
                leer = now - max(z["zuletzt_busy"], z["aktiv_seit"])
                if r["busy"] or wartend > 0:
                    pass
                elif leer < IDLE_S:
                    log("%s idle seit %d Min, Frist %d Min" % (r["name"], leer // 60, IDLE_S // 60))
                else:
                    # unmittelbar vor dem Stoppen busy nochmals pruefen
                    neu = api("/orgs/%s/actions/runners" % ORG, tok)["runners"]
                    if any(x["name"] == r["name"] and x["busy"] for x in neu):
                        log("%s inzwischen busy -> bleibt" % r["name"])
                    else:
                        schalten("Abschalten %s (idle seit %d Min, keine Jobs wartend)" % (r["name"], leer // 60))
                        if not TROCKEN:
                            p = ctl(r, "stop", r["unit"])
                            if p.returncode: raise RuntimeError("Stopp %s: %s" % (r["name"], p.stderr.strip()))
                            r["aktiv"] = False

    # ── Aufraeumen je Runner-CT und Thin-Pool je Knoten (01.12.2026) ──
    aufr = zustand.setdefault("_aufraeumen", {})
    for ck in dict.fromkeys((r["ip"], r["ct"]) for r in runner):
        ip, ct = ck
        im_ct = [r for r in runner if (r["ip"], r["ct"]) == ck]
        platte = ct_platte(ip, ct)
        if platte is None: continue
        schluessel = "%s/%s" % ck
        aufr.setdefault(schluessel, now)   # Wochenfrist ab dem ersten Lauf, nicht sofort alles leeren
        faellig = platte >= int(E["AUFRAEUMEN_AB"]) or now - aufr[schluessel] >= int(E["AUFRAEUMEN_TAGE"]) * 86400
        if faellig and wartend == 0 and not any(r["busy"] for r in im_ct):
            neu = {x["name"]: x for x in api("/orgs/%s/actions/runners" % ORG, tok)["runners"]}
            if any(neu.get(r["name"], {}).get("busy") for r in im_ct):
                log("Aufraeumen CT %s verschoben: inzwischen busy" % ct)
                continue
            an = [r for r in im_ct if r["aktiv"]]
            schalten("Aufraeumen CT %s (Platte %d%%): Arbeitsordner und Build-Caches" % (ct, platte))
            if TROCKEN: continue
            for r in an: ctl(r, "stop", r["unit"])
            try:
                n, nachher, trim = aufraeumen(ip, ct, im_ct, caches=True)
            finally:
                for r in an: ctl(r, "start", r["unit"])
            aufr[schluessel] = now
            log("Aufraeumen CT %s: %d Ordner geleert, Platte jetzt %s%%, fstrim %s" % (ct, n, nachher, trim))
        elif platte >= int(E["NOT_AB"]):
            aus = [r for r in im_ct if not r["aktiv"]]
            stoerungen.append("CT %s Platte %d%%" % (ct, platte))
            if aus and not TROCKEN:
                n, nachher, trim = aufraeumen(ip, ct, aus, caches=False)
                log("Notaufraeumen CT %s (Platte %d%%, Jobs laufen): %d Arbeitsordner gestoppter Runner geleert, jetzt %s%%" % (ct, platte, n, nachher), err=True)
    # ── Waisen-Daemons, Speicherwache, fstrim-Sperre, Gradle-Grenzen (02.12.2026); Fehler hier stoppen den Lauf nicht ──
    for ck in dict.fromkeys((r["ip"], r["ct"]) for r in runner):
        ip, ct = ck
        im_ct = [r for r in runner if (r["ip"], r["ct"]) == ck]
        try:
            n, zeilen = daemons_aufraeumen(ip, ct)
            for z in zeilen:
                if not z.startswith("KEINE"): log("Daemons CT %s: %s" % (ct, z), err=z.startswith(("BEENDEN", "KILL")))
            sp = ct_speicher(ip, ct)
            if sp and sp[1] < 1 << 50 and 100.0 * sp[0] / sp[1] >= float(E["MEM_MAX"]):
                stoerungen.append("CT %s Speicher %.0f%% (%.1f von %.1f GB) trotz Waisen-Bereinigung (%d beendet)" % (
                    ct, 100.0 * sp[0] / sp[1], sp[0] / 2**30, sp[1] / 2**30, n))
            fstrim_sperre(ip, ct, zustand)
            gz = zustand.setdefault("_gradle", {})
            if now - gz.get("%s/%s" % ck, 0) >= int(E["GRADLE_PRUEF_MIN"]) * 60:
                gz["%s/%s" % ck] = now
                gradle_grenzen(ip, ct, im_ct)
        except Exception as e:
            log("Wache CT %s: %s" % (ct, e), err=True)
    # Windows-Runner: alle WIN_AUFR_MIN Minuten, nur wenn die API ihn nicht busy meldet (03.12.2026)
    try:
        wz = zustand.setdefault("_win", {})
        win_busy = any(inf.get("busy") for inf in api_runner.values()
                       if "rosenweg-windows" in [l["name"] for l in inf.get("labels", [])])
        if not TROCKEN and not win_busy and now - wz.get("zuletzt", 0) >= int(E["WIN_AUFR_MIN"]) * 60:
            wz["zuletzt"] = now
            for z in win_aufraeumen(E["WIN_VM"]):
                if z != "BUSY": log("win-runner aufgeraeumt: %s" % z)
    except Exception as e:
        log("win-runner aufraeumen: %s" % e, err=True)
    # fstrim je Runner-CT hoechstens alle FSTRIM_MIN Minuten (01.12.2026): laeuft im Betrieb,
    # loescht nichts, gibt geloeschte Bloecke an den Thin-Pool zurueck (am 01.12. 17 GB auf pve2).
    for ip, ct in dict.fromkeys((r["ip"], r["ct"]) for r in runner):
        k = "%s/%s" % (ip, ct)
        tz = zustand.setdefault("_fstrim", {})
        if now - tz.get(k, 0) >= int(E["FSTRIM_MIN"]) * 60:
            tz[k] = now
            if not TROCKEN:
                log("fstrim CT %s: %s" % (ct, fstrim_ct(ip, ct)))
    for ip in dict.fromkeys(r["ip"] for r in runner):
        pz = pool_prozent(ip)
        if pz is not None and pz >= float(E["POOL_MAX"]):
            stoerungen.append("Thin-Pool %s/%s auf %s bei %.1f%%" % (E["POOL_VG"], E["POOL_LV"], ip, pz))

    release = None
    try:
        voll = all(r["aktiv"] and r["busy"] for r in runner)
        release = release_schritt(tok, zustand, not voll, voll)
    except Exception as e:
        log("Release-Warteschlange: %s" % e, err=True)

    try:
        for z in ausgleich(tok, api_runner, runner): log(z)
    except Exception as e:
        log("Ausgleich: %s" % e, err=True)

    zustand["_etags"] = {p: [et, d] for p, (et, d) in etags.items()}
    if not TROCKEN:
        tmp = E["STATE"] + ".tmp"
        json.dump(zustand, open(tmp, "w")); os.replace(tmp, E["STATE"])

    # ── Bericht ans NOC: dreimal je Lauf, dazwischen frische Messung ──
    vorher = {}
    for i in range(int(E["MESSUNGEN"]) if voll_abfragen else 1):
        if i:
            time.sleep(int(E["MESS_S"]))
            # nur Jobs der laufenden Laeufe und der Laeufe mit offenen Jobs auf eigenen Runnern neu
            # (deren Lauf steht oft auf "queued"), Laufliste bleibt vom Anfang des Laufs. Fehlt einem
            # busy Runner der Job (Lauf erst nach dem Anfang angelegt), bleibt der vorige stehen.
            neu, _ = jobs_lesen(tok, [x for x in laeufe if x[1]["status"] == "in_progress" or x[1]["id"] in eigen_laeufe], dauern)
            eigen_laeufe |= laeufe_eigen
            laufend = {**laufend, **neu}
            api_runner = {r["name"]: r for r in seiten("/orgs/%s/actions/runners" % ORG, tok, "runners")}
        cts = {}
        eintraege = []
        for r in runner:
            ck = (r["ip"], r["ct"])
            if ck not in cts:
                cts[ck] = messen_ct(r["ip"], r["ct"], [x["unit"] for x in runner if (x["ip"], x["ct"]) == ck])
            m = cts[ck]
            ram_dienst, cpu_dienst = None, None
            if r["unit"] in m["dienste"]:
                ram_dienst, usec = m["dienste"][r["unit"]]
                alt = vorher.get(r["unit"])
                if alt and usec is not None and alt[1] is not None and time.time() > alt[0]:
                    cpu_dienst = round(100 * (usec - alt[1]) / 1e6 / (time.time() - alt[0]), 1)
                vorher[r["unit"]] = (time.time(), usec)
            info = api_runner.get(r["name"], {})
            on, bz = info.get("status") == "online", bool(info.get("busy")) and info.get("status") == "online"
            eintraege.append({"name": r["name"], "art": "linux", "knoten": "pve2" if r["ip"] == E["LOKAL_IP"] else "pve3",
                              "ct": r["ct"], "online": on, "busy": bz, "dienst_aktiv": r["aktiv"],
                              "soll_an": r["aktiv"] or r is runner[0],
                              "job": laufend.get(r["name"]) if bz else None,
                              "dienst_cpu_pct": cpu_dienst, "dienst_ram_b": ram_dienst})
        ctinfo = [{"ct": ck[1], "knoten": "pve2" if ck[0] == E["LOKAL_IP"] else "pve3", "last": m["last"], "kerne": m["kerne"],
                   "ram_gesamt_b": m["ram_gesamt"], "ram_frei_b": m["ram_frei"]} for ck, m in cts.items()]
        for n_, inf in api_runner.items():
            if "rosenweg-windows" in [l["name"] for l in inf.get("labels", [])]:
                vm = messen_vm(E["WIN_VM"])
                on, bz = inf.get("status") == "online", bool(inf.get("busy")) and inf.get("status") == "online"
                eintraege.append({"name": n_, "art": "windows", "knoten": "pve2", "ct": "VM " + E["WIN_VM"], "online": on, "busy": bz,
                                  "dienst_aktiv": True, "soll_an": True, "job": laufend.get(n_) if bz else None,
                                  "vm": vm})
        bericht_senden({"runner": eintraege, "cts": ctinfo, "wartend": wartend, "warteschlange": warteschlange, "letzte_jobs": letzte_jobs,
                        "trocken": TROCKEN, "letzter_schaltvorgang": letzter, "api_aufrufe": dict(calls),
                        "release": release, "stau": stau, "offen": offen,
                        # ohne volle Abfrage: offen/letzte Jobs/Warteschlange behaelt die API (Webhook-Stand)
                        "teil": not voll_abfragen,
                        **({"jobs": jobs_bericht, "jobs_gelesen": jobs_gelesen} if i == 0 and jobs_bericht is not None else {})})
    log("API-Aufrufe in diesem Lauf: %d (davon 304: %d)" % (calls["gesamt"], calls["304"]))
    if stoerungen:
        # Unit failed -> Dienstwacht (WhatsApp Technik); geschaltet und berichtet ist schon
        log("STOERUNG: " + "; ".join(stoerungen), err=True)
        sys.exit(1)
except Exception as e:
    log("FEHLER: %s" % e, err=True)
    try:
        bericht_senden({"runner": [{"name": r["name"], "online": r.get("online", False), "busy": r.get("busy", False),
                                    "dienst_aktiv": r.get("aktiv", False), "soll_an": r.get("aktiv", False)} for r in runner],
                        "fehler": str(e)})
    except Exception: pass
    sys.exit(1)
PY
