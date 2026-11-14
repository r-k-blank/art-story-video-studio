# Contractul joburilor MyVoice pentru integrarea locală

Contract local versiunea 1, implementare F1-02 din 11 noiembrie 2026 în `D:/MyVoice`. Acesta descrie API-ul backend; butonul de generare din Studio aparține F1-03 și etapelor de adoptare media. Starea verificării este în [jurnalul de implementare](PROGRES_IMPLEMENTARE.md).

## Identitatea unei operații

`POST /api/jobs` acceptă opțional `external_request_id`: 1–128 caractere ASCII, primul literă sau cifră, următoarele litere, cifre, `.`, `_`, `:`, `-`. Clientul creează și păstrează acest identificator **înaintea primei cereri**. Un retry folosește același identificator și același payload; o producție nouă primește un identificator nou.

Exemplu de structură, pentru documentare:

```json
{
  "external_request_id": "studio:operation:550e8400-e29b-41d4-a716-446655440000",
  "voice_id": "664d5833-ce69-44d0-bbab-35e0771f2987",
  "engine": "indextts",
  "text": "Follow the painted hand toward the brush and the easel.",
  "direction_mode": "direct",
  "preset": "index_calm",
  "speed": 1.0,
  "cleanup": false,
  "seed": 0
}
```

Hashul `request_payload_sha256` este calculat în MyVoice din JSON-ul cererii, fără `external_request_id`, înainte de completarea valorilor implicite și a seed-ului aleator. Cheile obiectelor sunt sortate; ordinea listelor și textul exact sunt păstrate. Câmpurile omise și cele transmise explicit reprezintă payload-uri diferite, inclusiv când ar produce aceeași valoare implicită. Clientul trebuie să refolosească snapshot-ul cererii, fără să reconstruiască alt plan la retry. Valori NaN/Infinity și șiruri Unicode invalide sunt respinse.

Asocierea include `external_request_id`, hashul, `idempotency_version: 1` și ID-ul jobului. Este salvată împreună cu întregul job într-o singură înlocuire atomică a metadatelor, după flush/fsync și **înainte de enqueue**. ID-ul jobului este UUIDv5 determinat intern din identificatorul extern; nu există un index separat care trebuie comis în aceeași tranzacție.

## Retry, restart și ștergere

- Aceeași cerere returnează același job și seed, inclusiv după pierderea răspunsului HTTP sau restart. Verificarea asocierii precede reverificarea mostrei și a modelelor; un rezultat existent poate fi consultat chiar dacă instalația s-a schimbat ulterior.
- Același identificator cu alt payload produce `409`, fără modificarea jobului inițial.
- Un job idempotent rămas `queued` pe disc este reintrodus în coadă. Acoperă și oprirea dintre salvare și enqueue; identitatea este urmărită în coadă, în worker și în backlogul recuperării pentru a evita programarea dublă.
- Un job rămas `running` devine `failed`. Retry-ul returnează această stare; sinteza nu este reluată automat de la mijloc. Joburile vechi fără asociere idempotentă păstrează comportamentul anterior: `queued`/`running` devin `failed` la restart.
- Ștergerea unui job idempotent păstrează o înregistrare minimă `deleted`, cu identificator și hash, ascunsă din istoria interfeței. Consultarea sau retry-ul identic întorc `410`; alt payload cu aceeași cheie întoarce `409`. Textul și fișierele audio sunt eliminate, iar cheia nu poate reînvia o sinteză. O producție nouă cere o cheie nouă.
- Cererile fără `external_request_id` păstrează comportamentul existent și creează joburi distincte. Regenerarea unui pasaj nu primește încă garanția de idempotent submission.

Coada normală rămâne limitată la patru joburi în așteptare, cu un singur worker. Recuperarea poate parcurge un backlog persistent mai mare fără să blocheze pornirea; lucrările noi sunt refuzate cât timp coada este plină sau recuperarea are prioritate. Aceste reguli acoperă crash-ul procesului; nu constituie o garanție privind defectarea discului sau pierderea alimentării.

## Răspunsuri HTTP

| Rută / rezultat | Cod | Comportament |
|---|---|---|
| `POST /api/jobs`, inițial sau retry identic | 202 | Obiectul jobului, cu identitatea și starea sa actuală; poate fi deja terminal. |
| `GET /api/jobs/{id}` | 200 | Un singur job, fără descărcarea întregii istorii. |
| Identificator extern folosit cu alt payload | 409 | Conflict; primul job este păstrat. |
| Job idempotent șters | 410 | Asociere rezervată, fără reprogramare. |
| Job inexistent | 404 | Nu există metadate pentru UUID-ul cerut. |
| JSON/identificator invalid sau coadă plină | 400 | Cererea nu creează o asociere nouă. |
| Host/Origin nepermis sau token lipsă/greșit la mutație | 403 | Cererea este refuzată. |
| Instanța se închide | 503 | Nu acceptă joburi, upload sau ștergeri noi. |

Rămân valabile limita corpului de cerere de 64 KiB, textul de maximum 2.000 de caractere Unicode și validarea celor maximum 24 de pasaje canonice. Mutațiile cer `X-MyVoice-Token`; tokenul nu este inclus în acest document, în proiect sau în logul de progres. Host/Origin rămân restrânse la serviciul loopback.

`GET /api/integration/health` anunță `job_lookup: true` și `idempotent_submission: true`. Anularea reală, eliberarea runtime-ului și progresul structurat rămân indisponibile. Adaptorul Studio trebuie să verifice identitatea instanței înainte să folosească aceste capabilități și să păstreze tokenul numai în memoria backendului.

## Închidere și limitele livrării

Mutațiile aflate deja în execuție sunt drenate, apoi sunt refuzate cererile întârziate. Lockul DATA rămâne dobândit până la oprirea workerului; închiderea repetată a unei instanțe vechi nu modifică registrul proprietarului nou. Launcherul desktop oprește acceptarea HTTP înaintea închiderii aplicației.

Această livrare nu adoptă WAV-uri în Studio și nu schimbă aprobarea scenariului, resursele GPU sau interpretarea vocală. Testele contractului folosesc directoare temporare și motoare simulate; audiția și probele reale de sinteză sunt etape distincte.
