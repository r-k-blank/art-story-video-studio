# Contractul adaptorului vocal Studio–MyVoice

Etapa F1-03, sursă actualizată la 11 noiembrie 2026. Adaptorul se atașează numai la serviciul MyVoice pornit separat. Nu lansează sau închide serviciul, nu încarcă direct modele și nu adoptă încă WAV-ul în proiect. Bifa tichetului și rezultatele finale sunt urmărite în [backlog](BACKLOG_IMPLEMENTARE.md) și [jurnalul de implementare](PROGRES_IMPLEMENTARE.md).

La cererea utilizatorului din 11 noiembrie 2026, **nu se mai construiesc installere până la finalizarea tuturor obiectivelor**. Această etapă este livrată în sursă și verificată prin teste; installerul construit anterior nu conține adaptorul descris aici.

## Conectare și identitate

Configurația vine exclusiv din setările serverului Studio: directorul MyVoice și UUID-ul vocii salvate. `MYVOICE_DATA`, dacă există în mediul Studio, stabilește același director efectiv de date ca în MyVoice; altfel se folosește `data` în instalarea configurată. Proiectele și payload-urile din browser nu pot furniza o adresă HTTP sau un executabil alternativ.

`myvoice-runtime.ts` citește registrul local `service-instance.json`, maximum 16 KiB, din directorul DATA verificat. Acceptă numai starea `running`, contractul versiunea 1, UUID canonic, PID pozitiv, port valid și hashul directorului DATA. Conexiunea folosește direct `127.0.0.1` și portul registrului; nu urmează redirecturi și nu utilizează proxy-uri din mediu.

Înainte de operații, adaptorul verifică identitatea prin `/api/integration/health`, obține sesiunea restrânsă și recitește registrul. PID, port, `instance_id` și `data_root_id` trebuie să corespundă. Fiecare răspuns API trebuie să conțină antetul `X-MyVoice-Instance` așteptat; o schimbare de instanță oprește folosirea răspunsului. Conectarea nu presupune că portul 7860 aparține automat MyVoice.

Răspunsurile JSON au limite de dimensiune și timeout, iar așteptarea poate fi întreruptă. Tokenul MyVoice rămâne numai în memoria backendului Node. Nu apare în răspunsurile Studio, în proiect, în registrele operațiilor sau în browser.

## Extensiile MyVoice

| Rută MyVoice | Contract |
|---|---|
| `GET /api/integration/session?instance_id={uuid}` | Identitatea instanței și tokenul; fără voci, joburi sau istorie personală. Query-ul trebuie să conțină exact un UUID canonic. |
| `GET /api/integration/voices/{uuid}?instance_id={uuid}` | Numai `id`, `name`, `duration_seconds`, `reference_sha256` pentru vocea cerută. Nu substituie altă voce. |
| `POST /api/plans`, `POST /api/jobs`, `GET /api/jobs/{uuid}` | Acceptă `X-MyVoice-Instance`; verificarea se face pe instanța capturată de cerere, înainte de operația protejată. |

Sesiunea sau vocea cerute pentru altă instanță produc `409`; o instanță care se închide produce `503`. Pentru compatibilitatea interfeței MyVoice existente, antetul de instanță rămâne opțional la rutele sale vechi. Adaptorul Studio îl trimite la toate apelurile API.

Citirea vocii limitează metadatele la 64 KiB și referința la 25 MiB, verifică tipurile, respinge căile rezolvate în afara DATA și calculează hashul în flux. O referință schimbată în timpul citirii este respinsă. Contractul de sănătate anunță `integration_session`, `voice_lookup` și `instance_header`, pe lângă capabilitățile din [contractul joburilor MyVoice](CONTRACT_JOBURI_MYVOICE.md).

## API-ul Studio

Toate rutele folosesc autentificarea și protecția Host/Origin existente în Studio. Browserul comunică numai cu Studio. Datele publice sunt validate și restrânse la câmpurile necesare; diagnosticele brute MyVoice și căile sale nu sunt retransmise.

| Rută Studio | Cerere / rezultat |
|---|---|
| `GET /api/voice/providers/myvoice/status` | Identitate verificată, vocea selectată, limite, disponibilitatea celor două motoare, cinci profiluri și capabilități. `ready` înseamnă că cel puțin un motor este disponibil; nu reprezintă o probă GPU sau o audiție. |
| `GET /api/voice/providers/myvoice/profiles` | Numai profilurile aprobate și limitele. |
| `POST /api/projects/{project_id}/voice/plan` | Opțional `{ "engine": "indextts", "mode": "manual" }`; alternativ `cosyvoice` și `suggested`. Returnează un `plan_id`, hashul scenariului, vocea și planul MyVoice. Nu generează audio. |
| `POST /api/projects/{project_id}/voice/jobs` | `{ "plan_id": "UUID", "operation_id": "UUID" }`. Salvează intenția și trimite lucrarea către coada MyVoice; răspuns `202`. |
| `GET /api/projects/{project_id}/voice/jobs/{operation_id}` | Consultă operația salvată și, când există ID-ul jobului, actualizează starea din MyVoice. Nu retrimite automat o operație cu acceptare necunoscută. |
| `POST /api/projects/{project_id}/voice/jobs/{operation_id}/stop-waiting` | Cere explicit `{ "acknowledge_continues": true }`; marchează oprirea așteptării în Studio. **Nu anulează sinteza MyVoice.** |

Rutele de plan și submit resping câmpurile suplimentare. `plan_id` și `operation_id` sunt UUID-uri canonice. Clientul trebuie să păstreze `operation_id` înaintea primului submit și să îl refolosească la retry, împreună cu același `plan_id`.

## Scenariu și plan fixate

Planificarea folosește exclusiv scenariul salvat cu statusul `editor_approved`, nu text transmis de browser. Sunt acceptate 1–2.000 de caractere Unicode, fără spații marginale sau surrogate nevalide. Depășirea limitei cere editare și reaprobare; textul nu se trunchiază.

Implicit, API-ul Studio cere un plan manual pentru IndexTTS; modul `suggested` folosește regulile MyVoice. Acest adaptor nu cere Ollama sau alt AI pentru planul vocal. Planul versiunea 2 conține pasajele canonice MyVoice, textul exact, presetul, motorul, UUID-ul vocal, seed-ul, viteza și motivul. Sunt acceptate numai cele cinci profiluri existente: `index_calm`, `index_tense_subtle`, `index_tense_clear`, `cosy_tense_subtle`, `cosy_angry`. Fiecare motor ales trebuie să fie disponibil.

Planul salvat fixează hashul scenariului, vocea și hashul referinței, configurația și identitatea DATA. Dacă textul sau setările sunt modificate în timpul apelului, rezultatul nu este salvat ca plan curent. Schimbarea referinței sau a directorului DATA cere verificare și plan nou.

## Operații persistente și retry

Registrele se află în `voice/plans/{plan_id}.json` și `voice/operations/{operation_id}.json`, în proiect; `voice/operations/active.json` indică operația activă. Scrierea folosește fișier temporar, fsync și rename. Căile și identitățile sunt verificate, iar citirea unui registru este limitată la 256 KiB. Aceste operații nu rescriu `project.json` sau audio-ul aprobat.

Înainte de primul submit, Studio salvează întregul payload: textul aprobat, planul și seed-urile, hashul cererii, vocea și cheia `external_request_id` de forma `studio:{project_id}:{operation_id}`. Retry-ul folosește exact acest snapshot, inclusiv după restartul Studio. Nu produce un plan sau seed nou. Legătura jobului întors este verificată după cheia externă, hash, text, voce și motor.

Stările operației includ `submitting`, `submission_unknown`, `queued`, `running`, `completed` și `failed`. Pierderea conexiunii sau expirarea așteptării după submit nu dovedesc refuzul jobului: Studio păstrează `submission_unknown` și intenția inițială pentru retry. Un job deja cunoscut este returnat la submit repetat; GET consultă evoluția lui fără să creeze alt job.

O operație în așteptare împiedică pornirea altei operații în același proiect până la clarificare, stare terminală sau oprirea explicită a așteptării. Chiar și atunci, MyVoice poate continua sinteza acceptată. Acesta este controlul operației locale; anularea reală și coordonarea GPU între clienți aparțin F1-05 și F1-04.

Răspunsurile includ `stale` când scenariul sau setările curente diferă de snapshot. O operație veche poate fi consultată, însă nu devine automat vocea proiectului. Erorile de serviciu absent/incompatibil, sesiune schimbată, voce lipsă, motor indisponibil, coadă plină, conflict, job șters, timeout și conexiune întreruptă au coduri și mesaje fixe. Nu se transmit automat textele brute din excepțiile MyVoice.

## Interfață, verificare și etapele rămase

În setări există **Check running MyVoice**: verifică serviciul deschis separat, vocea și profilurile disponibile. Păstrează separat **Check MyVoice installation**, care verifică fișierele și importurile CPU. Niciunul dintre aceste două butoane nu trimite o cerere de sinteză.

Un registru rămas după oprire, al cărui port nu mai ascultă, nu confirmă un serviciu activ. MyVoice trebuie deschis separat sau repornit după actualizarea sursei. Verificarea curentă a instalării utilizatorului nu a confirmat o instanță live; aplicația sa nu a fost pornită sau oprită automat.

Testele automate folosesc date temporare, servicii simulate și probe fără sinteză neurală. O verificare suplimentară Node → serverul MyVoice real a folosit DATA temporar, o referință sintetică silențioasă de cinci secunde, motoare declarate prin mock și worker oprit: cinci profiluri, un pasaj canonic și același job la submit repetat, o singură intrare în coadă. Nu validează vocea Joseff, audiția sau GPU-ul.

Adoptarea WAV-ului imuabil și invalidarea rezultatelor dependente urmează în F4-01; rezervarea GPU în F1-04; generarea și audiția din panoul complet în F6-02. Această etapă nu oferă încă un circuit automat până la video și nu certifică emoția ori identitatea percepută a vocii.
