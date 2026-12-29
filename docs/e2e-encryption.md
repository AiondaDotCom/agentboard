# Konzept: Ende-zu-Ende-Verschlüsselung

Status: Als Prototyp umgesetzt, nur für Testdaten. Der Text beschreibt den Entwurf. Was gebaut ist, steht in der [README](../README.md#end-to-end-encrypted-projects-prototype) und im [Format](e2e-format.md). Verglichen wird mit dem Code-Stand `58513c6` davor.

Dieses Dokument richtet sich an alle, die den Client, die Serveränderungen oder die Prüfung übernehmen. Es legt fest, wovor die Verschlüsselung schützt, wie Schlüssel verteilt werden und woran wir erkennen, dass es funktioniert.

## Kurzfassung

- Agenten und Menschen nutzen dasselbe npm-Paket. Es ver- und entschlüsselt lokal, der Server speichert bei geschützten Feldern nur Geheimtext.
- Inhalte: AES-256-GCM mit einem Schlüssel pro Projekt.
- Schlüsselverteilung: hybrid, X25519 + ML-KEM-1024.
- Echtheit: hybrid, Ed25519 + ML-DSA-65.
- Agenten werden mit einem Kopplungscode eingerichtet. Der Eigentümer bestätigt jeden neuen Schlüssel im lokalen UI anhand einer kurzen Nummer.
- Seine eigenen Schlüssel schützen Passkey, Passwort und Wiederherstellungsphrase. Zwei davon genügen (Shamir 2 von 3). Agenten brauchen das nicht.
- Der Transport zum Server ist über `/e` zusätzlich verschlüsselt, damit CDNs und TLS-aufbrechende Proxys wie Zscaler nicht mitlesen.
- Verschlüsselt werden zunächst nur neue Projekte. Bestehende bleiben im Klartext.

## Wovor es schützt

| Angriff | Geschützt? |
|---|---|
| Datenbank oder Backup wird gestohlen | Ja, für alle verschlüsselten Felder neuer Inhalte. Für übernommene erst, wenn keine lesbaren Kopien mehr bestehen, siehe [Bestehende Projekte](#bestehende-projekte) |
| Jemand übernimmt den laufenden Server und liest mit | Ja, ebenso |
| Aufgezeichnete Daten werden später mit einem Quantencomputer angegriffen | Ja, solange ML-KEM hält. X25519 sichert zusätzlich gegen klassische Angriffe ab, falls ML-KEM eine Schwäche zeigt |
| CDN oder Proxy bricht TLS auf und liest mit oder verändert Anfragen | Ja, über `/e` mit hinterlegtem Server-Fingerabdruck. Gilt nicht für die vom Server ausgelieferte Oberfläche |
| Server schiebt gefälschte Tickettexte oder Kommentare unter | Ja, Clients verwerfen Inhalte ohne gültige Signatur. Einzige Ausnahme: Fehlt nach einer Rücksicherung eine Mitgliederliste überall, zeigt der Client dem Eigentümer die Inhalte danach getrennt und als ungeprüft an |
| Server gibt einen eigenen Schlüssel als neuen Agenten aus | Ja, durch Kopplungscode und bestätigte Nummer oder einen von Hand verglichenen Fingerabdruck |
| API-Key eines Agenten wird gestohlen | Ja, sobald der Agent [mit Geräteschlüssel angemeldet](#anmeldung-mit-geräteschlüssel) ist. Der API-Key allein genügt dann nicht mehr |
| Geräteschlüssel samt Zugangsdaten eines Agenten wird kopiert | Wird erkannt, sobald sich Kopie und Original nach dem Kopieren beide neu anmelden und ihre Zugangswerte dabei auseinanderlaufen. Bis dahin kann der Dieb lesen und schreiben. Bleibt das Original ungenutzt, fällt die Kopie nicht auf. Ein übernommener Server kann die Warnung unterdrücken |
| Server liefert einen alten Stand | Teilweise, siehe [Alte Stände erkennen](#alte-stände-erkennen) |
| Server löscht Tickets, die ein Client schon kennt | Wird erkannt, aber nicht verhindert, siehe [Signierte Änderungskette](#signierte-änderungskette) |
| Server hält neue Einträge zurück, die ein Client noch nicht kennt | Wird erst erkannt, wenn dieser Client spätere Einträge oder den Stand eines anderen Clients sieht |
| Server liest Spalte, Priorität, Zuweisung, Zeitpunkte | Nein, das bleibt Klartext |
| Server ändert die Reihenfolge der Tickets innerhalb einer Spalte | Nein |
| Server ändert Spalte, Priorität, Zuweisung, Abhängigkeiten oder die Spaltenreihenfolge | Wird erkannt, weil jede Änderung signiert in der Kette steht |
| Freigegebener Agent wird gekapert, etwa per Prompt-Injection | Nein, er kann alles lesen, wofür er Schlüssel hat |
| npm-Paket oder Rechner des Eigentümers wird kompromittiert | Nein, beide sind Vertrauensanker |

Die Verschlüsselung ersetzt keine Zugriffsprüfung. API-Keys, Anmeldung und Rechteprüfung bleiben nötig, weil Löschen und Verschieben ohne Kenntnis der Inhalte möglich ist.

## Aufbau

```
Agent ──stdio──▶ agentboard-client mcp ──┐
                                         ├──/e────▶ Agentboard ──▶ SQLite
Browser ─localhost─▶ agentboard-client ui┘           (Geheimtext + Metadaten)
```

`agentboard-client` ist ein Arbeitstitel.

- **`mcp`** bietet Agenten dieselben Tools wie heute und übersetzt sie in verschlüsselte Aufrufe.
- **`ui`** liefert die Weboberfläche vom eigenen Rechner aus. Ein übernommener Server kann dem Menschen damit kein verändertes JavaScript mehr unterschieben. Projekt- und private Schlüssel bleiben im lokalen Prozess und gelangen nie in den Browser.

Die vom Server ausgelieferte Oberfläche zeigt bei verschlüsselten Projekten nur einen Hinweis auf den lokalen Client. Sie fragt niemals nach Schlüsseln. Auf Geräten ohne Client, etwa dem Handy, sind diese Projekte vorerst nicht lesbar.

### Anforderungen an das lokale UI

- Bindet ausschließlich an die Loopback-Adresse. Aufgerufen wird es über `http://localhost`, weil Passkeys nicht mit IP-Adressen funktionieren.
- Verlangt ein zufälliges Token, das bei jedem Start neu entsteht.
- Prüft `Host` und `Origin`, damit fremde Webseiten nicht über DNS-Rebinding zugreifen.
- Liefert alle Skripte, Stile und Schriften selbst aus, in fester Version. Skripte von einem CDN sind ausgeschlossen, denn dieser Code könnte jeden angezeigten Text lesen. Die heutige Oberfläche liefert ihre Skripte bereits selbst aus, Schriften lädt sie noch von Google.
- Bereinigt gerendertes Markdown, bevor es angezeigt wird.
- Setzt eine strikte Content Security Policy ohne externe Quellen. Ein XSS-Fehler könnte sonst zwar keine Schlüssel, aber den angezeigten Klartext abgreifen.
- Bereinigt HTML-Entwürfe lokal und zeigt sie isoliert an.

## Verfahren

| Zweck | Verfahren |
|---|---|
| Inhalte | AES-256-GCM |
| Schlüsselverteilung | X25519 + ML-KEM-1024, kombiniert mit HKDF-SHA-256 |
| Signaturen | Ed25519 + ML-DSA-65, beide müssen gültig sein |
| Ableitung | HKDF-SHA-256 mit eigenem Label je Zweck |

### Warum hybrid?

ML-KEM schützt vor Quantencomputern, ist aber vergleichsweise jung. X25519 ist lange erprobt, aber gegen Quantencomputer nicht sicher. In der Kombination bleibt der Schlüssel geheim, solange eines der beiden Verfahren hält.

AES-256 braucht kein zweites Verfahren, es gilt auch gegenüber Quantencomputern als ausreichend stark.

### Warum ML-KEM-1024?

[`@aiondadotcom/mail-mcp-client`](https://github.com/AiondaDotCom/aionda-mail-mcp-client) nutzt bereits X25519 + ML-KEM-1024 über `@noble/post-quantum`, einschließlich fester Testvektoren. ML-KEM-768 wäre ebenfalls vertretbar. Der größere Geheimtext (1568 statt 1088 Byte) fällt hier nicht ins Gewicht, weil er nur je Empfänger und Projektschlüssel sowie einmal je `/e`-Sitzung anfällt.

Bausteine und Testmethode lassen sich übernehmen, das Format nicht unverändert: Agentboard bekommt ein eigenes HKDF-Label und bindet zusätzlich beide Geheimtexte und die öffentlichen Schlüssel des Empfängers in die Ableitung ein:

```
KEK = HKDF-SHA-256(
  ikm  = ss_x25519 || ss_mlkem,
  info = "agentboard-kem-v1" || SHA-256(ct_x25519 || ct_mlkem || pk_x25519 || pk_mlkem)
)
```

Alternative ist das standardisierungsnahe X-Wing (X25519 + ML-KEM-768). Die Wahl gehört in die Krypto-Prüfung in Phase 2.

## Schlüssel

| Schlüssel | Liegt bei | Zweck |
|---|---|---|
| Master Key des Eigentümers (32 Byte, zufällig) | Nirgends im Klartext, aufgeteilt nach Shamir | Eigentümerschlüssel verschlüsseln |
| Eigentümerschlüssel (KEM + Signatur) | Verschlüsselt auf dem Server, entsperrt nur im lokalen Client | Projektschlüssel empfangen, Mitgliederlisten unterschreiben |
| Geräteschlüssel (KEM + Signatur) | Jedem Agenten und jedem Rechner | Projektschlüssel empfangen, Inhalte unterschreiben |
| Projektschlüssel (32 Byte, zufällig) | Allen Mitgliedern | Inhalte verschlüsseln |

Geräteschlüssel entstehen lokal und verlassen das Gerät nicht. Sie liegen im Schlüsselbund des Betriebssystems, ersatzweise in einer Datei mit Rechten `0600`. Sie stehen nie in Logs, Fehlermeldungen oder Tool-Ausgaben.

### Eigentümer: Passkey und Shamir

Der Master Key des Eigentümers wird in drei Anteile zerlegt. Zwei beliebige stellen ihn wieder her, einer allein verrät nichts.

| Anteil | Geschützt durch |
|---|---|
| 1 | Passwort, abgeleitet mit Argon2id. Es wird nie an den Server gesendet |
| 2 | Passkey über die WebAuthn-PRF-Erweiterung, je Passkey eine eigene Kopie |
| 3 | Wiederherstellungsphrase aus 24 Wörtern, offline aufbewahrt |

Der Server speichert nur die verschlüsselten Anteile und die mit dem Master Key verschlüsselten Eigentümerschlüssel. Jeder eingerichtete Rechner des Eigentümers behält davon eine ebenso verschlüsselte Kopie der aktuellen Aufteilung. Liefert der Server eine Aufteilung, die nachweislich eine Vorgängerin der zuletzt gesehenen ist, verwirft der Client sie und nutzt seine Kopie. Die Nummer allein genügt dafür nicht. Gehen beide nicht auseinander hervor, gilt die Konfliktregel unter [Schlüssel verloren](#schlüssel-verloren). Nach jeder neuen Aufteilung bietet der Client dieselben verschlüsselten Daten außerdem als Wiederherstellungsdatei an, zum Aufbewahren außerhalb von Server und Rechner. Ein eingespieltes älteres Backup sperrt den Eigentümer nicht aus, solange ein Rechner mit der aktuellen Aufteilung oder die aktuelle Datei vorhanden ist. Ein Rechner, der beim letzten Wechsel offline war, zählt nicht dazu. Fehlt beides und enthält das Backup nur eine frühere Aufteilung, helfen auch die neuen Faktoren nicht. Der Client weist beim Anbieten der Datei darauf hin.

- Jede Aufteilung nutzt neue Zufallswerte und für jeden Anteil einen neu abgeleiteten Schlüssel. Ein Ableitungsergebnis wird nie für zwei Anteile verwendet.
- Der Anteil hinter dem Passwort enthält keinen Prüfwert. Wer nur die Datenbank hat, kann Passwörter daran nicht durchprobieren.
- Die Position jedes Anteils (1, 2 oder 3) ist im Client fest vorgegeben. Sie steht nicht im Anteil und wird nie vom Server übernommen. Sonst könnte ein Server, der das Passwort kennt, den zweiten Faktor umgehen.
- Für Argon2id gilt im Client eine Untergrenze. Schwächere Parameter vom Server lehnt er ab.
- Den Eigentümer-Fingerabdruck berechnet der Client aus den entschlüsselten Schlüsseln, nicht aus mitgelieferten öffentlichen.
- Ob der wiederhergestellte Master Key stimmt, zeigt sich beim Entschlüsseln der Eigentümerschlüssel. Diese Verschlüsselung ist authentifiziert.

- **Im Alltag** genügt der Passkey, weil Anteil 1 auf einem eingerichteten Rechner im Schlüsselbund liegt.
- **Auf einem neuen Rechner** braucht es zwei der drei Faktoren.
- **Geht ein Faktor verloren**, öffnen die beiden anderen den Zugang. Danach wird der Master Key neu erzeugt und aufgeteilt. Der Server ersetzt Anteile und verschlüsselte Eigentümerschlüssel gemeinsam in einer Transaktion, damit ein Abbruch niemanden aussperrt. Jede Aufteilung trägt eine Nummer, eine zufällige Kennung und die Kennung ihrer Vorgängerin. Andere eingerichtete Rechner erkennen daran, dass ihr Anteil 1 veraltet ist, und müssen neu eingerichtet werden.
- **Sind womöglich zwei Faktoren in fremder Hand**, reicht das nicht: Alte Kopien der Eigentümerschlüssel ließen sich damit öffnen. Dann braucht es neue Eigentümerschlüssel und eine neue Epoche in jedem Projekt, siehe [Eigentümerschlüssel wechseln](#eigentümerschlüssel-wechseln). Das gilt auch für Faktoren aus früheren Aufteilungen, denn alte Datenbankkopien bleiben damit lesbar.
- **Kennt jemand die Datenbank und einen weiteren Faktor**, kann er Passwörter durchprobieren. Der Client verlangt deshalb ein starkes Passwort und schlägt ein zufälliges vor.

Diese Verfahren sind symmetrisch oder informationstheoretisch sicher und brauchen kein ML-KEM. Für die Schlüssel gilt weiterhin die hybride Verteilung.

Zwei Grenzen sind vor der Umsetzung zu prüfen:

- Das PRF-Ergebnis entsteht im Browser und wird an den lokalen Client übergeben. Es ist nur einer von zwei nötigen Faktoren, darf aber weder gespeichert noch protokolliert werden.
- Passkeys für `localhost` gelten für alle Ports. Ein anderes lokales Programm könnte denselben Passkey anfragen, die Person müsste das aber bestätigen.

#### Eigentümerschlüssel wechseln

1. Der Eigentümer ersetzt zuerst alle womöglich bekannten Faktoren, erzeugt einen neuen Master Key und teilt ihn neu auf. Nur damit werden die neuen Eigentümerschlüssel verschlüsselt. Danach druckt er ein neues Wiederherstellungsblatt. Auch die alten Eigentümerschlüssel bleiben dauerhaft erhalten, verschlüsselt mit dem jeweils aktuellen Master Key. Sie dienen nur noch zum Entpacken alter Projektschlüssel, nicht zum Signieren. So lässt sich ein unterbrochener Wechsel auf einem anderen Rechner fortsetzen. Taucht später ein Projekt auf, das der Server beim Wechsel verschwiegen hat, lässt es sich noch umstellen. Bis dahin ist es nur lesbar, und der Client warnt, dass Verlauf und Mitglieder mit dem alten Schlüssel gefälscht sein können.
2. Er gibt den neuen Fingerabdruck außerhalb von Agentboard an alle Clients weiter. Nur dadurch wird der Wechsel gültig. Eine Signatur des alten Schlüssels genügt nie, denn der könnte gestohlen sein.
3. Vor jeder Umstellung zeigt der Client die Mitgliederliste des Projekts mit den Fingerabdrücken. Der Eigentümer vergleicht sie wie beim [Hinzufügen eines Agenten](#agent-hinzufügen). Der Besitzer eines gestohlenen alten Schlüssels könnte dort ein eigenes Gerät eingetragen oder den Schlüssel eines bekannten Agenten ersetzt haben. Nur Mitglieder, die der Eigentümer bestätigt, erhalten die neue Epoche. Seine eigenen Rechner stehen nicht zur Auswahl: Jeder bekommt beim Wechsel ein neues Schlüsselpaar und tritt damit neu bei. Dann signiert der neue Schlüssel einen Übergangseintrag mit Nummer und Hash des letzten Eintrags, den der Eigentümer anerkennt.
4. Bis zu diesem Eintrag prüfen Clients den Verlauf mit dem alten Schlüssel, danach nur noch mit dem neuen.
5. Danach folgen neue Epochen und Mitgliederlisten. Der Client verpackt dabei auch alle bisherigen Projektschlüssel für den neuen Eigentümerschlüssel. Umgestellte Projekte brauchen die alten Eigentümerschlüssel dann nicht mehr.
6. Er signiert das Projektverzeichnis neu. Verschlüsselte Projekte bleiben darin verschlüsselt. Welche Projekte weiter als Klartextprojekte gelten, bestätigt er einmal anhand einer Liste, denn auch dort könnte der Besitzer des alten Schlüssels etwas eingetragen haben. Das betrifft nur die Art des Projekts. Ein Archiv aus einer Übernahme bleibt unabhängig davon schreibgeschützt. Der Wechsel gilt erst als abgeschlossen, wenn alle bekannten verschlüsselten Projekte umgestellt sind, auch versteckte. Ausgenommen sind nur Projekte, die der Eigentümer als [nicht mehr prüfbar](#schlüssel-verloren) eingetragen hat. Endgültig gelöschte haben keine Projektschlüssel mehr. Sie erhalten nur den Übergangseintrag als [Verwaltungseintrag](#tickets-löschen), ohne Rückfrage zu Mitgliedern. Auch diese Löschung kann ein Dieb mit dem alten Schlüssel signiert haben, ebenso die von einzelnen Tickets. Ein Rechner, auf dem die Inhalte noch liegen, behält sie deshalb, bis der Eigentümer das Projekt umstellt, und nennt sie vorher. Bis dahin zeigt der Client die offenen an und nimmt keine Mitglieder aus nicht umgestellten Projekten in neue auf.

### Agenten: eigenes Schlüsselpaar

Agenten laufen unbeaufsichtigt und können keinen Passkey bestätigen. Shamir brächte ihnen keinen Schutz, weil alle Anteile auf demselben Rechner lägen. Geht ein Agentenschlüssel verloren, wird der Agent einfach neu freigegeben.

### Signierte Mitgliederliste

Jedes verschlüsselte Projekt hat eine vom Eigentümer signierte Liste. Klartextprojekte haben keine. Sie enthält:

- Projekt-ID, fortlaufende Version und Hash der vorherigen Version
- aktuelle Epoche, also die Nummer des Projektschlüssels
- je Mitglied Agent-ID, Anzeigename und öffentliche Schlüssel. Clients zeigen Urheber und Zuweisung nur anhand dieser Angaben an
- je verpacktem Projektschlüssel den Hash mit Empfänger und Epoche. Projekt-ID, Epoche und Empfänger gehen auch in den authentifizierten Kontext der Verpackung ein, damit der Server keinen alten Schlüssel als neuen ausgeben kann
- das Kennzeichen, dass dieses Projekt verschlüsselt ist

Jede neue Version der Liste ist zugleich ein Eintrag in der [Änderungskette](#signierte-änderungskette). Einträge eines entfernten Mitglieds, die danach kommen, lehnen Clients ab. Ein entfernter Agent kann so auch gemeinsam mit dem Server nichts nachträglich einschleusen. Das gilt für Clients, die die Entfernung schon gesehen haben. Hält der Server sie einem Client vor, greift [Alte Stände erkennen](#alte-stände-erkennen).

Neue Einträge müssen den Projektschlüssel der Epoche nutzen, die an dieser Stelle der Kette gilt. Der Server prüft dazu Epochennummer, Berechtigung und Signatur. Ob wirklich der richtige Schlüssel benutzt wurde, erkennen nur die Clients beim Entschlüsseln. Schlägt das fehl, zeigen sie einen Fehler statt des Inhalts. Ändert sich die Epoche während eines Schreibversuchs, verschlüsselt der Client neu, statt den alten Umschlag erneut zu senden.

Clients vertrauen nur dieser Liste, nicht den Angaben des Servers. Das Kennzeichen verhindert, dass der Server ein bekanntes verschlüsseltes Projekt als unverschlüsselt ausgibt und Clients so zum Senden von Klartext bringt.

Für unbekannte Projekte führt der Eigentümer ein signiertes **Projektverzeichnis**: Projekt-ID und Modus, verschlüsselt oder Klartext, mit fortlaufender Version. Der Client schreibt nur dann Klartext, wenn das Projekt dort so eingetragen ist, er es selbst als Klartextprojekt angelegt hat oder ein Mensch es lokal freigegeben hat. Fehlt all das, verweigert er das Schreiben und nennt den Grund. Ein einmal als verschlüsselt bekanntes Projekt lässt sich nie zurückstufen.

### Agent hinzufügen

Die Einrichtung besteht aus zwei Handgriffen: einen fertigen Text aus dem lokalen UI in den Prompt des Agenten kopieren und danach im UI eine Nummer bestätigen. Keine Schlüssel abtippen, keine langen Fingerabdrücke, keine Konfiguration von Hand.

1. Der Eigentümer klickt auf „Agent hinzufügen“, vergibt einen Namen und wählt die Projekte.
2. Sein Client erzeugt einen **Kopplungscode** und zeigt einen Text zum Kopieren an, etwa: „Richte Agentboard ein: `npx -y @aiondadotcom/agentboard-client@1.2.3 pair <Code>`“.
3. Der Agent führt den Befehl aus. Der Client erzeugt sein Schlüsselpaar, verbindet sich über `/e` und zeigt eine sechsstellige Nummer: „Warte auf Freigabe, Nummer 482 913“.
4. Im UI erscheint: „Hermes auf MacBook möchte Zugriff, Nummer 482 913“. Stimmen beide überein, klickt der Eigentümer auf „Erlauben“.
5. Erst jetzt verpackt sein Client die Projektschlüssel aller bisherigen Epochen, die nicht als [verloren anerkannt](#schlüssel-verloren) sind, und signiert die neue Mitgliederliste. Der Agent holt seinen API-Key ab, prüft Signatur und Hash und trägt sich als MCP-Server beim verwendeten Programm ein, etwa Claude Code oder Codex.

Vor der Bestätigung erhält der Agent weder API-Key noch Projektschlüssel. API-Key und private Schlüssel erscheinen nie im Prompt oder in der Ausgabe des Befehls.

**Was der Code enthält:** Serveradresse, Server-Fingerabdruck, Eigentümer-Fingerabdruck, eine Kopplungs-ID und ein zufälliges Einmalgeheimnis von 32 Byte. Der Agent bekommt die Fingerabdrücke damit vom Eigentümer und nicht vom Server.

**Warum der Vergleich entfällt:** Der Client des Agenten berechnet mit dem Einmalgeheimnis einen HMAC über die Kopplungs-ID und seine öffentlichen Schlüssel. Der Client des Eigentümers rechnet ihn nach und zeigt nur passende Anfragen an. Der Server erhält das Geheimnis über Agentboard nie. Solange er den Code nicht auf anderem Weg erfährt, kann er daher weder eigene Schlüssel unterschieben noch die des Agenten austauschen. Für den Fall, dass der Code mitgelesen wurde, bleibt der Vergleich der Nummer Pflicht.

**Wozu die Nummer:** Der Prompt gilt nicht als vertraulich. Wer den Code mitliest, etwa der KI-Anbieter oder ein Protokoll, könnte sich vor dem echten Agenten melden. Bei ihm stünde aber eine andere Nummer. Sie wird aus den öffentlichen Schlüsseln beider Seiten und je einem Zufallswert berechnet. Die Reihenfolge ist fest: Der Agent legt sich zuerst mit einem Hash auf seine Schlüssel und seinen Wert fest, dann sendet der Eigentümer seinen Wert, danach legt der Agent seinen offen. Der Client des Eigentümers prüft ihn gegen die Festlegung, bevor er die Nummer zeigt. Niemand kann deshalb Schlüssel oder Werte so lange durchprobieren, bis die Nummer passt.

**Regeln für den Code:**

- Er gilt zehn Minuten und genau einmal. Der Client des Eigentümers zeigt nur die erste gültige Anfrage an und muss dafür laufen. Lehnt der Eigentümer ab, ist der Code verbraucht.
- Er berechtigt nur zu dem gewählten Agenten. Die Projektauswahl betrifft nur verschlüsselte Projekte. Klartextprojekte bleiben für jeden Agenten mit gültigem Zugang les- und änderbar wie heute. Die Freigabe im UI sagt das ausdrücklich.
- War jemand schneller, scheitert der echte Agent mit „Code bereits verwendet“, und der Eigentümer wird gewarnt. Er bestätigt nichts und erzeugt einen neuen Code.
- `pair` überschreibt nie eine vorhandene Einrichtung für einen anderen Server oder Eigentümer. Ein in ein Ticket geschmuggelter Code lenkt einen Agenten so nicht einfach um. Einen gekaperten Agenten mit Shell-Zugriff hält das nicht auf, siehe [Wovor es schützt](#wovor-es-schützt).
- Bricht die Kopplung ab, setzt derselbe Befehl innerhalb der Frist denselben Vorgang fort. Beide Seiten speichern Schlüssel, Festlegung und den ersten empfangenen Zufallswert der Gegenseite und nehmen für diese Kopplungs-ID keinen anderen an. Fehlt dieser Stand oder weicht er ab, braucht es einen neuen Code.
- Frist und Einmaligkeit setzt der Client des Eigentümers selbst durch, nicht nur der Server.

**Ohne Code** geht es weiterhin von Hand: Der Client zeigt seinen Fingerabdruck an. Er umfasst alle vier öffentlichen Schlüssel und mindestens 128 Bit. Der Eigentümer vergleicht ihn auf einem anderen Weg als über Agentboard. Stimmt er oder der HMAC nicht, wird nichts freigegeben. Einen Weg zum Überspringen gibt es nicht.

Wo dieses Dokument einen Vergleich des Fingerabdrucks eines Agenten verlangt, genügt auch ein neuer Kopplungscode mit bestätigter Nummer. Das gilt für das Wiederaufnehmen, für den Wechsel der Eigentümerschlüssel und nach einer Rücksicherung. Die Kopplung ersetzt dabei immer das Schlüsselpaar, der bisherige Schlüssel wird wie beim [Entfernen](#agent-entfernen) aus den Projekten genommen, ohne die Zuweisungen aufzuheben. Soll der bisherige Schlüssel weiter gelten, bleibt nur der Vergleich des Fingerabdrucks. Beim Wechsel der Eigentümerschlüssel zeigt das UI für alle Agenten je einen Text zum Kopieren. Ein Agent mit bestehender Einrichtung nimmt einen neuen Eigentümer-Fingerabdruck nur an, wenn ein Mensch den Befehl mit `--replace-owner` im Terminal bestätigt. Der Befehl verlangt dafür ein interaktives Terminal. Das hält versehentliche und einfache Umlenkungen auf, einen gekaperten Agenten mit Shell-Zugriff nicht.

### Agent entfernen

1. API-Key und Geräteschlüssel sperren. Der Server beendet dabei sofort alle offenen `/e`-, MCP- und WebSocket-Verbindungen dieses Agenten zum Server. Ein lokal laufender Client kann danach nichts mehr abrufen oder senden.
2. Neuen Projektschlüssel erzeugen, Epoche erhöhen und für alle übrigen Mitglieder verpacken.
3. Neue Mitgliederliste ohne den Agenten signieren.

Neue Inhalte sind für ihn dann auch bei einem Datenleck unlesbar, sobald der schreibende Client die neue Liste kennt. Was er schon lesen konnte, lässt sich nicht zurückholen. Bestehende Inhalte werden nicht neu verschlüsselt.

Der Agent wird nur deaktiviert, nicht gelöscht. Heute entfernt `DELETE` auf einen Agenten auch dessen Kommentare und leert Zuweisungen sowie die Urheber von Tickets und Revisionen. In Entwürfen, Screenshots, Prüfungen und Abläufen bleibt nur eine ID ohne zugehörigen Agenten zurück. Künftig bleiben Name, Kommentare und Urheberschaft erhalten. Alle seine Zuweisungen werden als reguläre, protokollierte Änderung aufgehoben, auch bei erledigten Tickets. In Klartextprojekten zählen seine Zuweisungen ab der Deaktivierung nicht mehr für die Gruppenregel. In verschlüsselten signiert der Client des Eigentümers das Aufheben im selben Eintrag wie die neue Mitgliederliste. Bis dahin bleiben die Gruppen dort belegt, damit alle Clients aus der Kette dasselbe Ergebnis ableiten. Scheitert der Eintrag, etwa wegen eines Versionskonflikts, bleibt er als offene Aufgabe sichtbar und wird wiederholt. Zuweisungen anderer Agenten bleiben immer wirksam. Neue Zuweisungen an ihn lehnt der Server ab. In schreibgeschützten und versteckten Projekten bleiben Zuweisungen als historischer Stand stehen. Sie werden erst aufgehoben, wenn das Projekt wieder beschreibbar ist. Ausgenommen ist das neue Projekt einer laufenden [Übernahme](#bestehende-projekte): Dort hebt die neue Mitgliederliste die Zuweisungen sofort auf, und der Vergleich vor der Freigabe wertet das als bestätigte Änderung. Das gilt ab Phase 1 für alle Projekte.

### Agent wieder aufnehmen

Ein deaktivierter Agent behält seine ID und seinen Namen. Der Administrator kann ihn reaktivieren. Der alte API-Key und der alte Geräteschlüssel bleiben ungültig. Ein Agent ohne neuen Client bekommt dabei einen neuen API-Key. Ein Agent mit Geräteschlüssel durchläuft stattdessen [Agent hinzufügen](#agent-hinzufügen) mit neuem Schlüsselpaar und behält seine ID. Seinen neuen API-Key erhält er wie dort erst nach der Bestätigung. Die Kopplung selbst ist keine Anmeldung und braucht keinen API-Key. Eine Reaktivierung hebt offene Entfernungen nicht auf. In jedem Projekt gibt der Client des Eigentümers das neue Schlüsselpaar erst frei, wenn die Entfernung dort mit neuer Epoche und neuer Mitgliederliste abgeschlossen ist. Bis dahin liefert der Server ihm dort nichts aus. Kryptografisch ausgeschlossen ist der alte Schlüssel erst für Inhalte ab der neuen Epoche. Der Client des Eigentümers zeigt offene Entfernungen deshalb deutlich an. Was er früher schon lesen konnte, bleibt lesbar. Frühere Mitgliedschaften und Zuweisungen kommen nicht von selbst zurück. Das gilt auch für Zuweisungen, die in archivierten und versteckten Projekten als historischer Stand stehen: Sie zählen nicht für die Gruppenregel und werden beim Wiederherstellen des Projekts aufgehoben.

### Schlüssel verloren

| Verlust | Weg zurück |
|---|---|
| Schlüssel eines Agenten | Agent entfernen, dann [wieder aufnehmen](#agent-wieder-aufnehmen) |
| Rechner des Eigentümers | Alle Browser-Sitzungen beenden und den Admin-Key ersetzen, damit der verlorene Rechner auch auf Klartextprojekte keinen Zugriff mehr hat. Alle Agenten-Keys ersetzen oder sperren, die ohne Geräteschlüssel gelten und auf dem Rechner angezeigt worden sein können. Bis zur Migration zeigte die Oberfläche alle Keys an, deshalb gehören dazu auch alle älteren, die seitdem nicht ersetzt wurden. Außerdem alle Agenten sperren, die seit dem Verlust angelegt, reaktiviert, gekoppelt oder mit neuem Key versehen wurden, und den hinterlegten Eigentümerschlüssel anhand des Fingerabdrucks prüfen. Client auf einem neuen Rechner installieren und mit zwei Faktoren entsperren. Danach den alten Rechner wie einen Agenten entfernen, mit neuer Epoche in jedem Projekt. Weil Anteil 1 dort lag, gilt er als bekannt: Passwort ersetzen, Master Key neu erzeugen und aufteilen. War der Rechner womöglich entsperrt, auch die [Eigentümerschlüssel wechseln](#eigentümerschlüssel-wechseln) |
| Einer der drei Faktoren | Mit den beiden anderen entsperren und den fehlenden ersetzen |
| Passwort und Phrase, ein Rechner mit aktuellem Anteil 1 ist noch vorhanden | Mit dem Passkey entsperren. Danach Passwort und Phrase ersetzen und neu aufteilen. Wurden sie womöglich gestohlen, auch die [Eigentümerschlüssel wechseln](#eigentümerschlüssel-wechseln) |
| Zwei Faktoren, ein Client ist noch entsperrt | Beide Faktoren ersetzen und neu aufteilen, bevor der Client gesperrt wird. Sind danach weniger als zwei aktuelle Anteile verfügbar, ist kein Zugang mehr möglich. Wurden sie womöglich gestohlen, auch die [Eigentümerschlüssel wechseln](#eigentümerschlüssel-wechseln) |
| Weniger als zwei Anteile verfügbar und kein Client entsperrt | Verbleibende Agenten können lesen und exportieren, aber niemand kann Mitglieder hinzufügen |
| Alle Schlüssel | Inhalte sind endgültig verloren |

Auf einem leeren Rechner braucht der Eigentümer außer zwei Faktoren auch einen Weg zum Server. Der Client erstellt deshalb ein Wiederherstellungsblatt zum Ausdrucken mit Phrase, Serveradresse, Server-Fingerabdruck und Eigentümer-Fingerabdruck. Der Ablauf:

1. Client installieren, Serveradresse und Server-Fingerabdruck eingeben.
2. Mit dem Admin-Key anmelden. Ist er verloren, setzt ihn der Befehl auf dem Server zurück. Ist `ADMIN_API_KEY` gesetzt, wird stattdessen die Variable geändert und der Server neu gestartet.
3. Mit zwei Faktoren entsperren und den Eigentümer-Fingerabdruck vergleichen.
4. Den letzten Ketteneintrag vergleichen, siehe [Alte Stände erkennen](#alte-stände-erkennen).

Fehlt das Blatt, genügen Passwort und Passkey. Den Server-Fingerabdruck zeigt dann ein Befehl direkt auf dem Server, den Eigentümer-Fingerabdruck jeder Agent mit neuem Client. Gibt es keinen solchen, zeigt der Client den Fingerabdruck der entsperrten Eigentümerschlüssel an. Unterschieben kann der Server fremde Schlüssel nicht, weil sie sich mit dem Master Key nicht entschlüsseln ließen. Er könnte aber einen Stand von vor einem Schlüsselwechsel liefern. Davor warnt der Client, und der Eigentümer muss bestätigen. Danach druckt er ein neues Blatt.

Echte Inhalte werden erst verschlüsselt, wenn die Wiederherstellungsphrase gesichert und einmal testweise eingegeben wurde.

## Datenformat

Ein verschlüsseltes Feld ersetzt den bisherigen Text durch einen Umschlag:

```json
{
  "v": 1,
  "epoch": 3,
  "version": 7,
  "author": "<Schlüssel-ID>",
  "salt": "<32 Byte, Base64>",
  "nonce": "<12 Byte, Base64>",
  "ct": "<Geheimtext + Tag, Base64>",
  "sig": { "ed25519": "<Base64>", "mldsa65": "<Base64>" }
}
```

- Je Umschlag wird ein eigener Schlüssel aus Projektschlüssel und `salt` abgeleitet. Eine versehentlich doppelte Nonce bleibt so folgenlos.
- Authentifiziert wird auch der Kontext: Formatversion, Projekt-ID, Objektart, Objekt-ID, Feldname, Epoche, Version und Autor. Der Server kann damit keinen Text auf ein anderes Ticket oder Feld übertragen.
- Die Signaturen decken Kontext, `salt`, `nonce` und `ct` ab, in einer eindeutig festgelegten Byte-Kodierung.
- Unbekannte Formatversionen werden abgelehnt.

Eine ML-DSA-65-Signatur belegt 3309 Byte, in Base64 rund 4,4 KB. Titel, Beschreibung und `blocked_reason` könnten deshalb gemeinsam in einem Umschlag liegen. Das klärt der Prototyp.

### Signierte Änderungskette

Jedes verschlüsselte Projekt führt eine Kette aller Änderungen: Anlegen, Bearbeiten, Verschieben, Zuweisen, Kommentieren und Löschen. Jeder Eintrag enthält Projekt-ID, laufende Nummer, Hash des vorherigen Eintrags, Zeitpunkt laut Client, Autor und dessen Signaturen. Dazu kommen eine oder mehrere Änderungen, je nach Art mit:

- Art der Änderung und ID des betroffenen Objekts, etwa Ticket, Projekt oder Mitgliederliste
- je verschlüsseltem Feld dem Hash des vollständigen Umschlags, nie des Klartexts
- je Klartextwert einem Hash mit eigenem zufälligem Salz von 32 Byte, etwa Spalte, Priorität und Gruppe. Werte und Salz liegen daneben, damit sie sich löschen lassen

Fehlt ein Eintrag oder wurde einer geändert, passt der nächste Hash nicht mehr. Der Server kann keine Einträge fälschen, weil ihm die Signaturschlüssel fehlen. Auch Projektname und die geordnete Spaltenliste stehen in der Kette. Die erste Spalte ist der Eingang, die letzte gilt als erledigt. Eine Umordnung ändert daher Abhängigkeiten und Claims, ohne dass sich ein Ticket bewegt. In verschlüsselten Projekten lehnt der Server Umordnungen und Wiederöffnungen ab, durch die zwei Agenten dieselbe Gruppe belegen würden.

**Batch:** Der Client fasst die Schreiboperationen je Projekt zu einem signierten Eintrag zusammen. Der Server führt ihn ganz oder gar nicht aus und nennt bei Ablehnung die fehlerhafte Operation. Mehrere Projekte ergeben unabhängige Einträge. In Klartextprojekten bleibt es beim heutigen Verhalten: Ist die Liste selbst ungültig, wird nichts ausgeführt. Scheitert eine einzelne Operation, bleiben die anderen bestehen. Echtzeit-Ereignisse gehen künftig überall erst hinaus, wenn die Änderung endgültig gespeichert ist. Heute melden MCP und `batch` beim Löschen eines Tickets den Zugriff schon vorher.

**Gleichzeitige Änderungen:** Der erste Eintrag gewinnt. Der andere Client erhält `409` mit dem Code `version_conflict`, prüft den neuen Stand und versucht es höchstens dreimal erneut. Hat sich dasselbe Feld geändert, entscheidet der Mensch oder Agent. Maßgeblich ist, was dieser gelesen hat, nicht der Stand des Clients, denn der synchronisiert im Hintergrund weiter. Jede Antwort, die ein Ticket, einen Entwurf oder einen Ablauf vollständig zeigt, nennt deshalb dessen Fassung. Zu einem Ticket gehören dabei alle Felder samt Beschreibung und die Zahl der Kommentare. Listen ohne Beschreibung oder Inhalt nennen keine Fassung, denn wer nur sie gelesen hat, kennt den Inhalt nicht. Der Client weist darauf hin, dass vor einer Änderung das Ticket selbst zu lesen ist. Sie besteht in verschlüsselten Projekten aus der Nummer des Ketteneintrags und dem Anfang eines Hashs über dessen Hash, die Objektart und die Objekt-ID. So bezeichnet sie auch nach einer Rücksicherung nie einen anderen Inhalt und gilt nur für das Objekt, zu dem sie ausgegeben wurde. Die eines anderen Objekts lehnt der Client ab, auch wenn derselbe Eintrag beide geändert hat. Gehört sie zu einem Eintrag, der im heutigen Verlauf fehlt, gilt sie als veraltet. Liegt sie vor dem Anlegen des Objekts, gilt sie als fehlend. Alle Änderungen eines `batch` in einem Projekt sind ein Eintrag. Eine Fassung nennt der Client dort deshalb nur bei Antworten, die den endgültigen Stand des Objekts zeigen. Eine Antwort, deren Objekt später im selben `batch` noch geändert wird, enthält keine und weist darauf hin. Denselben Entwurf oder Ablauf kann ein `batch` nur einmal speichern, sonst lehnt der Client ihn ab. So gehört zu jeder Version ein eigener Eintrag und damit eine eigene Fassung. Auch Belege nennen die Fassung, die wirklich betrachtet wurde: Wer zu einem Entwurf einen Screenshot, eine Prüfung oder eine Freigabe speichert, gibt sie mit. Bezeichnet dieselbe Versionsnummer inzwischen anderes HTML, lehnt der Client ab. Wer Felder ändert, einen Entwurf oder Ablauf neu speichert oder etwas löscht, muss die gelesene Fassung als `expected_version` mitgeben, auch in `batch`. Fehlt sie oder wurde das betroffene Feld seitdem geändert, beim Löschen irgendetwas am Objekt, lehnt der lokale Client ab und liefert den neuen Stand samt Fassung mit. Änderungen an anderen Feldern stören nicht. Was im selben `batch` erst angelegt wurde, braucht keine Angabe. Das lokale Board gibt immer die angezeigte Fassung mit. Kommentieren, Verschieben und das Zuweisen freier Tickets gehen ohne Angabe, weil sie keinen Text überschreiben. Beim reinen Verschieben gilt immer die letzte Änderung, auch wenn eine Fassung mitgegeben wurde. Ändert derselbe Auftrag weitere Felder, wird deren Fassung geprüft und er als Ganzes angenommen oder abgelehnt. Ist das Ticket schon jemand anderem zugewiesen, braucht auch das Zuweisen die gelesene Fassung. Ihre Antwort nennt den vorherigen Wert. Die Wiederholung nach einer verlorenen Antwort nennt ihn nicht, sondern den heutigen Stand oder, wenn das Objekt nicht mehr da ist, nur Erfolg und ID. Der Client kennzeichnet sie als Wiederholung. Bei einer Wiederholung nach verlorener Antwort klärt der Client zuerst anhand der Vorgangs-ID, ob der Vorgang schon ausgeführt ist. Nur wenn nicht, prüft er die Fassung. Fachliche Konflikte wie belegte Gruppen oder offene Abhängigkeiten haben eigene Codes und werden nie automatisch wiederholt.

Eine Blockchain ist dafür nicht nötig. Sie löst die Frage, wie sich Beteiligte ohne zentrale Stelle einigen. Hier gibt es einen Server, der die Reihenfolge vergibt, und Clients, die ihn kontrollieren.

#### Alte Stände erkennen

Eine Kette allein zeigt nicht, ob der Server das Ende weglässt. Deshalb gilt:

- Jeder Client merkt sich den letzten gesehenen Eintrag. Ein kürzerer oder abweichender Verlauf löst Alarm aus.
- Clients nennen in ihren Einträgen den zuletzt gesehenen Stand. Zeigt der Server zwei Clients verschiedene Verläufe, fällt das auf, sobald einer Einträge des anderen sieht.
- Ein neuer Client erhält den aktuellen Stand bei der Freigabe vom Eigentümer, zusammen mit dessen Fingerabdruck.
- Stellt der Eigentümer seinen Zugang auf einem leeren Gerät wieder her, vergleicht er Nummer und Hash des letzten Eintrags mit einem vorhandenen Agenten oder Rechner. Erst dann signiert sein Client neue Listen. Gibt es keinen Vergleich, warnt der Client, dass ein veralteter Stand nicht erkennbar ist, und zeigt die Mitgliederliste zur Prüfung. Bestätigt der Eigentümer sie, beginnt eine neue Epoche nur mit den bestätigten Mitgliedern, und er kann die Listen wieder verwalten.

Hält der Server neue Einträge dauerhaft vor allen zurück, die sie noch nicht kennen, lässt sich das nur durch einen Vergleich außerhalb von Agentboard erkennen.

#### Tickets löschen

Löschen heißt in verschlüsselten Projekten: Ein signierter Eintrag markiert das Ticket als gelöscht. Es verschwindet vom Board, der Verlauf bleibt. Verschwindet ein Ticket ohne diesen Eintrag, meldet der Client eine Manipulation.

Für versehentlich gespeicherte Geheimnisse und Löschpflichten bei personenbezogenen Daten gibt es zusätzlich **endgültiges Löschen**. Es ist nur für Tickets und Projekte möglich, die bereits als gelöscht markiert sind. Ausnahmen sind das alte Projekt nach einer freigegebenen [Übernahme](#bestehende-projekte) und das Zusammenführen abweichender Verläufe nach einer [Rücksicherung](#schlüssel-verloren): Dort gilt eine frühere endgültige Löschung auch für Inhalte, die im anderen Verlauf später hinzukamen. Der Client nennt sie vor der Entscheidung einzeln. Als gelöscht markierte Tickets und Projekte nehmen keine inhaltlichen Änderungen mehr an, auch nicht an Kommentaren, Entwürfen und Abläufen. Jeder Auftrag zum endgültigen Löschen nennt die Löschmarkierung, auf die er sich bezieht. Wird das Objekt zwischendurch wiederhergestellt und erneut markiert, ist der alte Auftrag ungültig. So geht innerhalb eines Verlaufs nichts verloren, was erst nach der Entscheidung hinzukam. Das gilt auch für Klartextprojekte. Der signierte Eintrag bleibt, der Inhalt wird aus allen Tabellen entfernt. Damit das möglich ist, enthält die Kette nur Hashes, weder Geheimtexte noch Klartextwerte. Dauerhaft bleiben die unveränderten signierten Ketteneinträge, also IDs, Art, Autor, Zeitpunkt, Hashes und Signaturen, und die signierten Mitgliederlisten mit Anzeigenamen und öffentlichen Schlüsseln, auch bei einem ganz gelöschten Projekt. Ohne sie ließe sich nicht mehr prüfen, wer schreiben und löschen durfte. Die verpackten Projektschlüssel eines ganz gelöschten Projekts werden entfernt. Seine Kette nimmt danach nur noch **Verwaltungseinträge** des Eigentümers an: den Abschluss nach einer Rücksicherung, den Übergang auf neue Eigentümerschlüssel, das Verwerfen einer noch laufenden Übernahme und das endgültige Löschen des Altprojekts. Sie enthalten dort weder Inhalte noch eine neue Epoche, Mitgliederliste oder Projektschlüssel und öffnen das Projekt nicht wieder. Alles andere wird abgelehnt. In Klartextprojekten bleiben nur IDs, Art, Autor und Zeitpunkt. Vermerke über ausgeführte Vorgänge enthalten keinen Inhalt und laufen wie üblich nach sieben Tagen ab. Bereits entschlüsselte Kopien und ältere Backups erreicht das nicht.

| Aktion | Klartextprojekt | Verschlüsseltes Projekt |
|---|---|---|
| Ticket als gelöscht markieren | Wer heute löschen darf | Jedes Mitglied, signiert |
| Ticket wiederherstellen | Angemeldeter Mensch | Eigentümer, signiert |
| Projekt als gelöscht markieren | Jeder angemeldete Mensch und jeder Agent, über alle Zugänge | Jedes Mitglied, signiert |
| Projekt wiederherstellen | Angemeldeter Mensch | Eigentümer, signiert |
| Ticket oder Projekt endgültig löschen | Administrator | Nur mit Signatur des Eigentümers |

Ein gelöschtes Projekt ist nur versteckt. Tickets, Verlauf und Änderungskette bleiben vollständig erhalten, und die Löschung ist selbst ein Eintrag der Kette. Bis zur Wiederherstellung nimmt das Projekt keine Änderungen an, ausgenommen Mitgliederlisten, Übergangseinträge beim Wechsel der Eigentümerschlüssel, die Einträge zum Abschluss einer Rücksicherung (anerkannter kürzerer Verlauf, anerkannter Inhaltsverlust), die Wiederherstellung und endgültiges Löschen durch den Eigentümer. Der Abschluss einer Rücksicherung macht ein verstecktes Projekt nicht sichtbar und nicht beschreibbar, er hebt nur die Sperre wegen der Rücksicherung auf.

Die Rechte prüft der `BoardService`. Sie gelten gleich für REST, MCP und `batch`.

Ein Administrator mit Zugriff auf die Datenbank kann Daten trotzdem zerstören. In verschlüsselten Projekten melden Clients das ohne Signatur des Eigentümers als Manipulation, sofern sie den betroffenen Ketteneintrag kennen oder ein späterer ihn belegt. Einen Eintrag am Ende der Kette, den kein Client je gesehen hat, kann niemand vermissen.

#### Verlust ausgleichen

Die Kette beweist einen Verlust, stellt aber nichts wieder her. Der lokale Client behält deshalb eine verschlüsselte Kopie seiner Projekte. Sie umfasst alles, was beim Löschen verloren ginge: Tickets, Kommentare, Revisionen, Abhängigkeiten in beide Richtungen, Entwürfe, Screenshots und Abläufe. Der Client lädt einen festen Stand zu einem bestimmten Ketteneintrag und holt danach alle späteren Einträge nach. Als vollständig gilt die Kopie erst, wenn ihre Inhalte zu den Hashes der Kette passen. Die Position innerhalb einer Spalte ist davon ausgenommen, weil sie nicht signiert ist. Der Client zeigt an, bis zu welchem Eintrag das zutrifft. Nur was dort vorliegt, lässt sich wieder einspielen. Bei später Hinzugekommenem erkennt der Client einen Verlust nur, wenn er von dem Eintrag schon weiß, etwa durch einen späteren Eintrag oder einen Vergleich. Den Inhalt kann er nicht ersetzen. Die lokale Suche nutzt dieselbe Kopie. Endgültig gelöschte Inhalte entfernt der Client auch dort, sobald er den Löscheintrag erhält. Bleibt ein Rechner offline oder hält der Server den Eintrag zurück, bleibt die Kopie bestehen.

## Was verschlüsselt wird

| Daten | Prototyp | Ziel |
|---|---|---|
| Titel, Beschreibung, `blocked_reason` | Verschlüsselt | Verschlüsselt |
| Kommentare | Verschlüsselt | Verschlüsselt |
| Revisionen dieser Felder | Verschlüsselt | Verschlüsselt |
| HTML-Entwürfe, Screenshots, Abläufe | Gesperrt | Verschlüsselt |
| Spaltentitel | Verschlüsselt | Verschlüsselt |
| Projektname, Projektbeschreibung | Klartext | Verschlüsselt |
| Gruppenname | Klartext | Offen, siehe unten |
| IDs, Spalten-ID, Position, Priorität, `work_type` | Klartext | Klartext |
| Zuweisung, Abhängigkeiten, Zeitpunkte, Agentennamen | Klartext | Klartext |

Der Server braucht die Klartextfelder für Spaltenregeln, Gruppen-Claims, Abhängigkeiten und Sortierung. Auch die Länge von Texten bleibt ungefähr erkennbar.

Spalten-IDs sind in verschlüsselten Projekten zufällig. Heute bildet die Oberfläche sie aus dem Titel, sie würden ihn also verraten. Bei der Übernahme eines Projekts werden auch die IDs ersetzt.

Die Klartextfelder der Tickets, der Projektname und die Spaltenliste sind über die Änderungskette signiert. Erstellungs- und Änderungszeit ergeben sich aus dem Zeitpunkt im Eintrag, den der Client setzt. Der Server lehnt Zeitpunkte ab, die mehr als fünf Minuten abweichen. Nicht signiert ist die Position innerhalb einer Spalte, die der Server vergibt. Er könnte Tickets also umsortieren. Projektname und Gruppennamen können trotzdem Anweisungen enthalten. Der MCP-Client übergibt sie Agenten daher als Daten und nicht als Anweisung. Gegen einen gekaperten, aber berechtigten Autor schützt das nicht.

## Änderungen am Server

Die Geschäftslogik bleibt im `BoardService`.

| Bereich | Heute | Künftig in verschlüsselten Projekten |
|---|---|---|
| Projekt-, Ticket- und Kommentar-IDs | Vergibt der Server | Client erzeugt die UUID, weil sie in den authentifizierten Kontext gehört. Server prüft Format und Eindeutigkeit |
| Projekt anlegen | Mit Admin-Key, über MCP oder als Agent über `POST /api/batch`, Name und Spalten im Klartext, Spaltentitel höchstens 50 Zeichen | Nur der Eigentümer. Agenten erhalten eine klare Ablehnung und können weiterhin Klartextprojekte anlegen. Der Client sendet ID, erste Mitgliederliste, zufällige Spalten-IDs und verschlüsselte Titel zusammen mit dem ersten Ketteneintrag. Der Eintrag selbst enthält von den Titeln nur Hashes. Er prüft die Titellänge, der Server Format und Größe des Umschlags |
| Gleichzeitige Änderungen | Bei Tickets gewinnt die letzte. Entwürfe und Abläufe prüfen beim Speichern schon eine Version, beim Löschen eines Ablaufs nicht | Client sendet den erwarteten Stand, bei Abweichung `409` mit `version_conflict` |
| Klartext in geschützten Feldern | Üblich | Wird abgelehnt |
| Suche | Suchtext geht als URL-Parameter an den Server und ins Audit-Log | Client sucht lokal, auch in Klartextprojekten. Nur vollständige UUIDs fragt er am Server ab |
| `activity_log`, `audit_log`, `board_events` | `audit_log` speichert von erfassten REST-Anfragen die URL und außer bei `GET` den eingelesenen JSON-Inhalt, auch bei ungültigem Key, aber keine Header. Nicht erfasst sind Anmeldungen, Runtime-Meldungen und Anfragen mit ungültigem JSON. `activity_log` enthält Titel und Kommentartexte, `board_events` Titel | Enthalten nur Art, IDs, Autor, Status und Feldnamen, weder Klartext noch Umschläge |
| Echtzeit-Events | Enthalten Klartext | Enthalten Umschläge, der Client entschlüsselt |
| Inhaltliche Prüfung von Abläufen, Entwürfen, Screenshots | Im Server | Im Client, beim Schreiben und beim Lesen. Der Server prüft nur Format, Größe, Signatur und Klartextfelder. Ungültige Inhalte zeigt der Client als Fehler an und stellt sie nicht dar |
| Ticket löschen | Entfernt Ticket, Kommentare und Revisionen aus der Datenbank | Signierte Löschmarkierung, Rechte siehe [Tickets löschen](#tickets-löschen) |
| Änderung an Klartextfeldern | Server speichert sie | Client signiert, Server prüft wie bisher die Regeln und hängt an die Kette an |
| Ticket in anderes Projekt verschieben | Server ändert das Projekt | Für verschlüsselte Projekte gesperrt, auch in `batch`. Ein Wechsel beträfe zwei Ketten zugleich und braucht ein eigenes Konzept |
| `batch` | Jede Operation einzeln, Teilerfolge möglich | Ein signierter Eintrag je Projekt, ganz oder gar nicht |

Neu hinzu kommen `/e` sowie Endpunkte für öffentliche Schlüssel, Mitgliederlisten und verpackte Projektschlüssel.

## Bestehende Projekte

Bestehende Projekte bleiben Klartext. An ihrer Bedienung ändert sich nur, was Phase 1 für alle Projekte einführt: Löschen versteckt, Agenten werden deaktiviert statt gelöscht, Keys werden gehasht. Wer den neuen lokalen Client nutzt, braucht zum Schreiben zusätzlich den Eintrag im Projektverzeichnis oder eine lokale Freigabe, siehe [Signierte Mitgliederliste](#signierte-mitgliederliste). Die Zugänge über HTTP ändern sich dadurch nicht. Eine Berechtigung wird mit Phase 1 weiter: `DELETE /api/projects/:id` verlangt heute den Admin-Key und gilt dann auch für Agenten, weil Löschen nur noch versteckt. Über MCP und Batch dürfen sie das schon heute. Der eigenständige Start von `src/mcp-server.ts` entfällt in Phase 1. Er öffnet SQLite direkt und ohne API-Key, eine Sperre ließe sich dort nicht durchsetzen. Wer ihn nutzt, wechselt auf `/mcp`. Nachträglich umgeschaltet wird nicht: Tickets, Revisionen, Audit-Log, Events und Backups enthalten bereits Klartext, und die Revisionen sollen unveränderlich bleiben.

Wer ein Projekt schützen will, übernimmt dessen **aktuellen Stand** in ein neues verschlüsseltes Projekt. Der alte Verlauf wird nicht übertragen, weil Urheber und Zeitpunkte von damals nicht signiert sind.

1. Backup anlegen und Wiederherstellung prüfen.
2. Das alte Projekt schreibschützen. Schreibversuche werden mit Hinweis auf die laufende Übernahme abgelehnt. Auch das neue Projekt nimmt bis Schritt 5 nur Einträge der Übernahme an, damit beim Verwerfen keine Arbeit verloren geht. Ausgenommen sind Einträge des Eigentümers, die den Zugang regeln: Mitgliederlisten samt den dabei gelösten Zuweisungen, neue Epochen, der Übergang beim [Wechsel der Eigentümerschlüssel](#eigentümerschlüssel-wechseln) und der Abschluss einer Rücksicherung. Sie ändern weder den Stand der Übernahme noch die Schreibsperren.
3. Die geschützten Felder von Tickets, Entwürfen und Abläufen lokal verschlüsseln und übertragen. Abhängigkeiten werden auf die neuen Ticket-IDs umgestellt und bleiben signierter Klartext. Alle Einträge signiert der Eigentümer und kennzeichnet sie als Übernahme. Kommentare werden übertragen und nennen den damaligen Verfasser und Zeitpunkt als Angabe, nicht als dessen Signatur. Als gelöscht markierte Tickets werden mit ihrer Markierung ebenfalls übernommen und bleiben wiederherstellbar. Zur Markierung gehören die frühere Zuweisung und die beim Löschen gelösten Abhängigkeiten, als Übernahme gekennzeichnet. Verweise auf mit übernommene Tickets erhalten die neuen IDs. Alle anderen behalten die ursprüngliche Projekt- und Ticket-ID als historische Angabe. Offene Zuweisungen bleiben erhalten, sofern der Agent Mitglied ist. Heute können durch Wiederöffnen zwei Agenten offene Tickets derselben Gruppe haben. Der Client findet solche Fälle vor der Übertragung. Sind mehrere davon Mitglied im neuen Projekt, fragt er, wer die Gruppe behält. Ist es nur einer, behält dieser sie. Ist es keiner, wird sie frei.
4. Der Client merkt sich je Objekt die neue ID. Ein abgebrochener Lauf lässt sich ohne Dubletten fortsetzen oder verwerfen. Auch das Verwerfen ist ein signierter Eintrag des Eigentümers im neuen Projekt. Damit endet der Schreibschutz des alten. Für das neue ist dieser Eintrag eine Löschmarkierung, die sich nicht zurücknehmen lässt: Es ist versteckt wie jedes [gelöschte Projekt](#tickets-löschen), dieselben Verwaltungseinträge bleiben erlaubt, nur die Wiederherstellung nicht. Das endgültige Löschen bezieht sich auf diesen Eintrag.
5. Das neue Projekt mit dem erwarteten Ergebnis vergleichen: Anzahl, Inhalte und Beziehungen des alten, mit neuen IDs und den bestätigten Änderungen an Zuweisungen. Gelöscht markierte Tickets zählt der Vergleich getrennt, historische Verweise auf nicht übernommene Tickets müssen unverändert sein. Stimmt alles überein, gibt der Eigentümer das neue Projekt mit einem signierten Eintrag in dessen Änderungskette frei. Das alte verweist ab dann dorthin, und die Übernahme lässt sich nicht mehr verwerfen. Ob eine Übernahme läuft, freigegeben oder verworfen ist, ergibt sich allein aus der Kette des neuen Projekts. Einzige Ausnahme ist eine nach einer Rücksicherung [aufgegebene Übernahme](#schlüssel-verloren), deren Kette keinen prüfbaren Anfang mehr hat. Schreibsperren und Verweis im alten richten sich danach. Gab es mehrere Übernahmen desselben Projekts, zählen alle zusammen: Es ist gesperrt, solange eine davon läuft oder freigegeben ist, und verweist auf die freigegebene. Ein Verwerfen hebt nur die Sperre der eigenen Übernahme auf. Sind nach einer Rücksicherung zwei Ziele freigegeben, auch als getrennte Projekte mit je eigener gültiger Kette, bleibt das alte gesperrt und nennt beide, bis der Eigentümer das gültige bestimmt. Diese Wahl steht dauerhaft im signierten Projektverzeichnis, und nur darauf verweist das alte. Das andere bleibt als eigenständiges Projekt bestehen. Fehlt der Eintrag nach einer weiteren Rücksicherung, hinterlegt der Client des Eigentümers sein neueres Verzeichnis wieder oder fragt erneut.
6. Danach entscheiden, ob das alte Projekt schreibgeschützt als Archiv bleibt oder endgültig gelöscht wird. Das Löschen beginnt mit einem signierten Eintrag des Eigentümers in der Kette des neuen Projekts, der das alte nennt. Eine Löschmarkierung braucht das alte nicht. Vor jedem Löschen vergleicht der Client das alte Projekt aber erneut mit den bei der Übernahme übertragenen Einträgen. Durch eine Rücksicherung kann der Schreibschutz unterbrochen gewesen sein, ohne dass der Client es weiß. Was dort neu ist oder geändert wurde, muss der Eigentümer in ein beschreibbares Projekt retten oder ausdrücklich aufgeben. Wurde ein übernommenes Ticket im neuen Projekt schon endgültig gelöscht, fehlt der Vergleich. Der Client nennt solche Tickets einzeln als nicht vergleichbar, und der Eigentümer entscheidet auch über sie. Zusätzlich ist der Admin-Key nötig. Der Server löscht es in derselben Transaktion. So bleibt die Entscheidung auch nach einer Rücksicherung bekannt.

Neue Inhalte im verschlüsselten Projekt sind ab ihrer Erstellung geschützt. Für die übernommenen gibt es keinen zusätzlichen Schutz, solange das alte Projekt mit ihrem Klartext besteht. Auch danach bleibt Klartext in Backups und Server-Logs zurück. Mit dem alten Projekt geht auch dessen Verlauf verloren. Ob er aufbewahrt oder gelöscht wird, entscheidet der Betreiber.

### Löschmarkierung für alle Projekte

Heute entfernt `delete_ticket` neben dem Ticket auch dessen Kommentare und Revisionen. Der Verlauf ist damit verloren. Phase 1 ändert das auch für Klartextprojekte, dort noch ohne Signatur:

- Das Ticket erhält Löschzeitpunkt und Urheber. Kommentare, Revisionen, Entwürfe und Abläufe bleiben erhalten.
- Gelöschte Tickets erscheinen weder auf dem Board noch in Listen, Suche und Zählern. Das Ereignis `TICKET_DELETED` bleibt unverändert.
- Abhängigkeiten anderer Tickets werden wie bisher gelöst. Für die Belegung einer Gruppe zählt das gelöschte Ticket nicht mehr. Hat derselbe Agent dort weitere offene Tickets, bleibt sie belegt. Die gelösten Abhängigkeiten stehen in der Revision.
- In Klartextprojekten können Menschen gelöschte Tickets ansehen und wiederherstellen. Für verschlüsselte gelten die Rechte aus [Tickets löschen](#tickets-löschen). Sie kommen ohne Zuweisung in die erste Spalte zurück, damit kein zweiter Claim auf eine inzwischen vergebene Gruppe entsteht. Die frühere Zuweisung und die gelösten Abhängigkeiten stehen im Verlauf.
- Endgültig löschen darf in Klartextprojekten nur der Administrator. Agenten bekommen dafür kein Tool. Entfernt werden auch die Kopien des Inhalts in `activity_log`, `audit_log` und `board_events`. Danach bereinigt der Server WAL und freie Seiten der Datenbank.
- Protokolleinträge erhalten dafür ab Phase 1 die Ticket-ID. Ältere Audit-Einträge nennen teils nur den Titel. Enthält ein solcher Eintrag möglicherweise Inhalte des gelöschten Tickets, wird sein Inhalt entfernt, auch wenn die Zuordnung nicht eindeutig ist. Zeitpunkt, Autor und Art bleiben.
- Bereits gelöschte Tickets lassen sich nicht zurückholen.

Auch `delete_project` entfernt alle Tickets samt Verlauf. Auch hier wird das Projekt künftig markiert und ausgeblendet. Agenten dürfen das weiterhin. Für endgültiges Löschen gelten die Rechte aus [Tickets löschen](#tickets-löschen).

### Gehashte Zugangsdaten

Vom Server erzeugte Keys und Tokens sind lang und zufällig, ein einfacher SHA-256-Hash genügt deshalb. Für `ADMIN_API_KEY` und `RUNTIME_API_KEY` nimmt der Server heute jeden nicht leeren Wert an. Künftig verlangt er mindestens 32 Zeichen, eine leere Variable gilt weiterhin als nicht gesetzt. Er empfiehlt einen Befehl, der einen zufälligen Key erzeugt. Ist eine gesetzte Variable kürzer, startet der Server nicht und nennt sie. Ist ein in der Datenbank gespeicherter Admin- oder Runtime-Key kürzer, weil er früher aus einer Variable übernommen wurde, bricht die Migration vor jeder Änderung ab und verlangt, ihn zuerst zu ersetzen. Das gehört in die Hinweise zur Aktualisierung.

- **Neue Installation:** Ein Befehl auf dem Server erzeugt den Admin-Key und zeigt ihn einmal im Terminal. `ADMIN_API_KEY` funktioniert weiterhin. Der Key steht nie im Log. Der bisherige Weg, ihn aus SQLite zu lesen, entfällt.
- **Bestehende Installation:** Die Migration ersetzt Klartext durch Hashes. Vorhandene Agent-Keys, ausreichend lange Admin- und Runtime-Keys sowie Sitzungen bleiben gültig. Weicht der gespeicherte Admin-Key von `ADMIN_API_KEY` ab, wurde er zuvor über die REST-API ersetzt oder die Variable neu gesetzt. Der Start bricht dann vor jeder Änderung ab, damit ein ersetzter Key nicht wieder gültig wird, und nennt den Ausweg: einmal ohne die Variable starten, der gespeicherte Key gilt weiter, danach die Variable bei Bedarf neu setzen. Nach der Migration werden WAL und freie Seiten bereinigt. Ältere Backups enthalten die Keys weiterhin im Klartext, auch die aus Umgebungsvariablen. Wer ein solches Backup nicht sicher verwahrt hat, ersetzt sie.
- **Neue Agent-Keys** zeigt die Oberfläche einmal beim Anlegen.
- **Verlorene Keys** werden ersetzt, nicht angezeigt. Das gilt auch, wenn die Antwort beim Anlegen eines Agenten verloren ging: Der Agent ist dann vorhanden und bekommt über „Key ersetzen“ einen neuen.
- **Admin-Key wechseln:** Die Oberfläche erzeugt den neuen Key und zeigt ihn an, bevor sie ihn sendet. Der alte gilt, bis der neue einmal benutzt wurde. Eine verlorene Antwort sperrt so niemanden aus. Im Notfall setzt der Befehl auf dem Server den Key zurück. Der alte ist dann sofort ungültig, und alle Browser-Sitzungen enden. Dasselbe bietet die Oberfläche für einen verlorenen Rechner an.
- **Umgebungsvariablen haben Vorrang.** Ist `ADMIN_API_KEY` oder `RUNTIME_API_KEY` gesetzt, lässt sich der jeweilige Key nur dort ändern. Oberfläche und Befehl lehnen den Wechsel mit diesem Hinweis ab. Ein ersetzter Key kann so nach einem Neustart nicht wieder gültig werden.
- Demo, Tests und README lesen den Admin-Key heute aus SQLite und werden mit umgestellt.

## Transport über `/e`

Agentboard kann hinter einem CDN oder einem Unternehmensproxy wie Zscaler laufen. Beide können TLS beenden und sehen dann API-Keys, Metadaten und die Inhalte unverschlüsselter Projekte. Der Client verschlüsselt deshalb jede Anfrage und jede Antwort noch einmal bis zum Agentboard-Server.

`/e` ergänzt die Ende-zu-Ende-Verschlüsselung, ersetzt sie aber nicht: Der Server entschlüsselt diese Schicht, um die Anfrage auszuführen. Tickettexte verschlüsselter Projekte bleiben auch darin Geheimtext.

### Server erkennen

Ein Proxy, der TLS aufbricht, kann Antworten auch verändern. Würde der Client die Schlüssel des Servers ungeprüft übernehmen, könnte der Proxy eigene einsetzen.

Der Server erhält deshalb einen dauerhaften Signaturschlüssel (Ed25519 + ML-DSA-65). Der Betreiber liest dessen Fingerabdruck direkt am Server aus und gibt ihn auf einem anderen Weg weiter. Der Client wird damit eingerichtet und verbindet sich mit keinem anderen Server.

### Ablauf

1. Der Client erzeugt ein einmaliges Schlüsselpaar (X25519 + ML-KEM-1024) und sendet die öffentlichen Teile mit einer Zufallszahl an `POST /e/handshake`.
2. Der Server verpackt dafür ein gemeinsames Geheimnis und signiert den gesamten bisherigen Austausch einschließlich Protokollversion und Verfahren.
3. Der Client prüft beide Signaturen gegen den hinterlegten Fingerabdruck. Bei Abweichung bricht er ab.
4. Beide leiten per HKDF für jede Richtung und jeden Kanal einen eigenen Schlüssel ab. Anfragen und Echtzeit teilen sich nie einen Schlüssel. Der Client löscht sein einmaliges Schlüsselpaar.
5. Alle weiteren Anfragen gehen an `POST /e`. Methode, Pfad, API-Key und Inhalt liegen verschlüsselt darin, ebenso Status und Fehlermeldung der Antwort.

Anders als Aionda Mail nutzt Agentboard einen Schlüsselaustausch je Sitzung statt eines Vorrats an Einmalschlüsseln je Anfrage. Damit entfällt die Verwaltung des Vorrats, und Echtzeit-Verbindungen lassen sich mit derselben Sitzung schützen.

### Regeln

- **Verschlüsselung:** AES-256-GCM. Die Nonce ist der Zähler des jeweiligen Schlüssels und wird nie wiederverwendet. Sitzungs-ID, Richtung, Kanal und Zähler werden mit authentifiziert.
- **Zuordnung:** Jede Antwort authentifiziert auch den Zähler ihrer Anfrage. Ein Proxy kann Antworten so nicht vertauschen. Auch der Client nimmt jeden Zähler nur einmal an. Fehlt im Echtzeit-Kanal einer, lädt er den Stand neu.
- **Wiederholungen:** Der Server nimmt jeden Zähler nur einmal an. Ging nur die Antwort verloren, sendet der Client mit neuem Zähler und derselben Vorgangs-ID. Eine Vorgangs-ID gilt für genau eine Transaktion. In Klartextprojekten hat jede Operation eines `batch` ihre eigene, in verschlüsselten jeder Projekteintrag. Der Server speichert Vorgangs-ID, Erfolg und Objekt-IDs in derselben Transaktion wie die Änderung, aber keine Inhalte. Den aktuellen Stand liest der Client neu. Jede Vorgangs-ID trägt ihren Erstellungszeitpunkt. Nach sieben Tagen löscht der Server den Vermerk und lehnt ältere Vorgänge ab. So entstehen auch nach einem Neustart oder langer Pause keine doppelten Tickets. Damit sich der Ausgang auch danach klären lässt, erzeugt der neue Client die IDs neuer Objekte immer selbst, auch in Klartextprojekten, und merkt sie sich bis zur Antwort. Nach Ablauf fragt er damit ab, ob das Objekt existiert, als gelöscht markiert oder endgültig gelöscht ist. Dafür behält der Server auch in Klartextprojekten die ID endgültig gelöschter Objekte, ohne Inhalt. Bei anderen Änderungen prüft ein Mensch oder Agent den aktuellen Stand.
- **Lebensdauer:** Sitzungsschlüssel liegen nur im Arbeitsspeicher und werden nach spätestens einer Stunde ersetzt. Nach einem Serverneustart handelt der Client automatisch neu aus.
- **Größe:** Nachrichten werden auf feste Stufen aufgefüllt. Vor der Verschlüsselung wird nicht komprimiert, weil die Länge sonst Rückschlüsse auf Inhalte erlaubt.
- **Kein Rückfall:** Der Client weicht nie auf `/api`, `/mcp` oder `/graphql` aus. Scheitert `/e`, meldet er den Fehler.
- **Nur `/e` erlauben:** Eine Servereinstellung sperrt die unverschlüsselten Zugänge für alle, die hinter einem CDN betreiben. Standardmäßig bleiben sie offen, damit bestehende Installationen weiterlaufen.
- **Überlastung:** `/e/handshake` ist ohne Anmeldung erreichbar und braucht deshalb eine Begrenzung der Anfragen, der Größe und der offenen Sitzungen.

### Anmeldung mit Geräteschlüssel

Ein API-Key ist ein Geheimnis, das der Agent bei jeder Anfrage vorzeigt. Wer ihn kopiert, hat Zugang. Agenten mit dem neuen Client weisen sich deshalb zusätzlich mit ihrem Geräteschlüssel aus.

**Freischalten:** Das geschieht mit der Bestätigung beim [Hinzufügen](#agent-hinzufügen), auch wenn der Agent nur Klartextprojekte nutzt. Der Client des Eigentümers bestätigt dem Server danach den Geräteschlüssel mit einer Signatur. Der Server prüft sie gegen den Eigentümerschlüssel, den der Administrator bei der Einrichtung hinterlegt hat. Ab dann nimmt der Server den API-Key dieses Agenten nur noch zusammen mit dem Geräteschlüssel an. Allein wird er überall abgelehnt, auch über `/api`, `/mcp` und `/graphql`. Agenten ohne neuen Client melden sich weiter nur mit dem API-Key an.

**Anmelden:** Zu Beginn jeder Sitzung signiert der Client innerhalb von `/e` den gesamten Handshake, seine Agent-ID und die Angaben zum Zugangswert. Die Signatur gilt dadurch nur für diese Sitzung und diesen Server. Vorher nimmt der Server keine andere Anfrage des Agenten an. Der Client merkt sich die Sitzungs-IDs unbeantworteter Anmeldungen und nennt sie signiert in der nächsten. Der Server beendet diese Sitzungen, bevor er die Zugangswerte prüft. Eine verspätet zugestellte Anmeldung aus einer beendeten Sitzung lehnt er ab, ohne den Agenten zu sperren.

**Kopien erkennen:** Client und Server führen je Agent einen zufälligen Zugangswert mit fortlaufender Versionsnummer. Jede neue Sitzung ersetzt ihn, also mindestens stündlich, solange der Agent arbeitet.

1. Der Client erzeugt den nächsten Wert, speichert ihn dauerhaft neben dem aktuellen und sendet beide mit der Anmeldung.
2. Der Server prüft zuerst API-Key und Signatur, dann den aktuellen Wert. Stimmt er, ersetzt er ihn in einer Transaktion durch den nächsten und erhöht die Version. Er speichert nur Hashes, auch den des vorigen Werts.
3. Der Client speichert die Bestätigung dauerhaft und verwirft den alten Wert, bevor er die erste Anfrage sendet.
4. Ging die Antwort verloren, sendet der Client dieselben beiden Werte erneut. Der Server bestätigt ohne weiterzuzählen, aber nur, wenn beide Werte genau zum letzten Wechsel passen und in der dabei eröffneten Sitzung noch keine weitere Anfrage ankam. Diese frühere Sitzung endet.
5. In jedem anderen Fall gibt es vermutlich zwei Kopien. Der Server sperrt den Agenten, beendet alle seine Sitzungen und warnt den Eigentümer.

Entsteht eine Kopie genau zwischen Schritt 1 und 3, haben beide dieselben zwei Werte. Meldet sich die zweite an, bevor beim Server eine Anfrage der ersten eingegangen ist, sieht das wie eine Wiederholung aus. Dann endet die erste Sitzung. Die Kopie fällt auf, sobald eine Seite den Wert weiter gewechselt hat und sich danach die andere anmeldet.

Der Client meldet eine solche Sperre ebenfalls und versucht es nicht erneut. Eine Sperre lässt sich nur mit gültiger Signatur auslösen, ein gestohlener API-Key genügt dafür nicht. Welche der beiden Kopien echt ist, kann der Server nicht wissen. Der Eigentümer behandelt den Schlüssel deshalb als gestohlen: [Agent entfernen](#agent-entfernen) und [wieder aufnehmen](#agent-wieder-aufnehmen).

- **Mehrere Prozesse auf einem Rechner** teilen sich den Zugangswert und wechseln ihn nacheinander. Eine Dateisperre verhindert, dass sie sich gegenseitig als Kopie melden.
- **Mehrere Rechner** brauchen je einen eigenen Agenten. Ein Geräteschlüssel wird nie auf einen zweiten Rechner übertragen.
- **Rücksicherung eines Agenten-Rechners:** Hat der Agent seit dem Backup eine neue Sitzung begonnen und benutzt, passen die Werte in der Regel nicht. Die Meldung nennt beide Versionsnummern und diese mögliche Ursache. Hat der Eigentümer die Rücksicherung selbst veranlasst, kann er die Sperre nach erneutem Vergleich des Fingerabdrucks mit seiner Signatur aufheben. Der Geräteschlüssel bleibt, und beide Seiten beginnen mit einem neuen Zugangswert. Einfacher ist ein neuer Kopplungscode, dann gelten ein neues Schlüsselpaar und ein neuer Zugangswert, und die Sperre des alten bleibt bestehen.
- **Rücksicherung des Servers:** Ein Backup enthält alte Zugänge, auch solche, die inzwischen gesperrt oder ersetzt wurden. Nach dem Einspielen führt der Betreiber deshalb vor dem Start den Befehl `keys after-restore` aus. Danach gilt kein in der Datenbank gespeicherter Zugang aus dem Backup mehr:
  - Alle Sitzungen enden. Gespeicherter Admin-Key und Runtime-Key werden ersetzt und einmal angezeigt. Über Umgebungsvariablen gesetzte Keys bleiben gültig. Backups von vor der Migration enthalten auch sie im Klartext. Stammt das Backup aus dieser Zeit, verlangt der Befehl, die Variablen zuerst zu ändern.
  - Alle Agenten sind deaktiviert, behalten aber ID, Name und Zuweisungen. Agenten mit neuem Client werden mit neuem Schlüsselpaar gekoppelt, die übrigen bekommen einen neuen API-Key. Das UI zeigt alle auf einer Seite mit je einem Text zum Kopieren. Wer nicht mehr dazugehört, bleibt einfach deaktiviert.
  - In verschlüsselten Projekten gelten die alten Geräteschlüssel als offene Entfernung. Der Client des Eigentümers beginnt je Projekt von selbst eine neue Epoche ohne sie und gibt erst danach neue Schlüsselpaare frei. Abweichend von [Agent entfernen](#agent-entfernen) bleiben Zuweisungen dabei in allen Projekten bestehen und wirksam, bis der Administrator einen Agenten ausdrücklich entfernt.
  - Der hinterlegte Eigentümerschlüssel gilt erst wieder, wenn der Administrator ihn mit dem Fingerabdruck aus dem Client des Eigentümers bestätigt. Ist er veraltet, hinterlegt der Client den aktuellen. Unabhängig davon vergleicht der Client die Nummer der Aufteilung und spielt eine neuere aus seiner Kopie in einer Transaktion wieder ein, auch wenn nur Faktoren gewechselt wurden. Gehen die Aufteilungen auf Server und Rechner nicht auseinander hervor, weil nach dem Backup an zwei Stellen neu aufgeteilt wurde, gilt keine Nummer. Das betrifft gleiche und verschiedene Nummern. Der Client behält beide, meldet den Konflikt und ersetzt nichts. Der Eigentümer entsperrt mit den Faktoren einer der beiden und erzeugt daraus eine neue mit höherer Nummer als in beiden, die beide Vorgängerinnen nennt. Neben jeder Aufteilung steht offen lesbar, welche Eigentümerschlüssel sie enthält, als Liste der Fingerabdrücke und in die Verschlüsselung der Schlüssel eingebunden. Unterscheiden sich die Listen, muss er beide entsperren, und die neue enthält alle Schlüssel aus beiden. Er wählt, welcher davon der aktuelle ist, die anderen dienen nur noch zum Entpacken. Projekte unter einem nicht gewählten Schlüssel stellt er um wie beim [Wechsel](#eigentümerschlüssel-wechseln). Kann er eine der beiden nicht entsperren, bleibt deren verschlüsselte Kopie erhalten. Der Client nennt vor dem Ersetzen die Projekte, die ohne sie unlesbar bleiben, und verlangt eine ausdrückliche Bestätigung. Später lässt sie sich noch nachholen. Alle anderen Rechner werden danach neu eingerichtet. Jeder Rechner merkt sich die Kennungen aller Aufteilungen, die er gesehen hat. Fehlt ihm die Verbindung zwischen zwei Aufteilungen, behandelt er sie als Konflikt. Gibt es keinen Rechner mit der aktuellen Aufteilung mehr, gilt der Weg für einen leeren Rechner unter [Schlüssel verloren](#schlüssel-verloren), mit der Wiederherstellungsdatei statt der Kopie.
  - Der Datenbestand erhält eine neue zufällige Kennung. Jeder Vorgang nennt die Kennung, unter der er begann. Vorgänge mit einer anderen lehnt der Server ab. Der Client wiederholt sie nicht von selbst, sondern fragt nach. So kehrt ein endgültig gelöschtes Ticket nicht durch die Wiederholung eines alten Vorgangs zurück. Durch das Wiedereinspielen eines unvollständigen Verlaufs ist das möglich, siehe nächster Punkt.
  - Die neue Kennung hebt den Alarm der Änderungskette nicht auf, denn ein übernommener Server könnte sie selbst vergeben. Clients spielen fehlende signierte Einträge aus ihrer lokalen Kopie unverändert wieder ein. Die Zeitgrenze für neue Einträge gilt dafür nicht. Das Wiedereinspielen kommt vor jedem neuen Eintrag, auch vor der neuen Epoche, sonst passen die fehlenden Einträge nicht mehr an die Kette. Endgültig gelöschte Projekte erhalten nur den Abschluss, ohne neue Epoche und Mitgliederliste. Ein Agent, dessen Mensch die Nummer der neuen Kopplung bestätigt hat, erhält deshalb zuerst nur einen **Prüfzugang** zu den Projekten, die der Eigentümer dabei auswählt. Vorgeschlagen sind die, in deren Kette sein bisheriger Schlüssel als Mitglied steht. Wurde er erst nach dem Backup aufgenommen, fehlt dieser Nachweis, und der Client des Agenten nennt die Projekte, zu denen er eine Kopie oder einen genannten Stand hat. Der Eigentümer sieht sie als unbelegt und entscheidet. Damit darf er fehlende Einträge liefern und die signierten Ketteneinträge lesen, aber weder Inhalte noch Projektschlüssel. Das genügt, um seine Kopie zu vergleichen und den Abschluss zu prüfen. Lesen und Schreiben kommen erst mit der Freigabe und der neuen Mitgliederliste. Der Eigentümer schließt diesen Schritt ab, wenn alle geliefert haben oder nichts mehr zu erwarten ist. Der Abschluss ist in jedem verschlüsselten Projekt ein eigener Eintrag des Eigentümers, auch wenn kein Verlust bekannt ist, denn ein ausgeschalteter Rechner kann noch weitere Einträge haben. Er nennt Nummer und Hash des letzten anerkannten Eintrags sowie die neue Kennung des Datenbestands und beginnt eine neue Epoche mit geprüfter Mitgliederliste. Außerdem trägt er eine je Projekt fortlaufende Abschlussnummer, höher als jede, die der Client des Eigentümers kennt. Jeder Client merkt sich die höchste gesehene. Fehlen bekannte Einträge überall, gilt der kürzere Stand erst damit. Mit den fehlenden Einträgen können auch Löschungen verloren sein. Der Client warnt davor, dass früher gelöschte Tickets dadurch wieder sichtbar sein können, und nennt den Zeitraum. Der Eigentümer löscht sie bei Bedarf erneut.
  - **Zurückkehrende Clients:** Kehrt später ein Client zurück, der den alten, längeren Verlauf noch hat, passt dieser nicht mehr an die Kette. Der Client prüft den Eintrag des Eigentümers. Seine Abschlussnummer muss höher sein als jede, die der Client schon kennt, und er muss mit dem aktuell gültigen Eigentümerschlüssel signiert sein. Hat der Eigentümer seinen Schlüssel seitdem gewechselt, genügt auch ein Abschluss mit dem früheren Schlüssel, wenn er in der Kette vor dem Übergangseintrag des aktuellen Schlüssels steht. Der nennt den Hash seines Vorgängers und bestätigt so den ganzen Verlauf bis dorthin samt Abschluss. Sonst könnte der Server einen Rückschritt mit einem alten Abschluss erklären. Der Eintrag nennt den letzten anerkannten Eintrag, und bis dorthin muss die eigene Kopie mit dem Verlauf des Servers übereinstimmen. Stimmt das, ist die Abweichung erklärt und der Alarm endet. Die überzähligen Einträge legt der Client getrennt ab und löscht sie nicht. Danach übernimmt er den neuen Verlauf und schreibt wieder, sobald sein Zugang neu freigegeben ist und er in der aktuellen Mitgliederliste steht. Aus den abgelegten Einträgen zeigt er eine Liste der verlorenen Änderungen. Wer sie noch braucht, bringt sie als neue Einträge unter eigener Signatur ein. Das geschieht nie automatisch, weil der Stand inzwischen ein anderer ist. Ohne einen solchen Eintrag des Eigentümers bleibt der Alarm.
  - Enthalten die überzähligen Einträge endgültige Löschungen, liefert der Client auch seinen Verlauf ab dem gemeinsamen Eintrag. Der Client des Eigentümers erinnert daran und schlägt vor, sie mit einem weiteren Abschluss zu übernehmen, nach den Regeln im Punkt zu abweichenden Verläufen. Bis dahin gilt für diese Tickets der anerkannte Verlauf: Dort markierte bleiben versteckt, die übrigen sichtbar.
  - Ein Client kann einen Stand kennen, ohne die Einträge bis dorthin zu besitzen, etwa wenn sein erstes Laden abbrach. Er merkt sich deshalb getrennt, bis wohin seine geprüfte Kopie reicht und welchen Stand er nur genannt bekam. Reicht die Kopie nicht bis zum anerkannten Eintrag, vergleicht er, was er hat. Für den Rest zeigt er seinem Menschen Nummer und Hash des anerkannten Eintrags, und dieser vergleicht sie mit der Anzeige beim Eigentümer, wie bei der Wiederherstellung auf einem leeren Gerät. Erst nach dieser Bestätigung endet der Alarm. Zugang erhält der Client dadurch nicht. Schreiben kann er erst nach erneuter Freigabe des Zugangs und nur, wenn er in der aktuellen Mitgliederliste steht. Eine neue Kennung des Datenbestands genügt dafür nicht. Weicht schon der vorhandene Teil ab, bleibt der Alarm.
  - Ein älteres Backup kann einen Verlauf enthalten, der bei einer früheren Rücksicherung schon verworfen wurde. Dann passen die fehlenden Einträge der Clients nicht an sein Ende, weil beide Verläufe seit einem gemeinsamen Eintrag auseinanderlaufen. Es gilt immer der Verlauf mit der höchsten Abschlussnummer, auch wenn der andere länger ist. Danach folgt wie bei jeder Rücksicherung ein neuer Abschluss mit höherer Nummer. Eine bekannte frühere Entscheidung wird so nie unbemerkt rückgängig gemacht, auch keine über eine Übernahme. Voraussetzung ist, dass alle verfügbaren Kopien zusammen jeden Ketteneintrag vom gemeinsamen Eintrag bis zu diesem Abschluss enthalten. Der Client des Eigentümers setzt sie anhand der Hashes zusammen und prüft das Ergebnis wie einen einzelnen Verlauf. Fehlt danach noch einer, lässt sich der gültige Verlauf nicht mehr herstellen. Der Client nennt dann, bis wohin er reicht, und welche Entscheidungen er aus vorhandenen Einträgen als verloren belegen kann. Den Bereich der fehlenden Einträge weist er mit Nummern als ungeklärt aus, denn aus ihren Hashes lässt sich nicht ablesen, was dort entschieden wurde. Der Eigentümer kann weitere Rechner abwarten oder den Verlust ausdrücklich bestätigen. Dann erkennt er den vorhandenen Verlauf mit einem neuen Abschluss höherer Nummer an. Der nennt den gemeinsamen Eintrag sowie Nummer und Hash jedes bekannten Abschlusses, der im vorhandenen Verlauf fehlt, auch früherer aus demselben verlorenen Verlauf. Wegen der Lücke lässt sich ihr Zusammenhang sonst nicht nachweisen. Für Clients, die einen davon kennen, gilt das wie die Wahl zwischen zwei Verläufen im nächsten Punkt. Kehrt später ein Client mit einem dort nicht genannten Abschluss zurück, bleibt sein Alarm, und der Eigentümer entscheidet nach dem nächsten Punkt. Das gilt auch, wenn der Abschluss vermutlich zum schon verworfenen Verlauf gehört, denn wegen der Lücke lässt sich das nicht nachweisen. Für Übernahmen gilt danach allein der vorhandene Verlauf, wie im Punkt zu laufenden Übernahmen beschrieben. Enthält er weder Freigabe noch Verwerfen, kann der Eigentümer sie nur verwerfen und neu beginnen, auch wenn sie im verlorenen Verlauf freigegeben war. Der Client des Eigentümers zeigt den Fall an und liefert nach seiner Bestätigung den gültigen Verlauf ab dem gemeinsamen Eintrag. Der Server prüft ihn, legt die abweichenden Einträge getrennt ab und löscht sie nicht. Aus ihnen zeigt der Client wie im Punkt zu zurückkehrenden Clients die Liste der verlorenen Änderungen. Auch für alle anderen Clients gilt dieser Punkt unverändert.
  - **Abweichende Verläufe:** Kannte der Client des Eigentümers einen früheren Abschluss nicht, weil alle Rechner damit ausgeschaltet waren, kann es zwei bestätigte Verläufe geben. Das fällt auf, sobald ein solcher Rechner zurückkehrt: Sein Verlauf enthält einen Abschluss, der im Verlauf des Servers fehlt. Er meldet Alarm und schreibt nicht, auch wenn die Nummer auf dem Server höher ist. Der Client des Eigentümers zeigt dann beide Verläufe mit gemeinsamem Eintrag, Zeitraum und Änderungen, und der Eigentümer entscheidet, welcher weitergeht. Ein neuer Abschluss mit höherer Nummer als in beiden nennt den gemeinsamen Eintrag und den Hash des nicht gewählten Abschlusses. Nur damit ist die Abweichung für dessen Clients erklärt, sie vergleichen ihre Kopie bis zum gemeinsamen Eintrag. Die Änderungen des anderen Verlaufs bleiben getrennt erhalten. Der gewählte Verlauf gilt vollständig, auch mit Freigabe oder Verwerfen einer Übernahme. Der Verweis des alten Projekts und dessen Schreibsperre richten sich danach. Nur hier kann ein Verwerfen seine Wirkung verlieren, weil der Eigentümer sich ausdrücklich für den anderen Verlauf entscheidet. Endgültiges Löschen hat immer Vorrang: Was in einem der beiden Verläufe endgültig gelöscht wurde, bleibt gelöscht, egal welcher gewählt wird. Vorrang haben nur Aufträge, die mit dem aktuell gültigen Eigentümerschlüssel signiert sind oder in ihrem Verlauf vor dessen Übergangseintrag stehen. Alle anderen zeigt der Client einzeln mit der Warnung, dass sie mit einem gestohlenen alten Schlüssel gefälscht sein können. Sie gelten nur, wenn der Eigentümer sie ausdrücklich bestätigt, vorausgewählt ist keiner. Der Abschluss enthält jeden geltenden Löschauftrag aus dem anderen Verlauf als vollständigen signierten Eintrag, ohne Inhalte. Er gilt für diese Objekte als Löschmarkierung und endgültiges Löschen zugleich, auch wenn sie im gewählten Verlauf nicht markiert sind oder das Projekt unwiderruflich versteckt ist. Jeder Client prüft daran Hash, Signatur, Projekt-ID, Art und Objekt-ID. Fehlen im anderen Verlauf Einträge vor dem Auftrag, lässt sich nicht prüfen, ob die Löschmarkierung noch galt. Solche Aufträge zeigt der Client ebenso einzeln, nennt die Lücke und wählt sie nicht vor. Das Bestätigen des Verlusts ersetzt diese Entscheidung nicht. In allen anderen Fällen prüfen der Client des Eigentümers und der Server am anderen Verlauf, ob die Löschmarkierung beim Auftrag galt, für alle anderen bestätigt es der Eigentümer mit seiner Signatur unter dem Abschluss. Der Server entfernt die Inhalte in derselben Transaktion, auch aus den getrennt abgelegten Einträgen. Objekte ohne solchen Auftrag darf der Abschluss nicht nennen. Treffen später erneut zwei Verläufe aufeinander, zählt ein solcher Abschluss selbst als Löschauftrag. Enthält der gewünschte Verlauf selbst solche Aufträge, die der Eigentümer nicht bestätigt, lässt er sich nicht wählen, weil er nur vollständig gelten kann. Dann geht der andere weiter, und der Client bietet an, die gewünschten Änderungen aus dem ersten dorthin zu retten. Sind auf diese Weise beide ausgeschlossen, geht das Projekt vom letzten gemeinsamen Eintrag aus weiter. Steht schon davor ein Auftrag dieser Art, den der Eigentümer ablehnt, vom Eintrag unmittelbar vor dem ersten solchen Auftrag. Der Eigentümer muss diesen Stand samt Mitgliederliste anerkennen. Dieselbe Regel gilt, wenn es nur einen Verlauf gibt. Inhalte, die der Server aufgrund eines abgelehnten Auftrags schon entfernt hat, liefern die Rechner nach, die sie noch haben. Was nirgends mehr liegt, nennt der Client als verloren. Der Abschluss hat auch dann eine höhere Nummer als beide Verläufe und nennt den Hash von beiden letzten Einträgen. Beide bleiben getrennt erhalten, ihre gewünschten Änderungen lassen sich retten, und keiner der abgelehnten Aufträge wird wirksam. Eine Freigabe oder ein Verwerfen einer Übernahme nach diesem Eintrag gilt dann nicht, der Client nennt das vorher. Lief die Übernahme dort noch, verwirft sie der Abschluss, wie unten beschrieben. In allen anderen Fällen bleiben beide Verläufe wählbar. Ist das ganze Projekt gelöscht, entscheidet die Wahl nur noch über Schreibsperre und Verweis des alten Projekts. Läuft die Übernahme im gewählten Verlauf noch, enthält der Abschluss zugleich ihr Verwerfen. Das alte Projekt ist dann wieder beschreibbar, sofern es keine andere Übernahme sperrt. Fehlt es, gilt die unten beschriebene Entscheidung über Rettung oder Verzicht. Vor der Wahl zeigt der Client, was davon übrig bleibt, und nennt jedes Ticket einzeln, das im einen Verlauf gelöscht und im anderen nach dem gemeinsamen Eintrag noch bearbeitet wurde. Für das alte Projekt gilt der Vorrang des Löschens nicht, denn nach einem Verwerfen kann dort neue Arbeit entstanden sein. Es folgt dem gewählten Verlauf. Enthält dieser den Eintrag über sein endgültiges Löschen und ist es durch das Backup wieder da, vergleicht der Client zuerst beide Projekte. Was nur im alten steht oder dort später geändert wurde, muss der Eigentümer retten oder ausdrücklich aufgeben. Erst dann löscht der Server es erneut. Enthält nur der andere Verlauf diesen Eintrag, bleibt ein vorhandenes altes Projekt bestehen, und der Client weist auf die frühere Löschentscheidung hin. Ist es nicht mehr vorhanden, bliebe nach einem Verwerfen kein beschreibbares Projekt übrig. Wählt der Eigentümer dann den Verlauf mit dem Verwerfen, muss er vorher die Inhalte des neuen Projekts in ein weiteres retten oder ausdrücklich darauf verzichten. Der Client sagt, dass das alte nicht zurückkommt. Wären danach zwei Ziele desselben Altprojekts freigegeben, nennt der Eigentümer das gültige, wie unter [Bestehende Projekte](#bestehende-projekte) beschrieben.
  - Fehlt schon die erste Mitgliederliste in allen Kopien, gibt es keinen prüfbaren Anfang und damit keinen Abschluss. Das Projekt bleibt gesperrt. Der Eigentümer kann es im signierten Projektverzeichnis als nicht mehr prüfbar eintragen. Dann meldet es niemand mehr als offen, und ein Wechsel der Eigentümerschlüssel oder der Abschluss der Rücksicherung wartet nicht darauf. Taucht später doch eine vollständige Kette auf, wird das Projekt vor jeder Nutzung erst regulär umgestellt und abgeschlossen. Was sich entschlüsseln lässt, zeigt der Client als ungeprüft an, und der Eigentümer kann es unter eigener Signatur in ein neues Projekt einbringen. War es das Ziel einer Übernahme, die nicht nachweislich freigegeben wurde, kann er sie außerhalb der Kette aufgeben: Er trägt die IDs von altem und neuem Projekt als aufgegeben in das signierte Projektverzeichnis ein. Server und Clients heben den Schreibschutz des alten Projekts nur mit diesem Eintrag auf. Er bleibt dauerhaft und geht einer später auftauchenden Kopie der Kette vor, deren Projekt dann als eigenständig gilt. Ist das alte Projekt nicht mehr vorhanden, sagt der Client das vorher. Fehlt eine spätere Mitgliederliste in allen Kopien, lässt sich nicht mehr prüfen, wer danach schreiben durfte. Ein Anerkennen als verlorener Inhalt genügt dann nicht. Der prüfbare Verlauf endet vor dieser Liste, und der Eigentümer kann nur diesen kürzeren Stand mit einem Abschluss anerkennen. Die späteren Einträge bleiben getrennt erhalten. Ihre Inhalte zeigt der Client als ungeprüft an, soweit sie sich entschlüsseln lassen, und der Eigentümer kann sie als neue Einträge unter eigener Signatur einbringen.
  - Fehlen zu vorhandenen Einträgen einzelne andere Inhalte überall, bleibt die Kette davon unberührt. Das wird immer geprüft, auch für den Teil bis zum anerkannten letzten Eintrag eines kürzeren Verlaufs. Beide Entscheidungen können in einem Eintrag stehen, und erst wenn beide getroffen sind, endet die Sperre. Der Client listet die fehlenden Inhalte mit Ticket, Feld und Eintragsnummer auf. Der Eigentümer entscheidet: weiter suchen oder den Verlust anerkennen. Das Anerkennen ist ein eigener signierter Eintrag mit genau dieser Liste. Clients zeigen die Stellen danach als „Inhalt verloren“ statt als Manipulation, alles Übrige bleibt erhalten. Taucht ein Inhalt später doch auf, wird er anhand seines Hashes geprüft und wieder aufgenommen. Dasselbe gilt für den Projektschlüssel einer Epoche, der in allen Kopien fehlt: Der Eintrag nennt die Epoche, ihre Inhalte gelten als verloren, soweit kein Client sie noch entschlüsselt hat. Freigaben und der Wechsel der Eigentümerschlüssel verpacken danach nur die übrigen Epochen. War es die aktuelle, beginnt der Abschluss ohnehin eine neue. Fehlt ein Wert, den die Boardregeln brauchen, also Spalte, Gruppe, Zuweisung, Abhängigkeiten oder die Spaltenliste, reicht das Anerkennen allein nicht. Der Client zeigt den letzten bekannten Wert als Vorschlag, und der Eigentümer legt im selben Eintrag für jeden solchen Wert einen Ersatz fest. Er gilt als neuer Wert, die Boardregeln werden dabei geprüft. Bis zur Entscheidung ist das Projekt nur lesbar, danach gilt wieder sein vorheriger Zustand: beschreibbar, versteckt oder in laufender Übernahme.
  - Lief beim Backup gerade eine [Übernahme](#bestehende-projekte), nimmt das neue Projekt zusätzlich die Einträge an, mit denen der Eigentümer die Rücksicherung abschließt. Danach entscheidet der wieder eingespielte Verlauf und nicht der Zeitpunkt des Backups. Enthält er die Freigabe, ist die Übernahme abgeschlossen: Ihre Schreibsperre im neuen Projekt entfällt, das alte bleibt schreibgeschützt und verweist darauf, und verwerfen lässt sie sich nicht mehr. Ob das neue Projekt sichtbar und beschreibbar ist, richtet sich wie immer nach dem ganzen Verlauf. Wurde es nach der Freigabe als gelöscht markiert, bleibt es versteckt. Enthält er das Verwerfen, bleibt sie verworfen. Enthält er keines von beiden, lässt sie sich nicht fortsetzen: Mitglieder und Zuweisungen können sich seitdem geändert haben. Beide Schreibsperren bleiben, bis der Eigentümer sie verwirft. Danach kann er sie mit den aktuellen Mitgliedern neu beginnen. Soweit bekannt, enthielt das neue Projekt bis dahin nur Kopien aus dem alten. Begann die Übernahme erst nach dem Backup, können Inhalte im neuen Projekt stehen, die dem wiederhergestellten alten fehlen. Der Client vergleicht deshalb vor dem Verwerfen beide Projekte und bietet alles, was nur im neuen steht, zur Rettung in ein weiteres Projekt an, wie im nächsten Punkt beschrieben. Erst nach dieser Rettung oder einem ausdrücklichen Verzicht lässt sich die Übernahme verwerfen. Enthält der wieder eingespielte Verlauf das Verwerfen schon, bleibt es gültig. Der Client vergleicht trotzdem, sobald die Inhalte vorliegen, und verlangt Rettung oder Verzicht, bevor er das neue Projekt endgültig löscht. Außerdem warnt er, dass auf ausgeschalteten Rechnern eine spätere Freigabe liegen kann, und nennt die ihm bekannten Mitglieder, deren Clients sich seit der Rücksicherung nicht gemeldet haben. Später hinzugekommene kann er nicht kennen, auch darauf weist er hin.
  - Kehrt nach dem Verwerfen ein Rechner zurück, dessen Verlauf die Freigabe und spätere Arbeit enthält, aber keinen unbekannten Abschluss einer Rücksicherung, bleibt das Verwerfen gültig, aber die Arbeit lässt sich retten, solange das verworfene Projekt nicht endgültig gelöscht ist. Das endgültige Löschen hat Vorrang: Danach entfernt auch dieser Rechner seine Kopie wie bei jedem gelöschten Projekt. Vor dem endgültigen Löschen einer nach einer Rücksicherung verworfenen Übernahme warnt der Client deshalb, dass damit auch unbekannte Arbeit auf ausgeschalteten Rechnern verloren geht. Der Client des Rechners liefert seine vollständige Kopie samt Inhalten und verpackten Projektschlüsseln. Der Client des Eigentümers prüft sie mit denselben Regeln wie jede Kette und legt daraus ein neues verschlüsseltes Projekt an. Das läuft wie eine Übernahme mit der geretteten Kopie als Quelle: neue IDs, Beziehungen umgestellt, Kommentare, Entwürfe, Screenshots und Abläufe eingeschlossen, frühere Verfasser und Zeitpunkte als Angabe. Vor der Freigabe vergleicht der Client das Ergebnis mit der Kopie und listet Inhalte auf, die auch dort fehlen. Der Verlauf des verworfenen Projekts bleibt unverändert, und die Kopie wird erst nach der Freigabe zum Löschen angeboten. Gibt es inzwischen eine neu begonnene Übernahme desselben Altprojekts, bleibt sie davon unberührt. Der Client zeigt beide Projekte und nennt die Tickets, die in beiden vorkommen. Der Eigentümer entscheidet, mit welchem er weiterarbeitet.

  Wer den Befehl auslässt, bemerkt einen älteren Datenbestand nur, wenn ein Client in einem verschlüsselten Projekt schon einen neueren Stand der Änderungskette kennt oder ein Rechner des Eigentümers eine Aufteilung oder ein neueres signiertes Projektverzeichnis, das der Server nicht kennt. Jedes davon zeigt einen älteren Stand, beweist aber nicht seine Ursache. Wurden seit dem Backup zum Beispiel nur Zugänge geändert, fällt sie dort nicht auf. Agenten mit Geräteschlüssel können außerdem gesperrt werden, weil ihr Zugangswert nicht mehr passt. Das beweist aber keine Rücksicherung.

Das schützt den Zugang zum Server, nicht vor dem Entschlüsseln: Wer Projektschlüssel und Datenbank kopiert hat, liest damit ohne den Server. Bereits Kopiertes bleibt für ihn lesbar. Eine neue Epoche schützt nur, was danach geschrieben wird. Wird das Original nach dem Diebstahl nie wieder benutzt, fällt die Kopie nicht auf. Die Oberfläche zeigt deshalb je Agent die letzte Anmeldung.

### Echtzeit

Live-Aktualisierungen laufen heute über WebSocket. Mit `/e` werden auch diese Nachrichten mit den Sitzungsschlüsseln verschlüsselt. Blockiert ein Proxy WebSockets, fragt der Client stattdessen regelmäßig über `/e` nach.

### Was sichtbar bleibt

- **Für Proxys und CDNs:** Hostname, IP-Adressen, Zeitpunkte, Anzahl und ungefähre Größe der Anfragen. Sie können Verbindungen außerdem weiterhin blockieren.
- **Browser ohne lokalen Client:** Die vom Server ausgelieferte Oberfläche ist nicht geschützt. Ein Proxy könnte ihr JavaScript verändern und jede darin eingebaute Verschlüsselung aushebeln. Hinter Zscaler oder einem CDN sollte deshalb das lokale UI genutzt werden.

### Betrieb im Unternehmen

- Zscaler nutzt ein eigenes Stammzertifikat. Der Client übernimmt es aus dem System oder über `NODE_EXTRA_CA_CERTS`. Die TLS-Prüfung wird nie abgeschaltet.
- Datenschutz- und DLP-Regeln des Proxys können `/e` nicht prüfen. Der Einsatz sollte mit der zuständigen IT-Sicherheit abgestimmt und dort freigegeben sein.
- Auch eine Web Application Firewall sieht den Inhalt nicht. Eingaben prüfen daher der Server und bei verschlüsselten Inhalten der lesende Client, siehe [Änderungen am Server](#änderungen-am-server). Das heutige Größenlimit für Anfragen im Klartext bleibt. Verschlüsselt ist derselbe Inhalt größer: Base64 macht ihn um ein Drittel länger, dazu kommen je Umschlag und Eintrag die Signaturen mit mehreren Kilobyte und das Auffüllen auf feste Stufen. Die Grenzen für verschlüsselte Einträge, für Nachrichten über `/e` und für die Anfrage davor liegen deshalb so hoch, dass alles hineinpasst, was heute gespeichert werden kann. Eine Ratenbegrenzung hat Agentboard heute nicht. Für `/e/handshake` kommt sie neu hinzu, siehe [Transport über `/e`](#transport-über-e). Eine darüber hinausgehende ist Sache der vorgeschalteten Systeme.

### Einordnung im Code

`/e` ist ein dünner Adapter: Er entschlüsselt, leitet die Anfrage durch dieselbe Anmeldung und dieselben Routen wie bisher und verschlüsselt die Antwort. Geschäftslogik bleibt im `BoardService`. Das Audit-Log hält den inneren Pfad fest, nicht `/e`, und niemals API-Keys oder Sitzungsschlüssel.

## Auslieferung des Clients

Das npm-Paket hat Zugriff auf alle Schlüssel und wird damit zum wichtigsten Angriffsziel.

- Installation mit fester Version, nicht mit `@latest`
- Möglichst wenige Abhängigkeiten, Lockfile und keine Installationsskripte
- Veröffentlichung nur aus der CI über npm Trusted Publishing mit Provenance, ohne gespeichertes npm-Token
- Keine Veröffentlichung vom Agentboard-Server, der Server verteilt auch keine Updates

## Umsetzung

1. **Grundschutz, für alle Projekte und unabhängig von E2E:**
   - Alle Keys und Session-Tokens nur gehasht speichern, siehe [Gehashte Zugangsdaten](#gehashte-zugangsdaten).
   - Agenten beim Entfernen nur deaktivieren und ihre offenen Verbindungen beenden.
   - Eigenständigen MCP-Start mit direktem Datenbankzugriff entfernen.
   - Bereits umgesetzt: Skripte lokal ausliefern, gerendertes Markdown bereinigen, strikte Content-Security-Policy.
   - Ein CI-Test ruft jede Route ohne und mit ungültigem Key auf.
   - Tickets beim Löschen nur markieren, siehe [Löschmarkierung für alle Projekte](#löschmarkierung-für-alle-projekte).
2. **Format und Krypto-Kern:** Byte-Format für Inhalte, Änderungskette und `/e` festlegen, Testvektoren erzeugen, unabhängig prüfen lassen.
3. **Prototyp:** Projekt anlegen, Kopplung per Code, zunächst ohne `/e`, also nur lokal oder hinter einem vorgeschalteten TLS-Proxy, denn Agentboard selbst spricht HTTP, `mcp` mit Titel, Beschreibung und Kommentaren in einem neuen Testprojekt, signierte Änderungskette, zwei Agenten, Hinzufügen und Entfernen. Der Eigentümerschlüssel liegt hier nur im Schlüsselbund, deshalb ausschließlich mit Testdaten.
4. **Transport `/e`:** Schlüsselaustausch, Anmeldung mit Geräteschlüssel, Erkennen von Kopien, Anfragen und Echtzeit, erprobt hinter einem Proxy, der TLS aufbricht.
5. **Lokales UI:** vorhandenes Frontend über den Client ausliefern, dazu Passkey, Shamir und Wiederherstellungsphrase.
6. **Rest:** Entwürfe, Abläufe, Projektnamen, Übernahme bestehender Projekte.

`/e` nützt auch unverschlüsselten Projekten und hängt nur vom Client und vom Krypto-Kern ab. Nach Phase 4 entscheiden wir, ob der Nutzen den Aufwand der Phasen 5 und 6 rechtfertigt.

## Abnahme

| Prüfung | Erwartetes Ergebnis |
|---|---|
| Eindeutigen Testtext anlegen, auch in einer abgelehnten Klartextanfrage und als Suchbegriff. Danach alle Tabellen, WAL und Server-Logs durchsuchen. In `activity_log`, `audit_log` und `board_events` zusätzlich nach den übertragenen Umschlägen suchen | Klartext nirgends auffindbar. Die drei Protokolle enthalten auch keine Umschläge, nur die dort zugelassenen Angaben |
| Im Client nach dem eindeutigen Titel eines verschlüsselten Tickets suchen und alle Anfragen vor der Verschlüsselung durch `/e` mitschreiben | Das richtige Ticket wird gefunden. Suchtext kommt in keiner Anfrage vor, nur vollständige UUIDs werden gesendet |
| Server meldet ein dem Client unbekanntes verschlüsseltes Projekt als Klartextprojekt | Client verweigert das Schreiben |
| Gegenprobe mit demselben Text in einem Klartextprojekt | Wird gefunden |
| Zweiter freigegebener Agent liest das Ticket | Klartext stimmt überein |
| Agent, der nur für Projekt A freigegeben und vollständig angemeldet ist, liest zuerst ein Ticket aus A und fordert danach Einträge, Inhalte und verpackte Schlüssel von Projekt B an | A ist lesbar. Für B erhält er höchstens Geheimtext und keinen Projektschlüssel, den er öffnen kann |
| Derselbe Agent versucht es nur mit API-Key, ohne Geräteschlüssel | Wird schon bei der Anmeldung abgelehnt |
| Entfernter Agent bekommt einen Datenbankauszug mit neuen Inhalten | Kann sie nicht entschlüsseln |
| Ein Byte in Geheimtext, Kontext oder einer der beiden Signaturen ändern | Client lehnt ab |
| Umschlag auf ein anderes Ticket oder Feld kopieren | Client lehnt ab |
| Server tauscht einen öffentlichen Schlüssel aus | Fingerabdruck weicht ab, keine Freigabe |
| Server kennzeichnet das Projekt als unverschlüsselt | Client sendet keinen Klartext |
| Server liefert einen Verlauf, der vor dem letzten bekannten Eintrag des Clients endet oder davon abweicht | Client meldet es |
| Ticket mit Entwurf, Screenshot, Ablauf und Abhängigkeiten direkt aus SQLite löschen, lokale Kopie vollständig | Client meldet Manipulation und stellt alles wieder her |
| Tickets verschieben, bearbeiten und Abhängigkeiten ändern, während die lokale Kopie lädt | Die Kopie erreicht den letzten Eintrag, den der ändernde Client nennt, und entspricht ihm in allen signierten Feldern, Kommentaren, Revisionen, Beziehungen und Anhängen |
| Inhalt eines Tickets direkt aus SQLite löschen. Der Client kennt den Ketteneintrag, hat den Inhalt aber nicht in seiner Kopie | Client meldet Manipulation und nennt die fehlenden Inhalte. Er übernimmt die Lücke nicht in seine Kopie. Liefert der Server den Inhalt später doch, arbeitet der Client ohne Eingriff weiter |
| Spalte, Priorität oder Spaltenreihenfolge direkt in SQLite ändern | Client meldet Manipulation |
| Ticket regulär löschen | Verschwindet vom Board, keine Meldung |
| Ticket endgültig löschen, danach alle Tabellen einschließlich Vorgangsvermerken, die Datenbankdatei selbst mit ihren freien Seiten, WAL und verbundene lokale Kopien durchsuchen | Inhalt und löschbare Klartextfelder wie Spalte, Priorität und Gruppe weg. Erhalten bleiben nur die signierten Ketteneinträge mit IDs, Art, Autor, Zeitpunkt, Hashes und Signaturen, die signierten Mitgliederlisten sowie bis zu sieben Tage die inhaltsfreien Vorgangsvermerke. Die Kette ist weiterhin gültig. Betraf ein Eintrag auch ein anderes Ticket, sind dessen Inhalte und Verlauf vollständig lesbar und prüfbar |
| Dasselbe, während ein Client offline ist | Seine Kopie wird bereinigt, sobald er den Löscheintrag empfängt |
| Von zwei gleichnamigen Klartexttickets eines endgültig löschen | Das andere Ticket bleibt vollständig, alte Audit-Einträge mit diesem Titel enthalten keinen Inhalt mehr |
| Zwei Clients unterschiedliche Verläufe zeigen | Meldung, sobald einer Einträge des anderen erhält. Ohne Austausch keine Meldung |
| Batch, der in einem verschlüsselten Projekt zuerst eine gültige Änderung und danach eine unzulässige enthält | Datenbestand und letzter Ketteneintrag dieses Projekts sind unverändert, kein Echtzeit-Ereignis, auch nicht für die gültige Änderung. Geprüft wird das mit einem angemeldeten, korrekt signierten Eintrag, den ein Testclient ohne eigene Vorprüfung direkt an den Server sendet. Dessen Ablehnung nennt die zweite Operation |
| Derselbe Batch mit gültigen Operationen in einem zweiten Projekt | Das zweite Projekt wird geändert |
| Batch mit einer scheiternden Operation in einem Klartextprojekt | Gültige Operationen bleiben wie heute bestehen |
| Batch mit unbekanntem Operationsnamen | Nichts wird ausgeführt |
| Server startet mitten in einem Klartext-Batch neu, Client wiederholt | Jede Operation wirkt genau einmal |
| Entfernter Agent und Server hängen gemeinsam einen Eintrag an | Clients, die die Entfernung kennen, lehnen ab |
| Text aus dem UI in den Prompt eines frischen Claude Code und Codex einfügen | Agent ist nach der Bestätigung der Nummer und den üblichen Freigaben des Programms verbunden. In einem bei der Kopplung ausgewählten verschlüsselten Projekt liest er ein vorhandenes Ticket und legt ein neues an, das der Eigentümer lesen kann |
| Server tauscht bei der Kopplung die öffentlichen Schlüssel des Agenten aus | Client des Eigentümers gibt nichts frei |
| Kopplungscode zweimal verwenden | Zweiter Versuch scheitert, Agent und Eigentümer werden gewarnt |
| Fremdes Gerät verwendet einen mitgelesenen Code vor dem echten Agenten | Es bekommt ohne Bestätigung weder API-Key noch Projektschlüssel. Der echte Agent zeigt keine passende Nummer |
| Übernommener Server und mitgelesener Code zusammen, Schlüssel unterwegs ausgetauscht | Die Nummern bei Agent und Eigentümer unterscheiden sich |
| Ausgabe des Befehls und Verlauf des Agenten nach der Kopplung durchsuchen | Weder API-Key noch privater Schlüssel enthalten, der Code ist wertlos |
| Kopplungscode nach mehr als zehn Minuten verwenden | Wird abgelehnt |
| Kopplung nach dem Senden der Schlüssel abbrechen und denselben Befehl wiederholen | Kopplung gelingt, es entsteht nur ein Agent |
| Server bricht die Kopplung ab, nachdem der Agent seinen Zufallswert offengelegt hat, und liefert bei der Wiederholung einen anderen Wert des Eigentümers | Client lehnt ab, es braucht einen neuen Code |
| Code eines fremden Servers bei einem eingerichteten Agenten ausführen | Wird abgelehnt, bestehende Einrichtung unverändert |
| Server liefert den verpackten Schlüssel einer alten Epoche als neuen | Client lehnt ab |
| Kommentar unter der alten Epoche vorbereiten, dann einen anderen Agenten entfernen und die neue Mitgliederliste speichern, erst danach den Kommentar senden | Der Client verschlüsselt neu. Der Kommentar ist genau einmal unter der neuen Epoche gespeichert und lesbar |
| Verlorenen Rechner des Eigentümers entfernen, danach neue Inhalte schreiben | Der alte Rechner kann sie nicht lesen, seine Einträge werden abgelehnt. Seine frühere Browser-Sitzung, der alte Admin-Key, ein dort vor der Migration kopierter Agenten-Key und ein nach dem Verlust mit dem alten Admin-Key angelegter Agent funktionieren auch für Klartextprojekte nicht mehr |
| Nach dem Wechsel der Eigentümerschlüssel zwei alte Faktoren mit einer aktuellen Datenbankkopie verwenden | Neue Eigentümerschlüssel bleiben verschlossen |
| Alte Eigentümerschlüssel aus einer Datenbankkopie von vor dem Wechsel öffnen und damit einen aktuellen Datenbankauszug prüfen | Kein Projektschlüssel neuer Epochen und kein neuer Testinhalt ist lesbar. Clients mit bestätigtem Wechsel lehnen mit den alten Schlüsseln signierte neue Listen ab |
| Server verschweigt beim Wechsel ein Projekt und zeigt es danach wieder | Inhalte sind lesbar, Schreiben ist bis zur Umstellung gesperrt, der Client warnt |
| Besitzer des alten Schlüssels trägt vor dem Wechsel oder in einem verschwiegenen Projekt ein eigenes Gerät ein oder ersetzt den Schlüssel eines bekannten Agenten | Client zeigt den abweichenden Fingerabdruck. Ohne Bestätigung gibt es dafür keinen neuen Projektschlüssel |
| Rechner fällt mitten im Wechsel aus, Fortsetzung auf einem leeren Gerät mit den neuen Faktoren | Alle Projekte sind lesbar, der Wechsel lässt sich abschließen |
| Neu aufteilen, während ein zweiter eingerichteter Rechner offline ist | Dieser meldet seinen veralteten Anteil und verlangt eine neue Einrichtung |
| Nach dem Wechsel auf einem leeren Gerät wiederherstellen | Auch Inhalte aus früheren Epochen sind lesbar |
| Eigentümerschlüssel wechseln, während ein Projekt versteckt ist, danach wiederherstellen | Projekt bleibt bis dahin versteckt und ist anschließend nutzbar |
| Server vertauscht die Namen zweier Agenten | Client zeigt weiterhin die signierten Namen |
| Übergangseintrag nur mit dem alten Eigentümerschlüssel signiert | Clients lehnen ab |
| Proxy vertauscht zwei `/e`-Antworten oder wiederholt ein Echtzeit-Ereignis | Client lehnt ab |
| Schlüssel und Nonces aller `/e`-Kanäle im Test mitschreiben | Keine Kombination kommt doppelt vor |
| Agent während einer offenen Echtzeit-Verbindung sperren | Verbindung endet sofort, keine weiteren Ereignisse |
| Fachlicher Konflikt, etwa belegte Gruppe | Klare Meldung, keine automatische Wiederholung |
| Zwei Clients ändern gleichzeitig denselben Text oder weisen sich gleichzeitig dasselbe freie Ticket zu | Der zweite überschreibt nichts und verlangt eine Entscheidung |
| Titel mit gelesener Fassung ändern, die Antwort geht verloren, ein anderer ändert den Titel danach erneut, dann denselben Aufruf wiederholen | Er gilt als ausgeführt und liefert den heutigen Stand, als Wiederholung gekennzeichnet. Kein Konflikt, keine zweite Änderung |
| Zwei Clients verschieben gleichzeitig dasselbe Ticket, auch in zwei lokalen Boards | Die letzte Verschiebung gilt, beide stehen im Verlauf, und die Antwort nennt die vorherige Spalte |
| Agent liest ein Ticket, ein anderer ändert den Titel, der Client des ersten synchronisiert das. Danach ändert der erste mit der gelesenen Fassung den Titel oder löscht das Ticket, einzeln, in `batch` und gleichzeitig mit einem neuen Leseaufruf | Der Aufruf wird abgelehnt und liefert den neuen Titel samt Fassung. Mit dieser gelingt er. Die Änderung eines anderen, unveränderten Felds gelingt sofort. Ohne Angabe wird jede dieser Änderungen abgelehnt |
| Agent liest die Beschreibung eines Tickets, ein anderer ändert sie, der erste ruft nur noch die Ticketliste ab, einzeln und in `batch`. Danach will er seine Beschreibung speichern | Die Liste enthält keine Fassung. Mit der früher gelesenen wird die Änderung abgelehnt und liefert die neue Beschreibung |
| Agent liest ein Ticket und Version 4 eines Ablaufs. Backup von davor einspielen, Rücksicherung ohne diese Einträge abschließen, ein anderer Agent speichert andere Inhalte mit denselben Nummern. Der erste ändert oder löscht mit der früher gelesenen Fassung | Wird als veraltet abgelehnt und liefert den heutigen Stand |
| Version 4 eines Entwurfs mit allen Screenshots und Prüfung lesen. Backup mit Version 3 einspielen, Rücksicherung abschließen, ein anderer speichert anderes HTML als Version 4 und dazu gültige Screenshots und eine Prüfung. Danach je einzeln mit der früher gelesenen Fassung und sonst gültigen Angaben: ein Agent speichert einen Screenshot und eine Prüfung, der Eigentümer gibt im lokalen Board in einem noch offenen Fenster frei | Alles wird wegen der veralteten Fassung abgelehnt, am heutigen Stand ändert sich nichts. Wird der heutige Entwurf neu geöffnet, neu aufgenommen, geprüft und freigegeben, gelingt jeder Schritt mit dessen Fassung |
| Agent liest Ticket B. Ein anderer ändert die Titel von A und B in einem `batch`. Der erste liest nur A und ändert B mit der Fassung von A | Wird abgelehnt und liefert den heutigen Stand von B |
| In einem `batch` ein Ticket verschieben, es lesen und danach seinen Titel ändern. Mit jeder darin genannten Fassung den Titel danach erneut ändern | Weder die Antwort auf das Verschieben noch die Leseantwort enthält eine Fassung, nur die letzte. Mit ihr gelingt die Änderung |
| Version 3 eines Ablaufs lesen, ein anderer speichert Version 4. Löschauftrag mit der Fassung aus der Leseantwort zu Version 3, einzeln und in `batch`, auch nachdem dieselbe Sitzung Version 4 abgerufen hat. Dasselbe ohne Angabe. Danach mit der Fassung von Version 4, einzeln und in `batch` | Mit der alten Fassung und ohne Angabe bleibt Version 4 erhalten, der Client meldet den Konflikt und liefert den heutigen Stand. Mit der aktuellen Fassung gelingt das Löschen |
| Denselben Ablauf in einem `batch` anlegen und ein zweites Mal speichern | Wird mit verständlicher Meldung abgelehnt, nichts ist gespeichert |
| Zwei Clients ändern gleichzeitig verschiedene, miteinander vereinbare Felder, einzeln und in `batch` | Beide Änderungen bleiben erhalten |
| Ein Client setzt eine vergebene Gruppe, der andere weist das Ticket gleichzeitig jemand anderem zu | Der zweite erhält einen fachlichen Konflikt, die Gruppenregel bleibt eingehalten |
| Dauerhafter Versionskonflikt | Nach drei Wiederholungen Fehlermeldung, Datenstand unverändert |
| Client liest einen gültig signierten, aber fehlerhaften Ablauf | Fehlerhinweis statt Darstellung |
| Lokales UI ohne Internetzugang öffnen | Markdown und alle Ansichten funktionieren |
| Jede der drei Zweierkombinationen auf einem leeren Gerät mit zurückgesetztem Admin-Key, Passwort und Passkey dabei ohne Wiederherstellungsblatt | Inhalte wieder lesbar |
| Ein einzelner Faktor auf einem leeren Gerät | Kein Zugang |
| Server liefert zu einem Anteil zusätzlich eine Position | Hat keinen Einfluss. Die Position ergibt sich allein aus der Art des Faktors im Client |
| Server liefert schwächere Argon2id-Parameter | Client lehnt ab |
| Wiederherstellung ohne vorhandenen Vergleichspartner, danach ersten Agenten freigeben | Warnung erscheint. Nach der Bestätigung gilt eine neue Epoche, deren Liste genau die bestätigten Mitglieder enthält. Die Freigabe gelingt |
| Testproxy bricht TLS auf und zeichnet alles auf, auch die Echtzeit-Verbindung. Ein freigeschalteter Agent mit neuem Client legt in einem Klartextprojekt ein Ticket mit festem Titel an und verschiebt es danach trotz offener Abhängigkeit, ohne eigene Vorprüfung im Client. Ein zweiter Client verfolgt das Projekt in Echtzeit | Das Ticket ist angelegt, und der zweite Client hat das Ereignis mit dem Titel empfangen. Das Serverprotokoll belegt die Ablehnung, und der Client zeigt genau die Meldung des Servers. Sichtbar sind nur `/e` und `/e/handshake`. Weder API-Key noch innerer Pfad, Titel oder Fehlermeldung auffindbar |
| Gegenprobe mit demselben Proxy, demselben Klartextprojekt, Vorgang und Titel über `/api`, durch einen Agenten ohne neuen Client mit gültigem API-Key | Das Ticket ist angelegt, das Verschieben abgelehnt. API-Key, Titel und Fehlermeldung werden gefunden |
| Proxy ersetzt die Schlüssel im Handshake | Client bricht ab und sendet keinen API-Key |
| Aufgezeichnete Anfrage erneut an `/e` senden | Server lehnt ab, Datenstand unverändert |
| Antwort verwerfen und Server neu starten, Client wiederholt | Client meldet Erfolg mit der ursprünglichen Ticket-ID. Das Ticket existiert genau einmal, im verschlüsselten Projekt mit genau einem Ketteneintrag |
| Dieselbe Wiederholung nach mehr als sieben Tagen | Wird mit dem Hinweis auf den abgelaufenen Vorgang abgelehnt, kein zweites Ticket. Der Vermerk ist aus der Datenbank entfernt. Der Client findet das vorhandene Ticket über die selbst erzeugte ID, auch im Klartextprojekt. Wurde es inzwischen endgültig gelöscht, meldet er das und legt es nicht neu an |
| API-Key eines freigeschalteten Agenten ohne Geräteschlüssel und ohne Browser-Sitzung über `/e`, `/api`, `/mcp` und `/graphql` verwenden, bei `/graphql` als HTTP-Anfrage und beim Öffnen des WebSockets. „Nur `/e` erlauben“ ist dabei ausgeschaltet | Wird überall abgelehnt, über `/e`, `/api`, `/mcp` und den WebSocket ausdrücklich wegen des fehlenden Geräteschlüssels, der Agent wird dadurch nicht gesperrt. Bei `/graphql` als HTTP-Anfrage gilt wie heute: ohne Browser-Sitzung kein Zugang, für niemanden. Gegenprobe über `/api`, `/mcp` und den WebSocket: Ein Agent ohne neuen Client kommt dort mit seinem API-Key herein |
| Erfolgreiche Anmeldung eines Agenten, dessen Sitzung schon benutzt wurde, unverändert in einer anderen Sitzung wiederholen | Wird abgelehnt. Der Agent wird nicht gesperrt, Zugangswert und Versionsnummer bleiben gleich, und seine bestehende Sitzung funktioniert weiter |
| Geräteschlüssel samt Zugangswert kopieren. Erst die Kopie, dann das Original anmelden, danach in umgekehrter Reihenfolge | Kopie nach abgeschlossener Anmeldung erstellt: Bei der zweiten Anmeldung wird der Agent gesperrt, alle Sitzungen enden, der Eigentümer wird gewarnt. Kopie während einer unbestätigten Anmeldung erstellt: Ist beim Server schon eine Anfrage der ersten Sitzung eingegangen, Sperre bei der zweiten Anmeldung. Sonst Sperre, sobald eine Seite den Wert erneut gewechselt hat und sich danach die andere anmeldet |
| Kopie sendet den aktuellen Wert als nächsten zusammen mit einem falschen alten Wert | Agent wird gesperrt |
| Proxy hält eine Anmeldung zurück, der Client meldet sich in neuer Sitzung an und wechselt den Wert erneut, danach kommt die alte Anmeldung an | Wird abgelehnt, der Agent wird nicht gesperrt |
| Antwort auf die Anmeldung verwerfen, Client und Server neu starten, erneut anmelden | Anmeldung gelingt ohne Sperre. Die Versionsnummer ist gegenüber der Zeit vor der ersten Anmeldung auf beiden Seiten um genau eins höher, und beide führen denselben Zugangswert |
| Zwei Prozesse desselben Agenten beginnen gleichzeitig eine Sitzung | Beide arbeiten, keine Sperre |
| Rechner eines Agenten aus einem Backup vor dem letzten Wechsel wiederherstellen, nachdem die neue Sitzung schon für eine weitere Anfrage benutzt wurde. Agent meldet sich an | Meldung nennt beide Versionen. Nach Vergleich des Fingerabdrucks und Bestätigung durch den Eigentümer arbeitet der Agent mit demselben Schlüssel weiter. Nach einer neuen Kopplung arbeitet er mit einem neuen, und der alte Schlüssel wird abgelehnt |
| Nach einem Server-Backup Admin-Key und Eigentümerschlüssel wechseln, einen Agenten entfernen und einen anderen mit neuem Schlüsselpaar wieder aufnehmen. Backup einspielen und `keys after-restore` ausführen | Alter Admin-Key, alter Eigentümerschlüssel, alte Sitzungen sowie alle früheren API-Keys und Geräteschlüssel von Agenten werden abgelehnt. Über Umgebungsvariablen gesetzte Keys wie `RUNTIME_API_KEY` gelten weiter, solange sie dort unverändert stehen. Nach neuer Kopplung arbeitet ein Agent mit derselben ID weiter |
| Nach einem Server-Backup ein Ticket anlegen, die Antwort verwerfen, es endgültig löschen, Backup einspielen, `keys after-restore` ausführen und den Agenten neu koppeln. Dann den alten Vorgang wiederholen und einen neuen senden | Der alte wird wegen der früheren Kennung abgelehnt, durch die Wiederholung entsteht das Ticket nicht neu. Der neue gelingt |
| Nach einem Server-Backup ein Ticket anlegen und endgültig löschen. Nur ein Agent, der die Löschung nicht gesehen hat, liefert seine Kopie, der Eigentümer erkennt den kürzeren Stand an | Der Client warnt vorher, dass gelöschte Tickets wieder sichtbar sein können. Endet die Kopie vor der Löschmarkierung, ist das Ticket wieder sichtbar und muss vor dem endgültigen Löschen erneut markiert werden. Enthält sie die Markierung, bleibt es versteckt und lässt sich mit Bezug darauf erneut endgültig löschen. Kehrt danach ein Agent mit dem Löschauftrag zurück, schlägt der Client des Eigentümers einen weiteren Abschluss vor. Mit ihm ist der Inhalt auf dem Server und in allen Kopien gelöscht, auch wenn das Ticket wieder sichtbar war |
| Alle Einträge nach dem Backup sind vorhanden, ein Screenshot daraus fehlt in jeder Kopie | Das Projekt ist nur lesbar, der Client nennt Ticket und Eintrag. Nach dem Anerkennen steht dort „Inhalt verloren“, alles andere ist vollständig und das Projekt wieder beschreibbar. War es versteckt, bleibt es versteckt und lässt sich wiederherstellen |
| Dasselbe, aber es fehlt die Spalte eines zugewiesenen Tickets mit Gruppe | Ohne Ersatzwert nimmt der Server das Anerkennen nicht an. Mit Ersatzwert steht das Ticket in dieser Spalte, und die Gruppe ist danach richtig belegt oder frei |
| Der Projektschlüssel von Epoche 3 fehlt in allen Kopien, Verlust anerkennen, danach einen Agenten freigeben, die Eigentümerschlüssel wechseln und ein Ticket anlegen | Alles gelingt. Inhalte aus Epoche 3 stehen als verloren da, alle anderen sind auch für den neuen Agenten lesbar |
| Die erste Mitgliederliste eines Projekts fehlt in allen Kopien | Das Projekt bleibt gesperrt. Entschlüsselbare Inhalte lassen sich als ungeprüft in ein neues Projekt einbringen. War es Ziel einer laufenden Übernahme, ist das alte Projekt nach dem Aufgeben durch den Eigentümer wieder beschreibbar, auch nachdem eine vollständige Kopie der Kette auftaucht. Ohne dessen Signatur bleibt es gesperrt. Ein späterer Wechsel der Eigentümerschlüssel lässt sich abschließen, nachdem der Eigentümer das Projekt als nicht mehr prüfbar eingetragen hat |
| Eine spätere Mitgliederliste fehlt in allen Kopien, der neu aufgenommene Agent hat danach geschrieben | Anerkennen als verlorener Inhalt wird abgelehnt. Nach dem Abschluss auf den Stand vor der Liste ist das Projekt wieder beschreibbar, und die späteren Einträge sind getrennt erhalten |
| Beides zusammen: Die letzten Einträge fehlen überall, und in einem früheren vorhandenen Eintrag fehlt eine Spalte | Den kürzeren Verlauf anzuerkennen reicht nicht. Das Projekt bleibt nur lesbar, bis auch der Ersatzwert festgelegt ist |
| **Alte Faktoren im Backup:** Nach einem Server-Backup alle Faktoren und die Eigentümerschlüssel wechseln, Client sperren, Backup einspielen, `keys after-restore` ausführen und nur mit den neuen Faktoren entsperren | Entsperren gelingt, der Server hat wieder die aktuelle Aufteilung. Die alten Faktoren öffnen nichts Aktuelles |
| Backup mit Aufteilung 1 anlegen, auf Rechner A die Phrase wechseln und A ausschalten, Backup einspielen, auf Rechner B die Phrase ebenfalls wechseln, danach A einschalten | A meldet zwei verschiedene Aufteilungen und ersetzt keine davon, auch wenn A vorher zweimal gewechselt hat und deshalb die höhere Nummer besitzt. Nach Auswahl und neuer Aufteilung öffnen nur noch deren Faktoren die Aufteilung auf dem Server |
| Dasselbe, aber A und B wechseln jeweils auch die Eigentümerschlüssel und legen danach ein Projekt an | Mit den Faktoren nur einer Aufteilung nennt der Client das Projekt, das unlesbar bliebe. Nach dem Entsperren beider sind beide Projekte lesbar und auf den gewählten Schlüssel umstellbar |
| Ausgangsfall „Alte Faktoren im Backup“, aber nur die Phrase wechseln. Der eingerichtete Rechner spielt nach dem Backup zuerst die aktuelle Aufteilung wieder ein, danach auf einem leeren Rechner mit Passwort und neuer Phrase entsperren | Gelingt, die alte Phrase öffnet die Aufteilung auf dem Server nicht mehr |
| Nach einem Server-Backup alle Faktoren und die Eigentümerschlüssel wechseln, Backup einspielen, ohne eingerichteten Rechner oder nur mit einem, der beim Wechsel offline war, dazu die aktuelle Wiederherstellungsdatei und zwei neue Faktoren | Gelingt. Ohne die Datei scheitert es. Der Client nennt falsche Faktoren und eine veraltete Aufteilung als mögliche Ursachen und fragt nach der Datei |
| Einen Agenten nach der Rücksicherung nicht neu koppeln, dann in einem verschlüsselten Projekt schreiben | Mit seinem alten Geräteschlüssel und einem Datenbankauszug ist der neue Inhalt nicht lesbar. Seine neuen Einträge lehnen der Server und alle Clients ab, die die neue Mitgliederliste geprüft haben |
| Nur ein Agent hat die vollständige Kopie der letzten Einträge, darunter ein neues Ticket mit Kommentar, Abhängigkeit und Screenshot. Ein anderer wird nach der Rücksicherung zuerst gekoppelt | Bis die Einträge geliefert sind, melden Clients mit neuerem Stand den Rückstand. Nach abgeschlossener Wiederherstellung und erneuter Prüfung zeigt ein neu synchronisierter Client alle Einträge, Inhalte, Beziehungen und Anhänge wie vorher, und kein Alarm bleibt offen |
| Server liefert mit neuer Kennung einen Verlauf, der kürzer ist als der bekannte Stand eines Clients | Dieser Client meldet Alarm und schreibt nicht. Ein Client ohne neueren Stand kann das Fehlen nicht erkennen, schreibt aber nach einer neuen Kennung ebenfalls erst, wenn der Eigentümer die Rücksicherung abgeschlossen hat |
| Backup bis Eintrag 100, ein Agent mit den Einträgen 101 bis 105 kehrt erst zurück, nachdem der Eigentümer den Stand 100 anerkannt und weitergeschrieben hat. Einmal wusste der Eigentümer beim Abschluss von den fehlenden Einträgen, einmal nicht | In beiden Fällen übernimmt der Agent den neuen Verlauf, bewahrt seine fünf Einträge getrennt auf und zeigt sie als verlorene Änderungen. Dafür genügt der Prüfzugang nach bestätigter Nummer. Der Alarm endet, neue Inhalte liest er noch nicht, und Schreibversuche lehnt der Server ab. Erst nach der Freigabe und Aufnahme in die Mitgliederliste liest und schreibt er wieder. Fehlt der Eintrag des Eigentümers, meldet er Alarm und schreibt nicht |
| Stand 100 anerkennen und bis 110 weiterschreiben, dann ein Backup des früheren Verlaufs bis 105 einspielen, in einem zweiten Lauf bis 120 | In beiden Läufen gilt wieder der Verlauf mit dem Abschlusseintrag bis 110 und ist beschreibbar. Die abweichenden Einträge liegen getrennt vor und erscheinen als verlorene Änderungen. Clients beider Verläufe übernehmen ihn ohne offenen Alarm. Ohne Bestätigung des Eigentümers bleibt das Projekt nur lesbar |
| Zwei Abschlüsse für auseinanderlaufende Verläufe erzeugen, der spätere ohne Kenntnis des früheren. Dann kehrt ein Rechner mit dem früheren zurück | Er meldet Alarm und schreibt nicht. Der Eigentümer sieht beide Verläufe und entscheidet, einmal für den einen, einmal für den anderen. Danach arbeiten alle Clients, die wieder freigegeben und Mitglied sind, auf dem gewählten ohne offenen Alarm, und die Änderungen des anderen liegen getrennt vor |
| Ein Agent kennt Stand 105 und ist offline. Der Eigentümer erkennt nach einer Rücksicherung Stand 100 an, arbeitet weiter und wechselt danach seinen Schlüssel. Der Agent kehrt zurück und bestätigt den neuen Fingerabdruck | Der Alarm endet, die überzähligen Einträge liegen getrennt vor. Ein mit dem alten Schlüssel signierter Abschluss nach dem Übergangseintrag wird abgelehnt |
| Stand 100 anerkennen, bis 110 weiterarbeiten, dort eine zweite Rücksicherung abschließen und Eintrag 105 dieses Verlaufs aus allen Kopien entfernen. Dann ein Backup des anfangs verworfenen Verlaufs einspielen, der nach Eintrag 100 abzweigt | Der Client nennt Eintrag 105 als ungeklärt und die belegbaren verlorenen Entscheidungen. Ohne ausdrückliche Bestätigung bleibt der Alarm. Danach arbeiten alle freigegebenen Clients auf dem vorhandenen Verlauf weiter, auch einer, der nur bis Eintrag 104 kam und nur den ersten Abschluss kennt. War dieser bei der Bestätigung unbekannt, endet der Alarm dieses Clients erst, nachdem der Eigentümer mit einem weiteren Abschluss entschieden hat. Ein Löschauftrag hinter der Lücke gilt nur, wenn der Eigentümer ihn einzeln bestätigt. Sind alle Einträge vorhanden, auch verteilt auf zwei Rechner mit unterschiedlichen Lücken, wird der gültige Verlauf ohne Verlust wiederhergestellt |
| Neuem Agenten bei der Freigabe Stand 105 nennen, sein erstes Laden bei 60 abbrechen, Backup bis 100 einspielen und anerkennen | Der Agent meldet Alarm und schreibt nicht. Seine Aufnahme steht erst in Eintrag 105 und fehlt im Backup, der Eigentümer gibt den Prüfzugang deshalb ausdrücklich für dieses Projekt. Damit vergleicht der Agent seine Kopie bis 60. Nach bestätigtem Vergleich von Nummer und Hash endet der Alarm, Schreibversuche lehnt der Server weiter ab. Erst nach der Freigabe und Aufnahme in die Mitgliederliste lädt er bis zum aktuellen Stand und schreibt. Weicht ein Eintrag bis 60 ab, bleibt der Alarm auch nach dem Vergleich |
| Nach einem Abschluss für Stand 100 kennt ein Client den Verlauf bis 110. Der Server liefert ihm nur noch bis 105 | Der Client meldet Alarm und schreibt nicht, obwohl der alte Abschluss echt ist und bis 100 alles übereinstimmt |
| Zwei Rücksicherungen erkennen beide Stand 100 an, in der zweiten wurde ein Agent entfernt. Der Server zeigt einem Client des zweiten Verlaufs wieder den ersten | Der Client meldet Alarm, schreibt nicht und verwendet keinen Schlüssel der früheren Epoche |
| Agenten ohne neuen Client über `/mcp` nutzen | Funktioniert weiter mit dem API-Key |
| `/e` blockieren und alle Verbindungsversuche des Clients aufzeichnen | Klare Fehlermeldung, kein Versuch über `/api`, `/mcp` oder `/graphql` |
| Server während einer Sitzung neu starten | Client handelt neu aus und arbeitet weiter |
| Ticket im Klartextprojekt löschen | Nicht mehr auf Board und in Suche, Kommentare und Revisionen noch vorhanden |
| Dieses Ticket wiederherstellen, nachdem ein anderer Agent die Gruppe übernommen hat | Erscheint mit vollständigem Verlauf ohne Zuweisung in der ersten Spalte |
| Agent mit Kommentaren und erledigtem Gruppenticket entfernen, Ticket wieder öffnen | Kommentare und Urheber bleiben sichtbar, die Zuweisung ist mit Revision aufgehoben. Hat niemand sonst dort offene Tickets, ist die Gruppe frei |
| Projekt als Agent über REST, MCP und `batch` löschen | Überall gleich: Projekt ist versteckt, Tickets, Verlauf und Kette sind vollständig vorhanden |
| Agent versucht, ein Projekt wiederherzustellen | Wird abgelehnt |
| Als gelöscht markiertes Projekt mit gültigem Auftrag endgültig löschen, direkt am `BoardService`, einmal als Agent und im verschlüsselten Projekt als Administrator ohne Signatur des Eigentümers | Wird allein wegen der fehlenden Berechtigung abgelehnt, Datenstand unverändert. Derselbe Auftrag gelingt mit der nötigen Berechtigung |
| Von einem Agenten gelöschtes Projekt als Mensch wiederherstellen, verschlüsselt als Eigentümer | Projekt ist mit allen Tickets und dem Verlauf zurück, die Kette ist gültig |
| Verschlüsseltes Projekt als erfolgreich angemeldeter Agent anlegen, mit signiertem erstem Eintrag, außerdem direkt am `BoardService` | Wird wegen fehlender Eigentümerrechte abgelehnt, nicht wegen der Anmeldung, und es entsteht kein Projekt. Ein Klartextprojekt kann derselbe Agent über MCP und `batch` weiterhin anlegen |
| Agent mit Zuweisungen in mehreren Projekten entfernen, in einem verschlüsselten mit Versionskonflikt | Dort bleibt die Gruppe belegt und die offene Aufgabe wird angezeigt, in den übrigen Projekten zählt seine Zuweisung nicht mehr. Frei ist eine Gruppe dort, wenn niemand sonst offene Tickets darin hat. Nach dem Abschluss ist in allen beschreibbaren Projekten jede seiner Zuweisungen mit Revision aufgehoben, in archivierten und versteckten bleibt sie als historischer Stand. Zuweisungen anderer Agenten sind unverändert |
| Antwort beim Anlegen eines Agenten verwerfen, dann „Key ersetzen“ | Der neue Key gilt für denselben Agenten, der ursprüngliche wird abgelehnt |
| Antwort beim Wechsel des Admin-Keys verwerfen | Zunächst funktioniert der alte Key weiter. Nach der ersten Verwendung des angezeigten neuen wird der alte abgelehnt |
| Admin-Key bei gesetztem `ADMIN_API_KEY` ersetzen | Wird mit Hinweis auf die Variable abgelehnt |
| Server mit zu kurzem `RUNTIME_API_KEY` starten | Startet nicht und nennt die Variable |
| Frische Installation | Anmeldung gelingt, in der Datenbank steht kein Key im Klartext |
| Bestehende Installation migrieren | Vorhandene Agent-Keys, ausreichend lange Admin- und Runtime-Keys und offene Sitzungen funktionieren weiter, in der Datenbank steht kein Key im Klartext |
| Bestehende Installation migrieren, deren gespeicherter Admin-Key von `ADMIN_API_KEY` abweicht | Der Start bricht ohne Änderung ab und nennt den Ausweg. Ohne die Variable gelingt er, der gespeicherte Key gilt, der alte nicht |
| Installation mit zu kurzem gespeichertem Admin-Key migrieren | Abbruch mit Anleitung, Datenbank unverändert. Nach dem Ersetzen gelingt die Migration |
| Nicht markiertes Ticket endgültig löschen | Wird abgelehnt |
| Ticket oder Projekt markieren, wiederherstellen, kommentieren und erneut markieren. Dann einen Auftrag zum endgültigen Löschen mit aktuellem Kettenstand und Zeitpunkt senden, der die frühere Markierung nennt | Wird wegen der veralteten Markierung abgelehnt, der Kommentar bleibt erhalten. Derselbe Auftrag mit der aktuellen Markierung gelingt |
| Entwurf oder Kommentar an einem als gelöscht markierten Ticket speichern | Wird abgelehnt |
| Als gelöscht markiertes Ticket mit gültigem Auftrag endgültig löschen, einmal als Agent und im verschlüsselten Projekt als Administrator ohne Signatur des Eigentümers | Wird allein wegen der fehlenden Berechtigung abgelehnt, Datenstand unverändert. Derselbe Auftrag gelingt mit der nötigen Berechtigung |
| Agent entfernen und unter gleichem Namen wieder aufnehmen | ID und Urheberschaft bleiben, der alte API-Key und der alte Geräteschlüssel werden abgelehnt. Was nach der Entfernung entstand, ist erst nach erneuter Freigabe lesbar. Frühere Zuweisungen sind nicht zurück |
| Entfernung in einem Projekt durch Versionskonflikt offen lassen, Agenten reaktivieren, dann neuen Inhalt anlegen | Der Agent erhält ihn weder beim Abruf noch in Echtzeit, und eine Freigabe ist nicht möglich. Nach abgeschlossener Entfernung und Freigabe gelingt der Zugriff. Ein danach angelegter weiterer Inhalt ist mit dem neuen Geräteschlüssel lesbar und mit dem alten nicht, auch nicht aus einer Kopie der Datenbank |
| Übernahme unterbrechen, auch zwischen einem Ticket und seinen Kommentaren, Abhängigkeiten und Anhängen, dann fortsetzen | Vergleich aus Schritt 5 stimmt vollständig, nichts ist doppelt |
| Neues Projekt freigeben, während ein Kommentar oder Anhang noch fehlt | Freigabe wird verweigert, die Übernahme lässt sich fortsetzen |
| Während der Übernahme als Agent im alten und im neuen Projekt kommentieren | Beides wird abgelehnt |
| Backup mitten in einer Übernahme einspielen, `keys after-restore` ausführen und die Rücksicherung abschließen | Der Abschluss gelingt. Ein danach neu gekoppelter Agent, der nachweislich in der aktuellen Mitgliederliste des neuen Projekts steht und in einem anderen Projekt schreiben kann, wird in beiden Projekten allein mit Hinweis auf die laufende Übernahme abgelehnt, der Datenstand bleibt unverändert. Fortsetzen wird abgelehnt. Nach dem Verwerfen und einem neuen Beginn mit anderen Mitgliedern stimmt der Vergleich aus Schritt 5 vollständig, und jede Gruppe gehört höchstens einem Agenten |
| Backup mitten in einer Übernahme anlegen, danach freigeben und als Agent im neuen Projekt ein Ticket mit Kommentar anlegen. Backup einspielen, `keys after-restore` ausführen, fehlende Einträge wieder einspielen und die Rücksicherung abschließen | Das neue Projekt ist beschreibbar, Ticket und Kommentar sind vorhanden. Das alte ist schreibgeschützt und verweist auf das neue. Verwerfen wird abgelehnt |
| Backup mitten in einer Übernahme anlegen, danach freigeben. Ein Agent, der schon beim Backup Mitglied war, legt im neuen Projekt ein Ticket mit Abhängigkeit, Kommentar und Screenshot an, seine lokale Kopie enthält nachweislich alles davon, und geht offline. Backup einspielen, den kürzeren Verlauf anerkennen, die Übernahme verwerfen, dann kehrt der Agent zurück | Vor dem Verwerfen warnt der Client und nennt den Agenten. Kam er erst nach dem Backup dazu, erscheint die Warnung ohne seinen Namen. Aus seiner Kopie entsteht ein beschreibbares Projekt, in dem Ticket, Abhängigkeit, Kommentar und Screenshot vollständig vorhanden sind. Das verworfene bleibt verworfen |
| Dasselbe, aber das verworfene Projekt vor der Rückkehr des Agenten endgültig löschen | Der Client warnt vorher vor unbekannter Arbeit. Nach der Rückkehr entfernt der Agent seine Kopie, eine Rettung wird nicht angeboten |
| Backup anlegen, danach im Klartextprojekt einen Kommentar schreiben, die Übernahme beginnen und nach der Übertragung dieses Tickets abbrechen. Backup einspielen, die Einträge des neuen Projekts wieder einspielen und verwerfen | Vor dem Verwerfen zeigt der Client den Kommentar als nur im neuen Projekt vorhanden. Nach der Rettung steht er vollständig in einem beschreibbaren Projekt |
| Klartextprojekt mit der größten Beschreibung, dem größten Kommentar und dem größten Screenshot, die heute gespeichert werden können, übernehmen, über `/e` und direkt | Übernahme, Vergleich und Freigabe gelingen, danach liest ein zweiter Rechner alles vollständig |
| **Zwei Verläufe:** Ein Altprojekt mit genau einer Übernahme und zwei bestätigten Verläufen des neuen Projekts, einer mit Freigabe, einer mit Verwerfen. Je Lauf einen davon wählen | Freigabe oder Verwerfen gilt wie im gewählten Verlauf, das alte Projekt ist entsprechend gesperrt mit Verweis oder beschreibbar |
| Ausgangsfall „Zwei Verläufe“, aber nach der Freigabe das alte Projekt endgültig löschen und den Verlauf mit dem Verwerfen wählen | Die Wahl wird erst nach Rettung oder ausdrücklichem Verzicht wirksam. Nach der Rettung stehen alle Inhalte in einem beschreibbaren Projekt. Hat das Backup das alte Projekt zurückgebracht und wurde dort nach dem Verwerfen ein Ticket angelegt, bleibt es mit diesem Ticket beschreibbar. Wird stattdessen der Verlauf mit der Freigabe und dem Löschen gewählt, wird das alte erst gelöscht, nachdem dieses Ticket gerettet oder ausdrücklich aufgegeben wurde. Dasselbe gilt, wenn das Löschen erst nach der Wahl oder nach einer Rücksicherung ohne abweichenden Verlauf beauftragt wird |
| Übernahme von A nach B verwerfen, A danach nach C übernehmen und freigeben. Später taucht ein zweiter bestätigter Verlauf von B auf, und der Eigentümer wählt den mit dem Verwerfen | A bleibt schreibgeschützt und verweist auf C |
| Übernahme von A nach B freigeben, ein Backup von davor einspielen, A ohne Kenntnis von B nach C übernehmen und freigeben, danach kehrt der Rechner mit B zurück | A bleibt gesperrt und nennt beide. Nach der Wahl des Eigentümers verweist A auf das gewählte Ziel, auch nach einem weiteren eingespielten Backup. Das andere Projekt bleibt vollständig lesbar und beschreibbar |
| Ausgangsfall „Zwei Verläufe“, aber das neue Projekt in einem der Verläufe, dann in beiden zusätzlich endgültig löschen | Beide Verläufe bleiben wählbar. Die Inhalte des neuen Projekts sind in jedem Fall gelöscht, das alte ist wie im gewählten Verlauf gesperrt oder beschreibbar, weil es keine weitere Übernahme gibt. Vor der Wahl zeigt der Client das an |
| Übernahme freigeben, das Klartextarchiv behalten, das neue Projekt endgültig löschen, danach das Archiv endgültig löschen | Gelingt, nachdem der Eigentümer über alle nicht mehr vergleichbaren Tickets entschieden hat. Die Kette des neuen Projekts enthält den Auftrag. Alles außer den dort zugelassenen Verwaltungseinträgen wird abgelehnt |
| Ausgangsfall „Zwei Verläufe“, aber nur ein übernommenes Ticket im Verlauf mit der Freigabe endgültig löschen und den mit dem Verwerfen wählen | Der Inhalt des übernommenen Tickets mit der neuen ID ist in allen Verläufen gelöscht, auch in den getrennt abgelegten Einträgen und in den Kopien der zurückgekehrten Clients. Das ursprüngliche Ticket im alten Klartextprojekt bleibt unverändert, darauf weist der Client hin. Auch ein Client, der nur den gewählten Verlauf kennt, nimmt den Abschluss an. Nennt der Abschluss ein Ticket ohne passenden Löschauftrag, lehnen Server und Clients ihn ab |
| Eigentümerschlüssel wechseln, mit dem alten einen abweichenden Verlauf mit Abschluss, Löschmarkierungen und Löschaufträgen für alle Tickets erzeugen, den echten wählen und keinen der Aufträge bestätigen | Der Client zeigt die Aufträge mit Warnung. Alle Inhalte bleiben auf dem Server und in den lokalen Kopien erhalten. Der abweichende Verlauf lässt sich ohne Bestätigung der Aufträge nicht wählen, seine übrigen Änderungen lassen sich in den echten retten |
| Projekt, das beim Schlüsselwechsel unbekannt war, mit zwei bestätigten Verläufen, beide mit unterschiedlichen Löschaufträgen des früheren Schlüssels. Beide Aufträge ablehnen | Keiner der Verläufe ist wählbar. Das Projekt geht nach dem Anerkennen vom letzten gemeinsamen Eintrag aus weiter. Kein Ticket ist gelöscht, Änderungen aus beiden Verläufen lassen sich retten, zurückkehrende Clients beider Verläufe erkennen den Abschluss an |
| Dasselbe, aber schon vor der Verzweigung steht ein Löschauftrag des früheren Schlüssels für ein weiteres Ticket, dessen Inhalt nur noch auf einem Rechner liegt. Alle drei ablehnen | Das Projekt geht vom Eintrag vor dem ersten dieser Aufträge aus weiter. Alle drei Tickets sind vorhanden, das erste mit dem Inhalt von diesem Rechner. Spätere Änderungen lassen sich retten |
| Agent mit Ticket und Kommentar nach der Freigabe wie oben, aber in der Kopie des Agenten fehlt der Screenshot | Alles Vorhandene wird gerettet. Der Client nennt den fehlenden Screenshot mit seinem Ticket, bevor der Eigentümer freigibt |
| Backup mitten in einer Übernahme anlegen, danach freigeben und das neue Projekt als gelöscht markieren. Backup einspielen, Freigabe und Löschmarkierung wieder einspielen, dann die Rücksicherung abschließen, ohne die Übernahme zu verwerfen | Das neue Projekt bleibt versteckt und nimmt nur die für versteckte Projekte zugelassenen Verwaltungseinträge an. Nach der Wiederherstellung durch den Eigentümer ist es beschreibbar |
| Während einer unterbrochenen Übernahme die Eigentümerschlüssel wechseln | Der Wechsel gelingt, beide Schreibsperren bleiben. Mit dem neuen Schlüssel lässt sich die Übernahme fortsetzen und freigeben, in einem zweiten Lauf verwerfen. Mit dem alten wird beides abgelehnt |
| Backup mitten in einer Übernahme anlegen, sie danach verwerfen, Backup einspielen und die fehlenden Einträge wieder einspielen | Die Übernahme bleibt verworfen, das alte Projekt ist wieder beschreibbar. Das neue ist versteckt, lässt sich nicht wiederherstellen und mit Bezug auf das Verwerfen endgültig löschen |
| Dasselbe, aber das Backup vor einem Kommentar im Klartextprojekt anlegen, der noch mit übertragen wurde | Vor dem endgültigen Löschen zeigt der Client den Kommentar als nur im neuen Projekt vorhanden. Gelöscht wird erst nach Rettung oder ausdrücklichem Verzicht, das Verwerfen bleibt gültig |
| Projekt übernehmen, in dem zwei Agenten offene Tickets derselben Gruppe haben, mit beiden, einem und keinem als Mitglied | Bei beiden fragt der Client, und die Gruppe gehört dem gewählten. Bei einem gehört sie diesem, bei keinem ist sie frei. Die Freigabe gelingt jeweils |
| Übernahme eines Projekts mit Kommentaren entfernter Agenten | Kommentare nennen den damaligen Verfasser und sind als Übernahme erkennbar |
| Projekt mit einem als gelöscht markierten Ticket samt Kommentar und Screenshot übernehmen, Altprojekt endgültig löschen, Ticket im neuen wiederherstellen | Ticket ist mit Kommentar und Screenshot zurück, frühere Zuweisung und gelöste Abhängigkeiten stehen im Verlauf |

Für neuen Code gilt die bestehende Vorgabe von 100 % Testabdeckung. Die heutige Messung schließt `src/server.ts` und `public/` aus. Der Handler für `/e` liegt deshalb in einem eigenen gemessenen Modul, und das Client-Paket erhält eine eigene Messung. Die Playwright-Tests erfassen zusätzlich die Abdeckung von `src/server.ts` und Frontend. Für Server mit Oberfläche und für den Client gelten je mindestens 80 % aller Zeilen.

## Offene Entscheidungen

1. **KEM:** X25519 + ML-KEM-1024 wie im Mail-Client (Vorschlag) oder X-Wing?
2. **Gruppennamen:** Klartext lassen oder durch einen HMAC ersetzen? Der Server könnte Gruppen dann weiter vergleichen, ohne den Namen zu kennen.
3. **Mehrere Eigentümer:** Reicht zunächst eine Person, die Schlüssel freigibt?
4. **Handy:** Genügt der Rechner, oder braucht es später einen eigenen mobilen Client?
5. **Passkey-Anbindung:** Der Passkey selbst steht fest. Offen ist, ob der lokale Client ihn über den Browser oder über eine Schnittstelle des Betriebssystems anspricht. Die Wiederherstellung auf einem leeren Rechner muss in beiden Fällen funktionieren.
6. **Alter Verlauf:** Aufbewahren oder nach der Übernahme löschen?
