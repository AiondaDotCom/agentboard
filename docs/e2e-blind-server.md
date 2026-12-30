# Umbauplan: Der Server speichert nur noch Blöcke

Stand: umgesetzt. Verbindlich ist die [Formatbeschreibung](e2e-format.md), dieser Plan hält die Überlegungen fest. „Heute“ und „Format 1“ meinen den Stand davor, `main` bei 3740274.

**Abweichungen bei der Umsetzung:**

- Blöcke haben 8 statt 16 KiB. Das ergab die Messung: Kleine Änderungen brauchen halb so viel Platz, Bilder nur wenig mehr. Aufgefüllt wird auf 2 bis 128 Blöcke, danach auf Vielfache von 128.
- Füllblöcke sind leer und werden im Kopf nicht genannt. Was dort nicht vorkommt, ist Füllung.
- Der festgestellte Stand enthält die Texte selbst. Nur Dateien bleiben in ihren vorhandenen Blöcken.
- Eine Freigabe im festgestellten Stand gilt, weil der Eigentümer ihn unterschreibt.
- Nach einem Verlust fragt der Client nicht nach neuen Werten. Er übernimmt den letzten bekannten oder den üblichen.
- Eigentümer und Personen haben keine Mengengrenze, daher braucht es keine eigene Reserve.
- Welche Blöcke gelöscht sind und welche fehlen, leitet der Server aus der Kette ab.

**Vorgabe:** Noch nutzt kein Projekt die Verschlüsselung. Format 2 ersetzt Format 1 vollständig, ohne Umstellung und ohne Lesen alter Daten. Wichtig ist der Weg von unverschlüsselten Projekten zu Format 2.

**Grundsatz:** Alles, was dieser Plan nicht ausdrücklich ändert, bleibt wie in Format 1, auch wenn es nur in Tests festgehalten ist. Die vorhandenen Tests zu Übernahme, Rücksicherung, Eigentümerwechsel, Versionskonflikten und Löschen werden auf Format 2 übertragen, nicht gelöscht.

## Ziel

Der Server liest heute noch Gruppennamen, Spalte, Priorität, Art der Arbeit, Zuweisung, Abhängigkeiten, die Art jeder Änderung und die genaue Länge jedes Textes. Format 2 nimmt ihm das, nach dem Vorbild von [CryFS](https://www.cryfs.org/howitworks): gleich große Blöcke, zufällige Kennungen, verschlüsselte Struktur, Erkennung zurückgespielter Stände.

**Angreifer:** wer den Server oder ein Backup übernimmt, auch dauerhaft und aktiv; ein Mitglied mit verändertem Client; beide zusammen. Dem Eigentümer wird vertraut.

### Was sichtbar bleibt

| Sichtbar für den Server | Warum |
|---|---|
| Projekt-ID, Zugriffsliste mit Agenten und Rechnern, ihre Änderungen | Er prüft Zugriffe |
| Wer wann schreibt und liest, IP-Adresse, Epoche je Eintrag | Folgt aus Verbindung und Prüfung |
| Größenstufe je Eintrag. Ein Bild fällt dadurch auf, ebenso die ungefähre Zahl der Tickets nach einer Rücksicherung | Folgt aus dem Speichern |
| Welche Blöcke zusammen geschrieben und welche zusammen endgültig gelöscht wurden. Das zeigt nachträglich, welche Einträge dasselbe Ticket betrafen | Er muss sie wirklich entfernen |
| Welche Einträge nicht anerkannt sind, sobald etwas endgültig gelöscht wurde | Muss auch ohne Projektschlüssel lesbar bleiben |
| Verwaltung: Mitgliederwechsel, Eigentümerwechsel, Löschen von Projekten, Schritte einer Übernahme und Rücksicherung | Er setzt sie durch |
| Namen der Agenten, Kennungen früherer Eigentümerschlüssel, Namen der Passkeys | Konten und Tresor, unverändert |
| Formate und Board-Regeln, die Client und Server beherrschen | Folgt aus der Versionierung |

Nach einer Übernahme kommt hinzu: Der Server kannte das alte Projekt im Klartext. Aus Autor und Zeit späterer Einträge kann er raten, worum es geht, etwa wenn ein Agent nur ein Ticket hatte. Das lässt sich nicht verhindern.

Nicht Ziel: Scheinverkehr, Agentennamen verschlüsseln, unverschlüsselte Projekte ändern.

## Aufbau

### Block

Die einzige Form, in der Inhalte gespeichert werden: `{id, nonce, ct}`.

- `id`: 32 zufällige Byte. Je Projekt nie zweimal vergeben, auch nicht nach dem Löschen.
- Der Server kennt je ID drei Zustände: **vorhanden**, **fehlt** (verloren, darf mit passendem `ctHash` zurückkommen) und **gelöscht** (wird nie wieder angenommen).
- Klartext immer genau 16 KiB. AES-256-GCM, 12 Byte zufällige Nonce. Schlüssel: `HKDF(Projektschlüssel der Epoche, salt = id, info = encode('block-key', null))`.
- Authentifizierte Daten: Format, Projekt-ID, Epoche, Block-ID.
- `ctHash`: SHA-256 über Nonce und Geheimtext.

### Eintrag

Lesbar für den Server:

`{format, projectId, seq, prev, epoch, time, operationId, author, blocks: [{id, ctHash}], admin?, sig}`

- `sig` ist die hybride Signatur (Ed25519 und ML-DSA-65) des Autors über alle übrigen Felder. Es gibt nur diese eine. Sie bindet über `ctHash` jeden Geheimtext.
- `prev` ist der Hash des vorigen Eintrags samt Signatur. Zwei verschiedene Inhalte ergeben deshalb immer zwei verschiedene Ketten. Kein Mitglied kann mit dem Server zusammen zwei Personen Verschiedenes unter derselben Kette zeigen.
- `time` steht außen, weil der Server den Zeitpunkt ohnehin kennt. Er lehnt wie heute mehr als fünf Minuten Abweichung ab.
- `operationId` ist eine UUID. Bei Agenten enthält sie die Uhrzeit, die auch in `time` steht.
- `admin` enthält alles, was der Server durchsetzen muss, siehe unten.

Inhalt der Blöcke: `blocks` beginnt mit den Kopfblöcken. Der erste nennt, wie viele es sind. Der Kopf enthält die Änderungen (Art, Ziel, Bezug) und für jeden Inhalt die Block-IDs in ihrer Reihenfolge und die Länge. Werte, Texte und Bilder liegen nur in Inhaltsblöcken. Der Kopf enthält keinen Hash eines Klartexts, also bleibt nach dem Löschen nichts, woran man einen Wert erraten könnte.

Regeln, die jeder Client prüft:

- Ein Eintrag nennt nur Blöcke aus seinem eigenen `blocks`, jeden genau einmal. So kann niemand Blöcke fremder Tickets an ein eigenes hängen und mitlöschen lassen.
- Ein Inhaltsblock gehört zu genau einem Ticket oder zum Projekt.
- Einzige Ausnahme ist der festgestellte Stand des Eigentümers, siehe unten. Er darf auf vorhandene Blöcke verweisen, aber nur für das Ticket, zu dem sie schon gehören, und nennt Eintragsnummer und Epoche dazu.
- Aufgefüllt wird je Eintrag, samt Kopf: 2, 4, 8, 16, 32, 64 Blöcke, danach Vielfache von 64. Füllblöcke sind echte Blöcke, im Kopf als solche genannt.

### Verwaltung (`admin`)

Nur der Eigentümer darf dieses Feld setzen, mit einer Ausnahme: Mitglieder dürfen ein Projekt als gelöscht markieren, wie heute. Das blendet nur aus, der Eigentümer kann es rückgängig machen. Die Markierung ist immer ein eigener Eintrag ohne weitere Änderungen. Ein `batch`, der sie mit anderem für dasselbe Projekt mischt, wird vor dem Schreiben abgelehnt. So bleibt „alles oder nichts“ wahr.

`admin` wirkt allein aus sich heraus. Server und Clients kommen so immer zum selben Ergebnis, auch wenn der übrige Inhalt des Eintrags unlesbar ist oder eine Regel bricht. Kein Schritt darf deshalb von verschlüsselten Werten abhängen.

| Schritt | Inhalt |
|---|---|
| `access` | Agenten-IDs, Schlüssel, Kennzeichen für Rechner, Epoche, Hashes der eingepackten Projektschlüssel |
| `remove` | Block-IDs, die endgültig gelöscht werden, und `rejected`: die Nummern der nicht anerkannten Einträge |
| `project` | als gelöscht markiert, wiederhergestellt, endgültig gelöscht (mit Nummer und Hash der Markierung) |
| `owner` | Wechsel der Eigentümerschlüssel, aufgegebene Epochen |
| `takeover` | begonnen (mit ID des alten Projekts), freigegeben, verworfen, altes Projekt gelöscht |
| `close` | Abschluss einer Rücksicherung: `number`, `set`, verworfene Abschlüsse, aufgegebene Block-IDs und Epochen, mitgetragene Löschaufträge |
| `rules` | neue Nummer der Board-Regeln |

**Entfernte Mitglieder:** `access` nennt ausdrücklich, wer entfernt wird. Nur deren Zuweisungen enden damit, sichtbar im Verlauf und als neue Fassung des Tickets. Wer nach einer Rücksicherung nur noch nicht zurück ist, gilt als abwesend und behält seine Zuweisungen, wie heute.

## Wer prüft was

| Prüfung | Heute | Künftig |
|---|---|---|
| Anmeldung, Zugriff | Server | Server |
| Signatur des Eintrags, Autor gehört zum angemeldeten Agenten | Server und Client | Server und Client |
| `seq`, `prev`, aktuelle Epoche, Vorgangs-ID, Zeit | Server und Client | Server und Client |
| Geheimtexte passen zu `ctHash`, Blockgröße, Stufe, neue IDs | – | Server und Client |
| Alles unter `admin`, auch dass jedes Mitglied seine Schlüssel erhält | Server und Client | Server und Client |
| Altes Projekt gesperrt, laufende Übernahme oder Rücksicherung | Server und Client | Server und Client |
| Kontingent und Rate je Agent | teilweise | Server |
| Entschlüsseln, Aufbau des Kopfs | Client | Client |
| Board-Regeln: Gruppen, Abhängigkeiten, Spalten, Rechte an Tickets | Server und Client | **nur Client** |

`applyEntry` in `src/e2e/board.ts` bleibt die eine Stelle für die Board-Regeln.

**Gleichzeitige Änderungen:** Zwei Agenten bauen auf Eintrag 41 auf. Der Server nimmt den ersten als 42 an, der zweite erhält `version_conflict`, liest 42, prüft die Regeln neu und sieht, dass das Ticket vergeben ist. `expected_version` bleibt wie heute.

### Nicht anerkannte Einträge

1. **Der Server ist schuld:** Lücke, falscher `prev`, falsche Signatur, Block passt nicht zu `ctHash` oder fehlt, ohne dass ein `remove`, `close` oder `owner` ihn abdeckt. Alarm, nichts wird geschrieben.
2. **Das Mitglied ist schuld:** Alles davon stimmt, aber der Inhalt lässt sich nicht öffnen, ist falsch aufgebaut oder bricht eine Board-Regel. Der Eintrag bleibt in der Kette und ändert nichts, `admin` ausgenommen. Er gilt immer ganz oder gar nicht. Clients zeigen ihn als „nicht anerkannt“ mit dem Autor.

Fall 2 ist beweisbar, weil der Autor die Geheimtexte signiert hat und der Server das vor dem Annehmen prüft.

### Gleiches Ergebnis nach endgültigem Löschen: `rejected`

Ob ein Eintrag gilt, kann von Werten abhängen, die später gelöscht werden. Auch Einträge zu anderen Tickets sind betroffen: Ohne das gelöschte Ticket weiß niemand mehr, dass seine Gruppe damals vergeben war.

Beim endgültigen Löschen hat der Client des Eigentümers noch alles und kennt jedes Urteil. Er hält es in `remove.rejected` fest: alle nicht anerkannten Einträge seit der letzten Grenze. Eine **Grenze** ist die letzte Liste oder der letzte festgestellte Stand, je nachdem, was später kam. Bis zu diesem Eintrag gelten dann nur noch die Listen. Was darin steht, wird übersprungen, alles andere ohne erneute Regelprüfung angewendet. Gelöschte Inhalte werden ausgelassen.

- Die Liste steht unter `admin`, ist also immer lesbar, auch ohne Projektschlüssel.
- Ein Abschnitt, für den schon eine Liste gilt, wird nie neu beurteilt. Listen können sich deshalb nicht widersprechen.
- Hatte ein Client anders entschieden, folgt er dem Eigentümer und zeigt, welche Einträge betroffen sind. Er bleibt nicht stehen.
- Nach jedem `remove` rechnet jeder Client den Stand so neu, wie es ein neuer Rechner täte: nur aus Grenze, Listen und verbliebenem Inhalt. Gleichheit folgt damit aus dem Verfahren, auch wenn der Client des Eigentümers einen Fehler macht.
- Der Server lehnt ein `remove` ab, das den ersten Block eines Eintrags nennt, der weder in `rejected` steht noch aufgegeben ist.

### Gleiches Ergebnis nach Datenverlust: festgestellter Stand

Fehlen Köpfe, Werte oder ganze Epochen, weiß auch der Eigentümer nicht mehr sicher, was galt. Eine Liste reicht dann nicht: Spätere Änderungen hätten womöglich kein Ziel.

Deshalb stellt der Eigentümer den Stand fest, einmal und vollständig. Jedes `close`, und jedes `owner` mit aufgegebenen Epochen, enthält den ganzen Board-Stand: alle Tickets mit ihren Werten, Kommentare, Spalten, Entwürfe, Abläufe, Papierkorb. Je Ticket eigene Blöcke, damit ein einzelnes später endgültig gelöscht werden kann. Texte und Bilder werden nicht kopiert, der Stand verweist auf ihre vorhandenen Blöcke.

- **Ab hier rechnen alle Clients von diesem Stand weiter**, egal was sie vorher hatten. Frühere Einträge bestimmen das Board nicht mehr und werden nie mehr beurteilt, auch nicht für `rejected`. Sie bleiben als Verlauf sichtbar, soweit lesbar, mit dem Hinweis „vor der Rücksicherung“.
- Der Client schlägt den Stand aus der Kette und der eigenen Kopie vor. Er zeigt, was fehlt, was er ersetzt hat und welche Tickets sich nicht wiederherstellen lassen. Der Eigentümer unterschreibt genau das Angezeigte.
- **Fassungen beginnen neu:** Für jedes Ticket, jeden Entwurf und jeden Ablauf gilt dieser Eintrag als neue Fassung. Eine ältere `expected_version` wird mit `version_conflict` und dem heutigen Stand beantwortet. Entwürfe und Abläufe behalten ihre Nummer. Eine Freigabe zählt nur weiter, wenn der Eintrag, der sie erteilt hat, noch prüfbar ist und der freigegebene Inhalt nachweislich derselbe ist, also dieselben Blöcke mit demselben `ctHash`. Sonst ist sie neu nötig.
- **Verbrauchte IDs:** Der Stand nennt alle bekannten, auch von endgültig gelöschten Tickets. Keine wird wieder vergeben.
- **Wiederholte Vorgänge:** Findet ein Agent seinen Vorgang vor dieser Grenze, lautet die Antwort `outcome_unknown` mit dem heutigen Stand des Objekts. Der Client wiederholt ihn nicht von selbst.
- **Laufende Übernahme:** `close` enthält dann keinen Stand. Die Übernahme gilt wie heute als unterbrochen und kann nur verworfen werden. Nennt `close` verworfene Abschlüsse oder wurde das Projekt endgültig gelöscht, verwirft es sie wie heute selbst.
- Der Stand muss die Board-Regeln erfüllen. Das prüft der Client vor dem Senden mit demselben Code wie alle anderen.
- Fehlende Texte und Bilder sind als fehlend genannt. Kommt ihr Block mit passendem `ctHash` zurück, wird er geprüft und wieder angezeigt. Fehlende Werte ersetzt der Stand endgültig.
- Kann ein Client den Stand nicht öffnen oder bricht er die Regeln, ist das Projekt für ihn nur lesbar bis zum letzten gültigen Eintrag, mit Hinweis an den Eigentümer, einen neuen Stand zu signieren. Das ist ein weiteres `close` mit höherer Nummer.

**Verschlechterung gegenüber Format 1:** Geht der Projektschlüssel einer Epoche überall verloren, sind auch Spalten, Gruppen und Zuweisungen aus dieser Zeit unlesbar, nicht nur Texte. Das ist der Preis dafür, dass der Server sie nicht kennt. Jeder Rechner eines Mitglieds und der Tresor des Eigentümers haben die Schlüssel, der Fall ist also selten. Hat auch keine Kopie mehr den Klartext, ist er verloren, und die Dokumentation sagt das.

## Rückmeldung an Agenten

Der eigene Client prüft Regeln vor dem Senden, ein ehrlicher Client erzeugt also keine nicht anerkannten Einträge. Nach verlorener Antwort sucht er den Vorgang in der Kette:

| Zustand | Antwort |
|---|---|
| in der Kette und anerkannt | Ergebnis mit Hinweis `repeated`, wie heute |
| in der Kette, nicht anerkannt | Fehler mit Grund, nichts wurde geändert |
| nicht in der Kette | erneut senden, gleiche Vorgangs-ID |
| Server nicht erreichbar | „vielleicht gespeichert“, wie heute |

Ein `batch` bleibt je verschlüsseltem Projekt ein einziger Eintrag, also alles oder nichts.

## Endgültig löschen

1. Das Ticket ist als gelöscht markiert. Der Client des Eigentümers sammelt alle seine Inhaltsblöcke: aus dem gesamten Verlauf, aus festgestellten Ständen, aus nicht anerkannten Einträgen und aus allen beiseitegelegten Verläufen.
2. Er prüft Markierung, Zuordnung und Vollständigkeit **vor** dem Unterschreiben. Danach kann niemand mehr widersprechen.
3. Der Server entfernt die Blöcke überall in derselben Transaktion und bereinigt danach die Datei. Ist sie gerade belegt, holt er das wie heute nach und meldet es.
4. Alle Clients löschen genau die genannten Blöcke, auch solche mit reinem Prüfzugriff.

- **Eine Entscheidung für alle:** Ein vom aktuellen Eigentümer signiertes `remove` gilt immer. Ein „ungültiges“ gibt es nicht, weil der Server schon gelöscht hat. Einen Fehler darin kann nur der Client des Eigentümers verhindern, darum Schritt 2.
- **Früherer Eigentümerschlüssel:** Löschungen, die mit ihm signiert sind, führt nach einem Wechsel niemand aus, bis der Eigentümer das Projekt bestätigt hat. Wie heute. Ihre Liste `rejected` zählt ebenfalls erst dann. Fehlen Inhalte schon, zeigt der Client bis dahin nur, was sich ohne diese Liste sicher ergibt, und kennzeichnet den Rest als unbestätigt. Geschrieben wird in dieser Zeit ohnehin nicht.
- **Später gelieferte Kopien:** Gelöschte IDs lehnt der Server ab. Bringt ein zurückkehrender Rechner neue Blöcke zu einem gelöschten Ticket, erkennt das der Client des Eigentümers beim nächsten Abgleich und schreibt ein weiteres `remove`.
- **Nicht anerkannte Einträge** darf der Eigentümer ganz leeren, auch ihre Kopfblöcke, denn `rejected` hält das Urteil fest. Ein Mitglied kann den Speicher also nicht dauerhaft füllen.
- **Aufgegebener Kopf:** Fehlt ein Kopfblock überall, werden alle Blöcke dieses Eintrags endgültig gelöscht. Sonst blieben Inhalte liegen, die niemand mehr einem Ticket zuordnen kann. Was die eigene Kopie davon noch hat, kommt neu verschlüsselt in den festgestellten Stand.
- **Aufgegebene Epoche:** Ebenso werden alle Blöcke dieser Epoche endgültig gelöscht, auch wenn sie noch da sind. Ohne Schlüssel könnte niemand sagen, welche zu einem später gelöschten Ticket gehören. Vorher rettet der Client alles aus der eigenen Kopie. Er sagt ausdrücklich, dass der Schritt endgültig ist, falls der Schlüssel doch noch auf einem ausgeschalteten Rechner liegt.
- **Unlesbare beiseitegelegte Verläufe** werden beim nächsten `close` genauso behandelt: bestätigen und endgültig löschen, oder den Abschluss verschieben, bis der Schlüssel da ist.
- **Löschaufträge aus anderen Verläufen:** Vor einem `close` gleicht der Client alle bekannten Verläufe ab. Er ergänzt den Auftrag um die Blöcke desselben Tickets in jedem davon.

**Projekt endgültig gelöscht:** Der Server entfernt alle Blöcke, auch Köpfe, und alle eingepackten Projektschlüssel. Alle äußeren Einträge mit Signatur und Hashes bleiben, damit die Kette prüfbar ist. Danach sind nur noch `owner`, `close`, `takeover: verworfen` und `takeover: altes Projekt gelöscht` erlaubt, mit leerem `blocks`, ohne neue Epoche, Zugriffsliste oder festgestellten Stand. Dafür braucht niemand einen Projektschlüssel.

## Eigentümerwechsel

Ablauf und Schutz bleiben wie in Format 1: neue Schlüssel nur nach persönlichem Vergleich des Fingerabdrucks, je Projekt ein Eintrag mit `owner`, neuer Epoche und neuer Zugriffsliste, bis dahin nur Lesen (`owner_changed`). Da alles unter `admin` steht, kann der Server es weiter prüfen. Offene Übernahmen, Papierkorb und offene Rücksicherungen werden wie heute behandelt.

## Rücksicherung eines Backups

| Aufgabe | Wer |
|---|---|
| Einträge zurückliefern, Kette fortsetzen, andere Verläufe beiseitelegen | Server, anhand `prev`, Signatur und `ctHash` |
| Nennen, welche Blöcke und Epochen fehlen | Server |
| Zuordnen zu Tickets und Feldern, letzte bekannte Werte, Ersatzwerte | Client des Eigentümers |
| Prüfen, dass `close` genau das Fehlende aufgibt | Server (Block-IDs, Epochen) und Client (Bedeutung) |
| Prüfen, dass nötige Ersatzwerte vorhanden sind | Client |
| Entscheiden, ob dem Verlauf des Servers zu folgen ist | jeder Client, anhand `close.number` und verworfener Abschlüsse |

- **Alles Verlorene** führt zum festgestellten Stand, siehe oben. Andere Fälle gibt es nicht.
- **Reiner Prüfzugriff** genügt zum Vergleichen, Nachliefern, Beiseitelegen und lokalen Löschen, weil dafür alles außen steht. Den Projektschlüssel braucht er nicht.
- Vor dem Abschluss vergleicht der Client wie heute mit der eigenen Kopie und unterschreibt nur, was angezeigt wurde.

## Versionierung

Clients wissen immer, womit sie sprechen, auch in Zukunft. Zwei Nummern, beide signiert:

- **`format`** (jetzt 2): Aufbau, Verschlüsselung, Blockgröße. Je Projekt fest. Es gibt keine einzeln verhandelbaren Verfahren, damit niemand ein schwächeres aushandeln kann.
- **`rules`** (jetzt 1): Bedeutung der Änderungen und Board-Regeln, etwa ein neues Ticketfeld. Steigt nur, durch einen Eintrag des Eigentümers, und gilt ab dem nächsten. Alte Regeln bleiben im Code, damit frühere Einträge gleich ausgewertet werden, mit festen Testvektoren je Nummer. Vor dem Anheben zeigt der Client, welche Agenten die neue Nummer noch nicht beherrschen. Das melden sie dem Server bei der Anmeldung, es ist nur ein Hinweis. `rules` gilt nur für verschlüsselte Inhalte. Alles unter `admin` hängt allein an `format`, damit auch ein veralteter Client Löschungen und entfernte Mitglieder mitbekommt.

Ein neues `format` für bestehende Projekte bedeutet eine Übernahme in ein neues Projekt, mit demselben Ablauf wie bei unverschlüsselten. Das ist erst für ein Format 3 zu bauen.

**Ausweis des Projekts:** `{projectId, format, owner, sig}`, getrennt vom ersten Eintrag. Sein Aufbau ändert sich nie. Er sagt auch einem alten Client, dass ein neueres Format wirklich vom Eigentümer stammt. Der erste Eintrag nennt seinen Hash. Nach einem Eigentümerwechsel signiert der neue Schlüssel ihn neu, und der `owner`-Eintrag nennt den neuen Hash. Gültig ist er, wenn ihn der Schlüssel signiert hat, dem das Projekt laut Kette gerade gehört. Bis zum `owner`-Eintrag ist das der frühere, und das Projekt bleibt lesbar. Ein Ausweis, der hinter der Kette zurückbleibt, gilt nicht. Bei einem unbekannten Format, dessen Kette der Client nicht lesen kann, zählt nur der aktuelle Schlüssel des Eigentümers.

| Fall | Verhalten |
|---|---|
| bekannt, Ausweis gültig | normal |
| bekannt, Ausweis fehlt oder ungültig | Alarm, denn in Format 2 gehört er dazu |
| dieses Projekt hatte schon ein anderes Format | Alarm, egal ob neuer oder älter, denn das Format ist fest |
| neuer, Ausweis gültig | „Dieses Projekt nutzt Format 3. Aktualisiere agentboard-client.“ Andere Projekte funktionieren weiter |
| neuer, Ausweis fehlt oder ungültig | „Der Server nennt ein unbekanntes Format. Das ist nicht bestätigt.“ Keine Aufforderung zum Aktualisieren |
| `rules` neuer als bekannt | Projekt nur bis zu diesem Eintrag lesbar, schreiben gesperrt, Hinweis zum Aktualisieren |

Dasselbe Verhalten bei „neuer“ gilt für Tresor, Verzeichnis, Kopplung und lokale Dateien, die schon eigene Nummern haben oder eine erhalten.

**Verbindung:** Client und Server nennen im signierten Teil des Handshakes die Formate, die sie beherrschen. Passt keines, lautet der Fehler `client_outdated` oder `server_outdated`. Einen Client ohne diese Angabe, also 0.1.0, weist der Server schon bei der Anmeldung mit `client_outdated` ab.

## Unverschlüsselte Projekte übernehmen

Der einzige Weg für bestehende Projekte.

| Zustand | Altes Projekt | Neues Projekt |
|---|---|---|
| läuft | schreibgeschützt | nur Einträge des Eigentümers |
| freigegeben | **bleibt schreibgeschützt**, als Archiv | normal |
| verworfen | wieder beschreibbar | endgültig ausgeblendet |
| altes gelöscht | entfernt | normal |

**Was mitkommt**, wie heute: alle Tickets, auch gelöscht markierte, mit Gruppe, Spalte, Priorität, Art, Abhängigkeiten und bisherigem Verlauf; Kommentare; Spalten mit Anweisungen; Entwürfe, Screenshots und Abläufe in ihrer neuesten Fassung. Zuweisungen bleiben nur für Agenten, die Mitglied sind, die übrigen nennt der Client vorher. Frühere Prüfungen und Freigaben werden als Angabe erwähnt und zählen nicht. Bei einer Gruppe mit mehreren Agenten fragt der Client.

**Damit der Server altes und neues schwer zuordnen kann:**

1. Der Client liest zuerst das ganze alte Projekt samt allen Dateien. Erst danach schreibt er. Zum Vergleich liest er wieder alles in fester Reihenfolge.
2. Alle Pakete einer Übernahme haben dieselbe Zahl Blöcke, mindestens 64 und groß genug für den größten Inhalt des Projekts. Ein Paket mischt Inhalte vieler Tickets. Das letzte wird aufgefüllt.
3. Die Verteilung folgt aus dem geheimen Startwert der Übernahme, der verschlüsselt im neuen Projekt liegt. Nach einer Unterbrechung, auch auf einem anderen Rechner des Eigentümers, ergibt sich dieselbe Verteilung. Schon vorhandene Pakete werden erkannt und nicht doppelt geschrieben.
4. Clients sammeln die Einträge einer Übernahme und werten sie erst bei der Freigabe gemeinsam aus, in fester Reihenfolge: Projekt und Spalten, Tickets, Abhängigkeiten, Kommentare, Entwürfe und Abläufe, Screenshots, Zuweisungen, zuletzt die Löschmarkierungen, je nach ursprünglicher Zeit und ID. Innerhalb der Übernahme verweist alles über IDs aufeinander, nicht über Eintragsnummern. Als Fassung zählt für jedes Objekt der Eintrag der Freigabe. Bricht irgendetwas eine Regel, gilt die ganze Übernahme nicht.
5. Vor der Freigabe rechnet der Client des Eigentümers denselben Stand mit demselben Code aus und vergleicht ihn mit dem alten Projekt. Wurde inzwischen ein Mitglied entfernt, enden dessen Zuweisungen vorher sichtbar.
6. Clients laden immer ganze Einträge der Reihe nach, nie einzelne Blöcke. Die Schnittstelle bietet keinen Einzelabruf, sonst verriete er, welche Blöcke ein Ticket oder Bild bilden.

Zuordenbar bleibt: Wird später ein Ticket endgültig gelöscht, verrät die Zahl seiner Blöcke möglicherweise, welches alte es war, solange altes Projekt, Backups oder Protokolle existieren. Der Client empfiehlt daher, das alte Projekt nach der Freigabe zu löschen.

**Altes Projekt löschen:** wie heute erst nach erneutem Vergleich mit dem freigegebenen Stand und Rettung nachträglicher Änderungen. Neu: Der Client entfernt auch den Klartextnamen einer früheren Freigabe (`allow-plain`) aus dem signierten Projektverzeichnis, und der Server behält keine ältere Fassung. Das Verzeichnis, das jeder eingerichtete Agent liest, nennt stattdessen die ID des alten Projekts als endgültig gelöscht, ohne Namen und ohne Hinweis auf das neue. Daran erkennen auch Clients, die nicht Mitglied des neuen sind, dass sie ihre lokale Freigabe und alle gemerkten Namen löschen müssen. Eine bloß widerrufene Freigabe löst das nicht aus. Wird das unterbrochen, holen sie es beim nächsten Start nach. Ältere Backups enthalten alles weiter lesbar, das sagt der Client vor der Freigabe.

**Reste von Format 1:** Der Server löscht gespeicherte Projekte in Format 1 nicht, sondern meldet, dass diese Version sie nicht öffnen kann.

## Mengen und Transport

Eine kleine Änderung belegt 2 Blöcke, 5000 davon rund 160 MB. Neue Rechner laden das einmal. Größte Inhalte: Bild 6 MiB, HTML 512 KiB, Text 12 MiB wie in unverschlüsselten Projekten (heute etwa 45 MB).

Der Server begrenzt je Agent Blöcke pro Minute und den Anteil am Speicher des Projekts. Der Eigentümer hat eine eigene Reserve, damit er immer löschen und Mitglieder entfernen kann.

Blöcke liegen binär in SQLite. `/e` überträgt heute JSON mit Base64. Der binäre Weg ist ein eigenes Arbeitspaket mit neuer Transportnummer, samt Aufteilung großer Nachrichten, Ereignissen und Abbrüchen.

## Reihenfolge der Umsetzung

1. Verbindliche Formatbeschreibung in `e2e-format.md`: genaue Bytes, Längen, Grenzen. Feste Testvektoren und eine unabhängige Prüfung in Python, auch der Signaturen und Schlüssel, die sich nicht ändern.
2. Messung von 8 und 16 KiB an echten Boards: einzelne Änderungen, Kommentare, `batch`, Übernahme mit Bildern, neuer Rechner. Danach ist die Blockgröße fest.
3. Block, Eintrag, Ausweis, Versionierung.
4. `applyEntry` mit nicht anerkannten Einträgen, ihrer Liste und dem festgestellten Stand.
5. Server: Annahme, Verwaltung, Speichern, Löschen, Ereignisse, Kontingent. Binärer Transport.
6. Client: Projekt, Anhänge, lokale Kopie, Rückmeldungen.
7. Übernahme, Rücksicherung, Eigentümerwechsel.
8. Dokumentation, Durchlauf mit Frontend und zwei MCP-Clients, unabhängige Prüfung.

Veröffentlicht wird erst alles zusammen.

## Abnahme

**Metadaten**
- Tabellen, Protokoll, Ereignisse und Schnittstellen enthalten für verschlüsselte Projekte nur Felder aus einer festen Erlaubnisliste. Ein Test schlägt bei jedem weiteren Feld fehl.
- „Priorität ändern“, „verschieben“, „zuweisen“ und „kurzer Kommentar“ erzeugen Einträge mit gleichen Feldern und gleicher Länge.
- Bei der Übernahme liest der Client in jedem Lauf zwischen dem ersten und letzten Paket nichts vom alten Projekt. Alle Pakete sind gleich groß.
- Es gibt keinen Aufruf, der einzelne Blöcke liefert.

**Gleicher Stand**
- Ein Rechner mit vollem Verlauf und ein neuer zeigen nach endgültigem Löschen dasselbe, auch bei `batch` über mehrere Tickets, Gruppen, Abhängigkeiten und nicht anerkannten Einträgen. Zusätzlich mit zufällig erzeugten Verläufen geprüft.
- Dasselbe gilt nach einer Rücksicherung mit fehlenden Werten, fehlendem Anlegen eines Tickets und verlorener Epoche, auch für einen Rechner, der später mit der alten Fassung zurückkommt.
- Von zwei gleichzeitigen Übernahmen desselben Tickets durch Agenten gelingt genau eine.
- Ein ungültiger Eintrag eines Mitglieds hält niemanden auf. Ein Mitglied kann weder durch Menge noch durch fremde Block-IDs andere am Arbeiten hindern oder ihre Inhalte löschen lassen.

**Bösartiger Server**
- Rechner mit bekanntem Stand: Weglassen, Vertauschen, Zurückspielen, Verdoppeln und zweierlei Inhalt lösen Alarm aus.
- Neuer Rechner: Er erkennt Lücken und Fälschungen, aber keinen vollständigen älteren Stand. Das steht so in der Dokumentation.

**Löschen**
- Nach dem Eintrag sind die Blöcke nicht mehr abrufbar, nach gemeldeter Bereinigung weder in Datenbank noch WAL, nach dem Abgleich nicht mehr in Kopien ehrlicher Clients.
- Später gelieferte Kopien des Gelöschten bleiben nicht liegen.
- Nach dem Löschen eines übernommenen Projekts, das vorher mit `allow-plain` freigegeben war, steht auch sein Name nirgends mehr, weder auf dem Server noch bei ehrlichen Clients nach dem Abgleich.

**Versionen**
- Ein erfundenes Format 3 mit gültigem Ausweis führt bei einem neuen Projekt zur Aufforderung, ohne Ausweis zu „nicht bestätigt“. Bei einem bekannten Projekt ist es ein Alarm.
- Client 0.1.0 erhält `client_outdated`.

**Bestand**
- Alle übertragenen Tests zu Übernahme, Rücksicherung, Eigentümerwechsel, Kopplung und Versionskonflikten bestehen.

## Entschiedene Fragen

1. **Blockgröße:** 8 KiB nach der Messung.
2. **Signierter Zwischenstand:** nur nach Datenverlust, mit eigenen Blöcken je Ticket. Nicht als Abkürzung für neue Rechner.
3. **Zahl der Blöcke:** wird je Eintrag samt Kopf aufgefüllt, nicht je Inhalt.
4. **Mischen bei der Übernahme:** reicht allein nicht, daher die sechs Maßnahmen oben und die genannte Restunsicherheit.
5. **Projekte als gelöscht markieren:** dürfen Mitglieder weiterhin, damit Agenten dafür keinen Menschen brauchen.
