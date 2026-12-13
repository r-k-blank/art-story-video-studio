# Art Story Video Studio

## MyVoice — instalare și conectare la serviciul local

În **Settings** (butonul din dreapta sus) → **Local voice — MyVoice**, configurează folderul MyVoice și ID-ul mostrei salvate. Valorile inițiale indică instalarea `D:/MyVoice` și vocea Joseff deja existentă. Salvează setările și apasă **Check MyVoice installation**. Verificarea citește mostra și calculează amprenta ei SHA-256, verifică fișierele motoarelor și importurile pe CPU; nu generează voce, nu descarcă modele și nu testează sinteza GPU.

Apasă **Check running MyVoice** pentru a verifica serviciul, vocea salvată și interpretările disponibile; nici acest buton nu generează audio. Aplicația desktop instalată încearcă la pornire să asigure serviciul MyVoice partajat, prin ajutorul `myvoice.managed_service` al instalării configurate, ca proces separat de backendul Studio. La închidere Studio își eliberează doar propria înregistrare de client: nu oprește serviciul și nu anulează lucrările altui client (demonstrația completă în aplicația desktop, cu o lucrare activă, rămâne deschisă în tichetul F1-06). În modul de dezvoltare (`npm run dev`) MyVoice se deschide separat. O instanță deja pornită trebuie redeschisă după încheierea lucrărilor active pentru a încărca sursa MyVoice actualizată.

Pentru verificarea din terminal: `npm run voice:check`; pentru inventarul rapid fără procese Python: `npm run voice:check -- --files-only`. Sunt disponibile `--root` și `--voice`, precum și variabilele `ART_VIDEO_MYVOICE_DIR` și `ART_VIDEO_MYVOICE_VOICE_ID`. Un `MYVOICE_DATA` configurat este respectat și apare în raport. JSON-ul arată separat problemele fiecărui motor și versiunile verificate.

MyVoice are acum un contract local de identificare și o blocare pe directorul său de date, pentru a preveni două instanțe care ar putea modifica aceleași lucrări. O instanță MyVoice deja pornită trebuie redeschisă pentru a încărca schimbările de cod. Progresul implementării este urmărit în [backlog](docs/planning/BACKLOG_IMPLEMENTARE.md).

API-ul Studio poate pregăti un plan pentru scenariul salvat și aprobat, trimite o operație vocală persistentă și consulta starea ei. Repetarea aceleiași operații refolosește cererea salvată și același job, inclusiv după restart. Oprirea așteptării în Studio nu anulează sinteza acceptată de MyVoice. Sunt descrise în [contractul adaptorului vocal](docs/planning/CONTRACT_ADAPTOR_VOCAL.md) și [contractul joburilor](docs/planning/CONTRACT_JOBURI_MYVOICE.md).

În **Voice-over, captions, and final render → Saved MyVoice voice** pregătești planul de interpretare, generezi vocea pentru scenariul aprobat și urmărești progresul; înaintea sintezei se verifică memoria GPU liberă. WAV-ul terminat este salvat ca take imuabil, verificat prin decodare completă, și devine vocea proiectului numai după ce îl asculți și apeși **Use this take**; adoptarea nu este niciodată automată. Vocea anterioară, subtitrările și exportul rămân pe disc, iar o voce încărcată manual rămâne disponibilă.

**Interpretarea implicită este cea nativă MyVoice:** presetul calm IndexTTS, ritm 1,00× și pauză de 200 ms între pasaje, fără accente emoționale adăugate. Accentele („Restrained accents”, „Clear accents”) se aleg explicit în **Voice style & listening comparison** și urmează pasajele poveștii; aceeași regulă se aplică și rulărilor automate AutoDraft, care păstrează interpretarea calmă. Dacă ai rescris manual scenariul, interpretarea calmă rămâne disponibilă; accentele cer o poveste regenerată pentru textul curent.

**Versiunea desktop 1.2.6:** pentru produsul „Art Story Video Studio 1.2”, conține:
- corecțiile auditului din 14 noiembrie 2026;
- prompturile de conținut din 15 noiembrie 2026 (hook-uri, scenariu, titlu, descriere, hashtaguri și cameră);
- reparația verificării editoriale: termenii din surse nu mai sunt definiți din cunoștințe generale, iar un draft respins este rescris automat o dată înainte de eroare;
- camera condusă de narațiune: subiectul numit apare în cadru, regizorul AI cunoaște limita reală de zoom și partea vizibilă a tabloului, fără tăieturi între încadrări identice și fără dus-întors pe același subiect;
- interfața compactă: bară de sus cu Settings ca panou suprapus, navigare pe pași cu bife, bara proiectului pe un rând, pasul 4 reorganizat și afirmațiile afișate o singură dată;
- cercetarea găsește articolul Wikipedia despre tablou și păstrează descrierea scenei, iar scenariul are o întorsătură și un final cu răspuns, ideea principală și buclă spre primul cadru.

Installerul actualizează o instalare 1.2.0–1.2.5 existentă, iar instalările 1.0 și 1.1 rămân separate pe calculator. Proiectele și setările folosesc în continuare directorul de date Studio existent. Installerele anterioare rămân disponibile în `build/downloads`.

## Acoperirea audio și verificarea camerei

Planul AI acoperă durata completă a fișierului audio, inclusiv pauzele și liniștea de după ultimul cuvânt. Aplicația poate ajusta rotunjiri de până la 0,15 s și intervale de cel mult 2 s confirmate ca lipsite de vorbire prin alinierea cuvintelor; nu acceptă automat porțiuni de narațiune omise.

Mișcările consecutive identice de apropiere sau retragere continuă până la finalul intervalului comun, păstrând secvențele din editor. Astfel, o retragere care ajunge deja la cadrul complet nu lasă următoarea secvență blocată. Previzualizarea folosește aceeași mișcare ca exportul. Verificările de mișcare și decodare rămân active; un export respins arată cauza și păstrează rezultatul anterior. Diagnosticul ultimei randări este în `camera-last-check.json`, în folderul proiectului.

Dacă accelerarea GPU a alinierii vocale nu este disponibilă, aplicația poate finaliza alinierea pe CPU. Mesajul informativ nu blochează exportul. Cuvintele cu încredere scăzută sunt afișate cu timpi și pot fi apăsate pentru a asculta momentul din voce. Bibliotecile CUDA/cuDNN pentru GPU se configurează separat.

## Titlu, descriere și hashtaguri

Pachetul include un titlu recomandat și două alternative cu unghiuri diferite: povestea, detaliul vizual și o variantă ușor de căutat, care numește opera sau artistul. Instrucțiunile din `publishing-copy.ts` cer:
- ideea principală în primele 40 de caractere ale titlului, adică partea pe care o arată telefonul;
- o descriere de 45–90 de cuvinte, al cărei prim rând (sub 125 de caractere) funcționează ca al doilea hook;
- 3–5 hashtaguri: artistul, opera sau subiectul, o temă susținută de surse și cel mult două etichete generale.

Verificările automate resping descrierile care încep cu „Discover” sau „Explore”, linkurile și hashtagurile din descriere, clickbait-ul, lipsa etichetei artistului și titlurile care nu numesc nici opera, nici artistul. Alegerea editorială rămâne la tine.

În fluxul de poveste (30–90 s), textul de publicare se scrie automat, într-o cerere separată, după ce scenariul trece verificarea. Dacă cererea eșuează, scenariul se păstrează, iar textul provizoriu e marcat ca atare.

## Hook-uri, scenariu și durată

**Prepare three hooks** caută întâi unghiul cel mai puternic al tabloului, apoi scrie trei hook-uri din familii diferite: context istoric, detaliu, relație, contrast sau provocare pentru privitor. Fiecare hook vine cu primul cadru și cu scoruri de la 1 la 5 pentru specificitate, curiozitate, dovezi și răspuns. Prima propoziție trebuie să funcționeze singură în circa trei secunde; formulele generice („Did you know”, „In this video”) și clickbait-ul sunt trimise înapoi la corectare.

**De unde vin faptele:** din afirmațiile verificate sau din citate exacte ale extraselor de surse (Wikipedia, muzeu, sursele tale). Citatele sunt comparate local cuvânt cu cuvânt și apar la „Claims to verify” înainte de aprobare. Un termen din surse (de exemplu „narodnik”) se explică numai cu ce spun sursele, nu din cunoștințe generale.

**Cercetarea găsește articolul despre tablou:** dintre rezultatele Wikipedia este ales articolul care se prezintă, în primele rânduri, ca o operă de artă și îl numește pe artist. Rangul în căutare nu mai decide; paginile de tip „1851 in Russia” sau listele sunt excluse, la fel și un articol despre un sonet, poem sau film inspirat de tablou (de exemplu „Washington Crossing the Delaware (sonnet)”). Un titlu tradus diferit (de exemplu „Inspecting a Bride in a Merchant's House” pentru „Major's marriage proposal”) este găsit prin căutarea exactă în textul articolului. Din articol se păstrează identificarea, apoi secțiunile care descriu scena și sensul ei (Description, Plot, Composition, Characters, Interpretation), apoi restul introducerii și istoria, apoi celelalte secțiuni cât mai încape (un articol scurt își poate ține povestea sub un titlu ca „Painting”); studiile, reproducerile și bibliografia sunt lăsate deoparte. Dacă nu există un articol despre acest tablou, aplicația o spune lângă surse, iar scriitorul primește avertismentul până când adaugi o sursă proprie.

Câteva reguli pentru alegerea articolului:
- Pagina pictorului nu este luată niciodată drept articolul despre tablou, chiar dacă scrie „His best-known painting is …”.
- Un articol cu exact titlul tabloului câștigă clar în fața paginilor care doar îl menționează (de exemplu *Portrait of Théodore Géricault*). Excepție: titlurile cu precizare de film sau roman între paranteze.
- Textul complet al articolului rămâne pe calculator, lângă extras. Nu este trimis întreg la AI; din el sunt luate doar propozițiile la care trimit directivele tale.

**Structura scenariului (fluxul de poveste):** hook → prima descoperire în circa 8 secunde → pași care răspund fiecare la întrebarea lăsată de cel dinainte și deschid una nouă → o singură **întorsătură** („turn”) în a doua jumătate, faptul care schimbă felul în care citești scena → **finalul**: răspunsul la întrebare într-o propoziție simplă, ideea principală a tabloului și o frază scurtă care trimite privirea înapoi la primul cadru, pentru buclă. Întrebarea centrală privește oamenii și ce se întâmplă între ei, nu un obiect izolat. Verificări locale resping finalurile care se încheie cu un disclaimer („does not prove”, „we may never know”) sau care repetă o frază anterioară. În camera poveștii, întorsătura începe cu o tăietură spre dovada ei când schimbă subiectul.

**Verificarea editorială:** o cerere separată compară scenariul nou cu dovezile. Dacă găsește afirmații nesusținute, scenariul este rescris automat o singură dată, primind acele observații, iar varianta nouă este verificată din nou. Eroarea apare numai dacă și varianta rescrisă este respinsă; scenariul salvat rămâne neschimbat. Revizuirea adaugă două cereri AI, care pot fi taxate de furnizorul cloud.

**Context trimis AI-ului:**
- notițele editoriale ale proiectului;
- titlurile și deschiderile ultimelor proiecte, ca să nu se repete aceeași formulă.

Un îndemn de final, de exemplu „Follow for more art minds.”, apare numai dacă îl ceri în notițe.

**Instrucțiuni verificate în notițe (directive).** Un rând din notițele editoriale care începe cu una dintre etichetele de mai jos nu mai este doar o sugestie: Studio îl verifică după fiecare răspuns AI. Ghilimelele înseamnă exact aceste cuvinte; fără ghilimele, rândul este o idee. Etichetele merg și în română (`Final:`, `Titlu:`, `Evită:`) și pot începe cu o liniuță. Restul notițelor rămâne ghidaj liber pentru ton și focus.

```text
Hook: "Taylor Swift put this painting on her album cover."
Ending: "And here she is, still singing."
Title: The dark story behind the painting on Taylor Swift's album cover
Include: Elizabeth Siddal; the bathtub
Avoid: masterpiece, secret
```

- **Hook:** unul dintre cele trei hook-uri este al tău și este selectat automat. Dacă sursele îl susțin doar în parte, modelul îi păstrează numele și schimbă doar ce cer sursele; de exemplu „put this painting on” devine „referenced this painting for”. În acest caz cardul hook-ului e marcat „your hook”, iar o notă spune dacă a fost folosit exact, adaptat sau deloc.
- **Ending / Include:** finalul exact și faptele cerute (numele și cifrele lor trebuie rostite).
- **Avoid:** cuvintele interzise sunt singura regulă obligatorie. Un hook sau un scenariu care le folosește este respins, ca orice altă greșeală.
- **Title:** titlul de publicare este folosit așa cum l-ai scris; titlul generat devine o alternativă. Dacă titlul tău numește pe cineva pe care scenariul nu-l rostește, apare un avertisment.
- **Ce se întâmplă dacă o directivă nu poate fi îndeplinită:** hook-ul, finalul și faptele cerute sunt cerute în prompt și, dacă lipsesc, încă o dată într-o singură cerere de corectare. Dacă modelul tot nu le poate scrie fără să inventeze, draftul valid este păstrat, iar lângă hook-uri și scenariu apare ce nu a fost îndeplinit. O dorință nu te costă niciodată tot draftul.
- **Ce verifică Studio în surse:** fiecare directivă este căutată în extrasele surselor.
  - Ce nu apare în nicio sursă este semnalat sub notițe („Not in your sources yet”) și nu este cerut modelului.
  - Propozițiile din surse care susțin hook-ul sau faptele cerute sunt trimise modelului ca citate posibile. Ele sunt căutate în tot articolul, deci și în secțiunile pe care extrasul le lasă deoparte (de exemplu „Research and preparatory studies”).
  - O idee fără nume proprii („Hook: To paint this raft, he filled his studio with body parts.”) este căutată după cuvintele ei, inclusiv formele apropiate („bodies” ≈ „body”). Cuvintele rare contează mai mult decât cele repetate în tot articolul, cum ar fi „raft”. Un singur cuvânt găsit în surse ajunge ca ideea să fie cerută modelului: hook-ul „He buried his poems with her.” este susținut de „Before her burial…”, chiar dacă „poems” apare în altă propoziție.
  - Fără ghilimele, hook-ul este o idee: modelul scrie un hook construit pe ea. Cu ghilimele, modelul folosește exact cuvintele tale sau le adaptează minimal la ce spun sursele.
  - Nici o directivă nu trece peste regulile de dovezi. Pentru fapte complexe, adaugă-le ca afirmații („claims”) în panoul de dovezi.
- Textul vorbit nu are voie să vorbească despre „surse” sau „dovezi” („not connected in the supplied sources”); o asemenea frază este trimisă înapoi la corectare.

**Durata:** scenariul țintește 2,5 cuvinte pe secundă, ritmul median măsurat pe vocile reale din proiecte, ca vocea să umple durata cerută. Textul e scris pentru voce și subtitrări: propoziții scurte, fără paranteze, simboluri sau abrevieri. Termenii interni (hook, reward, payoff) nu au voie să ajungă în narațiune.

În **Title, description & hashtags**, apasă **Suggest new publishing copy** pentru a rescrie doar această parte folosind scenariul din editor. Poți alege un titlu, modifica textul și verifica **Preview publishing copy**. Sugestiile rămân provizorii până apeși **Save publishing copy**. Salvarea separată păstrează scenariul, aprobarea, camera, efectele, subtitrările și exportul existent. Editările nesalvate ale scenariului nu sunt aprobate de acest buton. **Copy for publishing** copiază titlul, descrierea și hashtagurile într-un singur text.

Sugestiile folosesc furnizorul AI selectat; cererea cloud poate fi taxată, inclusiv o singură corectare suplimentară dacă structura răspunsului nu este validă. Regenerarea textului de publicare nu retrimite imaginea.

## Montaj fluid și subtitrări compacte

Directorul tratează tabloul ca o poveste vizuală: leagă personajele, privirea, gesturile și obiectele prin deplasări continue, folosește zoom pentru accent și rezervă tăieturile pentru schimbări de idee sau dezvăluiri clare. Nu există o cotă obligatorie de tăieturi sau obligația de a folosi fiecare mișcare. Promptul editorial este centralizat în `camera-director.ts`.

În **Camera timing and coordinates**, fiecare secvență are separat **Camera Movement** și **Entry transition**. **Flow from previous** continuă cadrul anterior fără salt; **Cut, then move** permite o tăietură urmată de un zoom sau de o panoramare. Originea unei panoramări este o încadrare reală, iar împărțirea unei secvențe lungi nu introduce tăieturi suplimentare.

Subtitrările afișează cel mult 3 cuvinte simultan în portret sau 4 în peisaj, pe maximum două rânduri echilibrate. Numele foarte lungi primesc un font adaptat. Previzualizarea și exportul folosesc aceeași împărțire, aceleași momente și aceleași rânduri. Fișierele SRT editate manual rămân intacte; numai afișarea lor în video se împarte în fragmente compacte. Când există doar timpi de frază, afișarea lor este estimată și nu simulează evidențierea exactă a fiecărui cuvânt.

Pentru un proiect existent, instalează versiunea nouă, apasă **Regenerate camera plan**, verifică previzualizarea, apoi randează din nou cu **Burn captions into MP4** activ. Nu este necesar să rescrii manual subtitrările pentru a obține afișarea compactă.

## Presetul Shorts / Reels și efectele sonore de cameră

**Presetul Shorts / Reels** se alege la crearea unui proiect vertical (opțiunea este bifată implicit în formular). Proiectele existente și cele create fără el își păstrează prezentarea. Fiecare alegere se poate schimba ulterior în **Presentation & sound → Shorts / Reels**. Presetul activează:
- **titlul pe ecran** peste hook: textul tău sau, dacă lași câmpul gol, titlul de publicare salvat. Are 2–8 cuvinte și cel mult 48 de caractere, fără clickbait, hashtaguri sau „secret/mystery”. Apare din primul cadru până după prima propoziție (sau până la întorsătură, dacă alegi această variantă). Cât este vizibil, subtitrările rămân jos;
- **subtitrările „Kinetic (Shorts)”**: fiecare frază intră cu o scurtă animație de 90 ms, iar un cuvânt important (artistul, titlul sau un detaliu numit din regiunile verificate) este evidențiat cel mult o dată la 2,5 s. Textul rămâne literal, iar SRT-ul complet nu se schimbă;
- **tabloul întreg la final**: la regenerarea camerei, ultimul cadru se deschide spre întreaga operă, așezată pe un fundal estompat și întunecat din aceeași imagine (sau pe un fundal mat). În 9:16, un tablou aproape pătrat nu era văzut niciodată complet. Cadrul nu este niciodată primul, ocupă cel mult circa 20% din durată, iar culorile operei rămân cele din randarea obișnuită. Bifa **Whole painting** de la fiecare secvență permite și alegerea manuală;
- **finalul cu revenire la început** (1,5 s), în locul cardului Art Minds de 3 s, și **zona sigură comună** pentru Shorts, Reels și TikTok. Preseturile pe platformă sunt puncte de pornire editabile, nu garanții;
- **nivelul „Shorts/Reels mobile”** (în **Presentation & sound → Loudness**): o amplificare statică, măsurată, a vocii spre −14 LUFS integrat, sub un plafon de −1 dBTP, iar mixul trece printr-un limitator la −1,5 dBFS. Este o practică uzuală pentru redarea pe telefon, nu o regulă publicată a platformelor. Amplificarea rămâne între −6 și +6 dB și nu depășește plafonul, așa că o voce foarte încetă sau cu vârfuri mari poate rămâne sub țintă. Varianta **Custom voice level** păstrează comportamentul de dinainte.

Fiecare export își **măsoară nivelul real** (EBU R128, cu FFmpeg) după codare: loudness integrat, vârful real (true peak) și intervalul de loudness apar în **Sound and ending details**. Cu presetul mobil, un rezultat în afara a ±1 LU de −14 LUFS sau peste −1 dBTP apare ca avertisment. Valoarea este o măsurătoare, nu o certificare.

**Efectele sonore de cameră** (`None` / `Subtle` / `Expressive`, în secțiunea de sunet) sunt sintetizate local și determinist din planul camerei. Nu folosesc fișiere audio străine, licențe sau descărcări. Tipurile de sunet:
- un whoosh la tăieturi;
- un swish pe deplasările lungi și la revenirea pentru buclă;
- un riser care se termină pe întorsătura poveștii;
- un shimmer discret la apariția tabloului întreg;
- un impact jos și foarte încet la primul cadru.

Nu se adaugă sunete de pensulă sau de atelier care ar sugera filmarea pictării. Bugetul: în modul Subtle, cel mult 7 efecte pe minut și cel puțin 4,5 s între ele; în modul Expressive, 11 pe minut și cel puțin 2,8 s. **Listen to camera sounds** redă doar efectele planificate pentru setările salvate, fără voce. Raportul mixului din export listează fiecare efect, cu motivul lui și hashul pistei.

**Liniștea de la începutul vocii.** Dacă vocea aliniată începe după 0,25 s, cardul **Voice-over** propune **Trim leading silence**. Studio taie doar când două semnale independente confirmă liniștea: primul cuvânt aliniat și liniștea măsurată în fișier (sub −40 dB). Taie până la cel mai devreme dintre ele și lasă 60 ms înaintea cuvântului, ca să nu atingă începutul lui. Rezultatul este o copie WAV nouă, cu un fade-in de 10 ms; vocea originală, fie încărcată, fie un take MyVoice, rămâne neschimbată. Copia se folosește doar după ce o asculți și apeși **Use trimmed voice and align again**. Atunci subtitrările se realiniază, iar proiectul păstrează proveniența: fișierul sursă, hashul lui și cât s-a tăiat. Dacă începutul nu e cu adevărat liniștit sau alinierea aparține altui fișier, Studio refuză tăierea și spune de ce.

**Primul cadru.** Camera pornește pe propria încadrare a primului cadru și e deja în mișcare de la primul frame. Nu mai vine din centrul tabloului, cum făcea înainte reîncadrarea continuă. Dacă o revelare de hook ar porni atât de aproape încât ar tăia subiectul, planificatorul o pornește mai larg, sau o transformă într-o apropiere când nu mai rămâne loc de revelare. Corecția apare la reparațiile automate. La fiecare hook, lângă scorurile editoriale, apare un **scor al primului cadru** (0–100), măsurat local în decupajul 9:16 real. Ia în calcul atracția vizuală față de restul tabloului, contrastul, cât din cadru ocupă subiectul, o față și dacă subiectul e complet în cadru. Scorul este informativ și nu alege singur hook-ul. Apare după o nouă analiză a imaginii.

**Shorts readiness** (în pasul 4) verifică local: începutul vocii, lungimea primei propoziții, prima descoperire, pauzele și liniștea de la final, poziția întorsăturii, durata payoff-ului, porțiunile fără schimbare vizuală, lipsa tabloului întreg, cardul care rupe bucla, durata unui Short, riscul Content ID pentru clipurile de peste un minut cu muzică, subtitrările dezactivate și titlul care ar putea acoperi subiectul. Pragurile sunt euristici interne, nu reguli ale platformelor, și nu blochează exportul. Butonul de lângă fiecare observație duce previzualizarea la momentul respectiv. Cu finalul de revenire la început, verificarea urmărește și ultima frază: dacă repetă hook-ul cuvânt cu cuvânt (avertisment) sau dacă nu trimite privirea înapoi la subiectul primului cadru (notă).

**Copertele și pachetul de publicare** (cardul **Covers & publishing pack**, sub rezultatele exportului) se pregătesc local, pentru exportul curent. Studio nu încarcă și nu publică nimic.
- **Copertele** sunt cadre ale exportului validat, fără subtitrări: cadrul hook-ului (la 0,6 s), tabloul întreg de la final și cel mai apropiat detaliu. Fiecare se calculează din același plan de cameră și cu același cod de desenare ca videoul. La 1080×1920, opțional, se adaugă un text de cel mult 5 cuvinte (implicit, titlul de pe ecran sau cel mai scurt titlu salvat care încape). Textul e așezat în banda centrală 3:4 care rămâne vizibilă în grila profilului Instagram. Verificarea de lizibilitate se face la 270×480 (înălțimea literelor și contrastul de cel puțin 3:1). Dacă e nevoie, sub text se întunecă ușor o zonă estompată, exact cât să ajungă la contrast; nu se adaugă nimic altceva.
- **Textele pe platformă** se derivă din copia de publicare salvată, fără o cerere AI nouă: YouTube Shorts (titlu și descriere cu hashtaguri), Instagram Reels (descriere cu hashtaguri; prima linie de cel mult 125 de caractere) și TikTok (titlul, primul paragraf și hashtagurile). Fiecare platformă are verificarea ei, iar o problemă la una nu le blochează pe celelalte. Studio verifică și dacă numele artistului este rostit, vizibil pe ecran și prezent în titlu, descriere și hashtaguri.
- **Lista de verificare** amintește: drepturile asupra imaginii, ascultarea vocii și vizionarea fără sunet, riscul Content ID peste un minut cu muzică, setarea de declarare a conținutului AI pentru vocea sintetizată, încărcarea SRT-ului pe YouTube și opțiunea Trial Reel pe Instagram.
- **Export publishing pack** scrie o arhivă ZIP cu: videoul final, SRT-ul, copertele, câte un text per platformă, lista de verificare și `pack.json` (hashurile fișierelor, fără căi locale). Pachetul cere un export al proiectului (nu previzualizarea unei rulări automate) și titlul de publicare salvat. Un export la 540p este acceptat, dar lista de verificare cere exportul Final 1080p înainte de publicare. Un export nou face copertele și pachetul vechi indisponibile până le refaci.

**Producția automată cu presetul Shorts.** În **Production runs**, opțiunea **Shorts / Reels preset** aplică presetul doar pe copia de lucru a rulării; proiectul curent nu se schimbă. Pentru AutoDraft, ținta este de 30–45 s, cu ritm de cameră Detailed. Previzualizarea folosește subtitrări kinetice, titlul pe ecran, tabloul întreg și finalul cu revenire. La revizuire, lângă previzualizare apar constatările Shorts readiness. Copertele și pachetul se fac după acceptare și exportul final.

**Măsurarea rezultatelor** acceptă acum și metricile `reach`, `non_follower_reach_share`, `sends`, `shares_per_reach` și `skip_rate` (fiecare cu definiția și sursa ei), plus câmpurile opționale `trial_reel` și `variant_role` (control/variantă). Importurile vechi rămân valide. Titlul de pe ecran devine un factor comparabil (**On-screen headline**); exporturile mai vechi, care nu l-au înregistrat, rămân comparabile pentru ceilalți factori.

## Indicatori vizuali, ecran împărțit, muzică pe ritm și parallax

Toate se aleg în **Presentation & sound** și sunt oprite pentru proiectele vechi. Presetul Shorts pornește indicatorii, ecranul împărțit și muzica pe ritm; parallax-ul rămâne o alegere explicită.

**Indicatorii vizuali** (cerc, contur, etichetă, lupă) se plasează din narațiune, fără cerere AI:
- un **cerc** desenat în 0,4 s, la „look at”, „look back to”, „notice”, „see the…”, „spot”, „find” urmat de o regiune numită;
- un **contur** în locul cercului, când fraza vorbește despre o linie sau o formă și regiunea are o mască verificată (din spotlight-ul ei);
- o **lupă** pentru un detaliu mic („tiny”, „signature”, „reflection”…), mărit cel mult 2,2× față de sursă, ca și camera;
- o **etichetă** de cel mult trei cuvinte la prima mențiune a unui subiect mic, numai cu cuvinte din eticheta regiunii sau dintr-o afirmație folosită în scenariu. Eticheta trebuie să numească subiectul regiunii, nu un vecin („Older man” nu se pune peste mâna femeii de pe umărul lui), și are cel puțin două cuvinte sau un nume propriu (nu „Man”, „Face”). O cratimă folosită ca liniuță („brush-but”) nu intră în etichetă;
- un **cerc fără text** la prima mențiune, când eticheta nu trece aceste reguli, dar numai dacă narațiunea numește chiar subiectul regiunii și acesta ocupă cel mult 12% din cadru (greu de găsit). Subtitrarea spune deja cuvintele; cercul arată unde sunt.

Motorul verifică fiecare indicator pe traseul real al camerei: subiectul e complet în cadru tot timpul, eticheta și lupa nu îl acoperă și nu intră în banda subtitrărilor sau a titlului. Dacă subiectul nu e încă în cadru când e numit, indicatorul așteaptă cât timp fraza e încă rostită. Primul cadru rămâne curat: niciun indicator nu începe înainte de 1 s. Bugetul este de un singur indicator activ și cel mult unul la 10 s, cu o singură culoare de accent (aceeași ca emfaza din subtitrări). Zero indicatori este un rezultat valid. Cardul **Visual indicators** din pasul 4 arată ce s-a planificat și ce s-a omis, cu motivul. Fiecare indicator se poate opri; se replanifică singuri la export dacă s-a schimbat camera sau vocea. Previzualizarea îi desenează din aceleași funcții ca exportul.

**Ecranul împărțit** compară două detalii ale aceleiași opere când narațiunea le pune față în față:
- la un cuvânt de contrast („but”, „while”, „yet”, „instead”, „the other”), un detaliu trebuie numit înainte de cuvânt și celălalt după el („the masts rise, while waves break”);
- la un cuvânt de relație („both”, „same”, „mirror”, „echo”, „answer”, „match”), ambele detalii trebuie numite în aceeași propoziție.

Două zone care se suprapun peste jumătate (același subiect sub două etichete) nu formează o comparație. Cuvintele mai mult descriptive („like”, „between”, „faces”) nu mai declanșează ecranul împărțit. Sus apare detaliul numit primul, jos celălalt. Cele două jumătăți intră și ies glisând, durează 2–5 s și respectă amândouă limita de rezoluție. Nu apare la început, peste tabloul întreg sau când cadrul arată deja ambele detalii. Verificarea Shorts readiness îl numără ca schimbare vizuală, nu ca tăietură bruscă.

**Muzica pe ritm** (**Music timing → Follow the music's beat**) măsoară local tempoul și beat-urile muzicii, o singură dată pentru fiecare fișier. Apoi:
- tăieturile `hard_cut` se mută pe cel mai apropiat beat, cu cel mult 0,12 s și numai în aceeași pauză, fără să traverseze sau să atingă un cuvânt;
- muzica scade cu aproximativ 4 dB în cele 0,6 s dinaintea payoff-ului;
- la finalul cu revenire, muzica se stinge pornind de pe un beat.

Fără muzică sau fără un ritm sigur, nimic nu se schimbă. Muzica ambientală fără puls clar este refuzată intenționat, ca tăieturile să nu fie mutate pe un beat inexistent. Previzualizarea arată aceleași tăieturi. Raportul de sunet spune ce s-a aplicat.

**Parallax-ul 2.5D (experimental)** desparte ușor planurile apropiate de cele îndepărtate pe cadrele largi și liniștite. Folosește modelul **Depth Anything V2 Small** (licență Apache-2.0; variantele Base/Large, CC-BY-NC, nu se folosesc), exportul ONNX fixat pe o revizie exactă și verificat prin SHA-256. La prima folosire se descarcă aproximativ 27 MB în folderul de modele al aplicației, iar estimarea rulează pe CPU. Deplasarea este de cel mult 1,5% din lățime. Un cadru la care marginile de adâncime ar rupe imaginea revine automat la mișcarea normală. Parallax-ul **modifică ușor geometria tabloului**, apare doar în export, nu și în previzualizare, iar raportul camerei arată cadrele aplicate, cele omise și timpul suplimentar de randare. DepthFlow (AGPL-3.0) nu este folosit.

## Artist reel: mai multe picturi ale aceluiași artist într-un Short

Panoul **Artist reel** (sub analiza imaginii, în pasul 2) adaugă până la trei picturi ale aceluiași artist la imaginea proiectului. Imaginea proiectului este pictura 1 și deschide clipul. Fiecare pictură adăugată primește titlu, an opțional și confirmarea drepturilor. Este analizată exact ca imaginea principală: analiza AI a imaginii plus verificarea locală a regiunilor. Studio caută și articolul Wikipedia al picturii și îl adaugă la surse. Dacă nu-l găsește, adaugi tu o sursă în panoul de dovezi.

Alege ca imagine a proiectului pictura cu cel mai puternic început, nu neapărat cea mai cunoscută: privitorul decide în primele secunde dacă rămâne. Povestea poate reveni la o pictură deja arătată. Exemplu: *The Vegetable Gardener* (bolul) ca imagine a proiectului și aceeași pictură rotită cu 180° ca pictura 2 (fața), care apare imediat după bol și din nou la final.

Adaugă picturile **înainte** de brief și scenariu: adăugarea sau ștergerea unei picturi retrage scenariul curent (rămâne în istoric). Fluxul de poveste primește apoi toate picturile, cu regiunile lor (`p2:region-3` pentru pictura 2) și observațiile numite după pictură („In Summer: …”). Validatorul cere ca povestea să deschidă pe pictura 1 și să arate fiecare pictură, iar promptul cere o singură poveste despre artist, nu o listă de tablouri.

După alinierea vocii, camera narativă obișnuită se planifică separat pentru fiecare pictură, în regiunile și timpul ei. La schimbarea picturii apare o tăietură, nu o deplasare. Tabloul întreg din presetul Shorts apare pe ultima pictură. La export, fiecare pictură se randează separat cu același motor de cameră, iar segmentele se lipesc fără re-encodare. Finalul cu revenire la început este format din primele cadre redate invers, ca bucla să se închidă pe primul cadru. Previzualizarea schimbă pictura pe același cadru ca exportul. Copertele se fac din pictura 1.

Limite: indicatorii, ecranul împărțit, parallax-ul și efectele vizuale nu se desenează într-un reel (exportul o spune; efectele vizuale trebuie scoase). Seriile nu se fac dintr-un reel. Un plan de cameră care pune regiunile picturii 1 pe altă pictură este refuzat la export, cu cererea de a alinia din nou vocea.

## Formate de canal, serii și variante de hook

Panoul **Formats, series and variants** din spațiul de lucru grupează trei unelte. Niciuna nu aprobă și nu publică nimic.

**Formatele de canal:** „Look closer” (pornește de la un detaliu), „The moment before” (relația dintre personaje), „The story behind” (context istoric susținut) și „Spot it” (provocare pentru privitor). Formatul fixează familia hook-ului recomandat și poate aplica indicatorii și finalul lui. Un format nu poate cere ce sursele nu susțin: „The story behind” nu e disponibil fără un fapt susținut. „Spot it” cere un detaliu mic confirmat de o observație; fără el, revine la un hook observațional și interzice provocarea. **Rotate formats** alege formatul disponibil folosit cel mai de demult de celelalte proiecte. Formatul apare și în lista episoadelor recente din prompturi.

**O serie dintr-un tablou:** o cerere AI planifică 2–4 clipuri de 25–45 s din aceeași cercetare. Fiecare clip are altă întrebare centrală, altă regiune de deschidere, altă familie de hook și cel mult o treime din afirmații comune cu celelalte. Imaginea nu este retrimisă la AI. **Create the episode projects** face câte un proiect copil legat de părinte. Fiecare copil primește aceleași dovezi (verificate la creare) și trece prin aceleași verificări ca orice proiect, iar brief-ul lui trebuie să păstreze întrebarea, familia și primul cadru planificate. După creare, episoadele pot intra în coada comună:
- **Prepare research, brief and script** (implicit când vocea proiectului a fost încărcată, de exemplu din ElevenLabs): o rulare ghidată face cercetarea, brief-ul și scriptul fiecărui episod și se oprește pentru revizuire, înainte de voce;
- **AutoDraft preview with the MyVoice voice** (implicit pentru proiectele cu voce MyVoice): rulare completă până la previzualizare, cu sau fără presetul Shorts;
- **Only create the projects**.

**Variantele de hook** pornesc de la un scenariu aprobat, cu vocea adoptată și aliniată (încărcată sau MyVoice). Studio folosește celelalte două hook-uri din brief, scrise pentru aceeași întrebare, deci fără cerere AI. O variantă schimbă doar hook-ul, primul cadru și, opțional, titlul de pe ecran. Variantele sunt verificate doar pentru ce schimbă hook-ul nou: un final sau o semnătură de canal pe care le-ai aprobat deja („Follow for more…”) nu le blochează.

Cu o voce **încărcată** (ElevenLabs sau altă unealtă):
1. **Copy hook text**, generezi în ElevenLabs doar acea propoziție, cu aceeași voce și aceleași setări, apoi **Upload hook recording** (MP3, WAV, M4A, AAC, FLAC sau OGG, 0,8–20 s). Înregistrarea e legată de textul exact al hook-ului; dacă hook-ul se schimbă, trebuie încărcată din nou.
2. Studio convertește hook-ul nou la rata și canalele vocii aprobate, îi taie liniștea de la început ca vorbirea să înceapă unde începea hook-ul aprobat și îl lipește la pauza de după acesta. Restul vocii rămâne eșantion cu eșantion cel aprobat, verificat prin hash; o voce aprobată MP3 se scrie ca WAV float pe 32 de biți, ca eșantioanele refolosite să rămână exacte.
3. Dacă îmbinarea nu poate fi curată (pauză sub 0,12 s, punct de tăiere care nu e liniștit, nivel diferit cu peste 3 dB), rularea se oprește cu motivul, iar tu poți înregistra din nou hook-ul.

Cu o voce **MyVoice**, MyVoice rostește doar noul hook, cu aceeași voce, același seed și aceeași viteză (sau folosești o înregistrare încărcată). Dacă îmbinarea nu poate fi curată, varianta se sintetizează integral, cu aceleași setări, iar înregistrarea ei spune asta.

Fiecare variantă e o rulare separată, cu previzualizare etichetată ca draft. Se acceptă doar după revizuirea ta, ca orice propunere. Manifestul de experiment o marchează ca variantă a hook-ului; comparația cere rezultate reale importate în **Experiments**.

**Întorsătura trebuie înțeleasă din prima.** Dacă întorsătura sau finalul numesc o persoană, alta decât pictorul, care n-a apărut înainte, scenariul trebuie să spună cine e ea pentru poveste („Anna Landolt, the woman Fuseli wanted to marry”, „the painter Rossetti”). Altfel modelul primește o singură cerere de corectare. Faptele pe care le enumeri în notițele editoriale sunt păstrate, în ordinea dată, cât timp sursele le susțin.

**Faptele-cheie merg cel mai sigur ca dovezi verificate.** Fără afirmații verificate, modelul poate folosi un fapt istoric doar citând exact sursa și tinde să sară peste faptele mai complicate. În **Evidence for narration** marchează ca „Sourced fact” faptele pe care se sprijină povestea (de exemplu cine era persoana din întorsătură), cu citatul exact din sursă. Într-un test pe *The Nightmare*, întorsătura a apărut completă abia după acest pas.

**Script pentru ElevenLabs:** butonul **Copy script for ElevenLabs** de lângă încărcarea vocii copiază scriptul cu aceleași cuvinte, câte un paragraf pe pasaj (hook, recompensă, context…). ElevenLabs face o pauză naturală între paragrafe; pauza clară de după hook permite și îmbinarea curată a variantelor. Subtitrările se aliniază la exact aceste cuvinte.

## Plan de cameră bazat pe narațiune

După alinierea vocii, deschide **Camera timing and coordinates**. Alege **Camera pacing** și apasă **Regenerate camera plan**. Pentru aproximativ 53 de secunde, modul **Detailed** țintește circa 18 secvențe motivate (1,8–4,4 secunde în mod normal); **Balanced** țintește circa 14, iar **Calm**, circa 11. Numărul final depinde de narațiune și de detaliile verificate în tablou. O propoziție poate avea mai multe secvențe, separate la cuvintele care introduc un nou subiect.

După alinierea vocii, camera poveștii deschide fiecare pasaj pe regiunea lui și o ține pe ecran cât timp e rostit. Pasajele lungi sunt împărțite la sfârșit de propoziție după ritmul ales, alternând apropierea și deschiderea pe același subiect; dacă o propoziție ulterioară din pasaj numește clar alt subiect verificat care nu este în cadru, camera călătorește spre el. Răspunsul final se deschide spre tabloul întreg. Regizorul AI primește aceleași pasaje cu timpii reali; i se cere să deschidă pe subiectul primei propoziții, să varieze clar cadrele și să încheie pe un cadru care se poate relua în buclă.

Regenerarea camerei folosește cuvintele și subtitrările deja aliniate. Scenariul, subtitrările și efectele vizuale sunt păstrate. **Restore previous camera plan** revine la planul anterior; același buton poate comuta înapoi la varianta regenerată. Exportul anterior rămâne pe disc, dar trebuie randat din nou pentru noul plan. Editarea scenariului sau înlocuirea cercetării invalidează copia anterioară a camerei.

Directorul primește regiunile semantice, imaginea, timpii reali ai cuvintelor și bugetul de secvențe. Distinge între încadrarea întregului personaj și un detaliu în jurul ancorei sale verificate; păstrează contextul pentru acțiuni și relații. Calculul încadrărilor folosește proporțiile reale ale imaginii și ale exportului, iar zoomul automat ține cont de rezoluția sursei. Subiectele înrudite pot fi legate prin deplasări chiar dacă sunt îndepărtate; raportul semnalează călătoriile prea grăbite, fără să le înlocuiască automat cu tăieturi.

**Ce vede regizorul AI despre export:** zoomul maxim pe care îl susține rezoluția imaginii (peste el, exportul ar mări sursa de mai mult de 2,2 ori) și procentul din tablou vizibil la zoom 1 în formatul ales; în 9:16, pe un tablou aproape pătrat, „ansamblul” arată doar centrul, cam 55% din lățime. Regiunile din afara acestui centru sunt marcate, iar zoomurile regiunilor sunt plafonate la limita reală, ca să nu fie planificate prim-planuri care ar arăta la fel ca planul mediu.

**Subiectul numit trebuie să fie în cadru.** Dacă vorbele unui cadru numesc clar o regiune verificată (cel puțin două cuvinte-cheie ale ei sau un substantiv din etichetă pe care nu-l mai are nicio altă regiune, rostit exact în forma din etichetă) care nu este vizibilă în încadrarea finală, cadrul devine o deplasare continuă de la încadrarea planificată spre acel subiect. Primul cadru nu este mutat. Un detaliu din interiorul subiectului numit rămâne doar dacă este o parte principală a lui, adică acoperă cel puțin o cincime din caseta subiectului: bărbatul rămâne în prim-plan când textul spune „bărbatul și femeia”, dar o mână care ține un cap tăiat se deschide spre cap la „offering his own head”. Cuvintele de legătură („his”, „its”, „has”) sunt ignorate exact cum sunt scrise, deci „his” nu mai potrivește motivul unei alte regiuni. Un cuvânt descriptiv singur („mic”, „deschis”) nu mută niciodată camera, iar un singur cuvânt într-o altă formă nici atât: „Its head steward” nu trimite camera la „Oversized seed heads”. Reparațiile apar în raportul camerei. Aceeași regulă se aplică pasajelor lungi din camera poveștii.

**Mișcarea pleacă direct spre subiect.** Lângă marginea tabloului, exportul nu poate centra cadrul pe orice punct, iar cât de aproape de margine poate ajunge depinde de zoom. Traseul camerei se calculează acum numai între încadrări pe care exportul le poate arăta, deci o mișcare spre alt subiect nu mai alunecă întâi spre margine (în sens opus) înainte să plece. Previzualizarea folosește aceeași regulă.

Raportul afișează verificări structurale pentru durate, încadrări aproape identice, dus-întorsul între două încadrări ale aceluiași subiect (de exemplu un detaliu și încadrarea care îl conține, A-B-A-B), proporția revenirilor la ansamblu și mișcări prea lungi între subiecte. Alternarea între două subiecte separate pe care narațiunea le numește pe rând (contracâmp) este permisă. O tăietură între două încadrări aproape identice este continuată ca mișcare, iar perechea rămâne semnalată; două bucăți identice ale unui cadru lung, pe care randarea le unește într-o singură mișcare, nu mai sunt numărate ca duplicat. Scorul nu reprezintă o evaluare artistică. Dacă o variantă AI are avertismente, aplicația cere cel mult o revizuire suplimentară și păstrează varianta cu scor structural mai bun. Furnizorul cloud poate taxa aceste cereri. În modul local, planul se construiește fără apeluri cloud. Verifică rezultatul în previzualizare înainte de export.

Analiza vizuală nouă poate identifica până la 18 regiuni semantice utile, inclusiv detalii în interiorul personajelor. Pentru proiectele vechi, regenerarea camerei reutilizează regiunile existente. Refacerea analizei poate adăuga detalii, dar invalidează scenariul și rezultatele dependente, ca orice analiză nouă. Toate regiunile numite de analiza AI (inclusiv cele de acțiune) sunt păstrate, iar la alinierea vocii fiecare regiune își păstrează identificatorul, deci povestea și planul camerei arată în continuare același detaliu. Pentru o unealtă (pensulă, baghetă, toiag), punctul de interes se mută la vârful ei doar dacă vârful este în interiorul regiunii.

## Configurarea OpenAI

1. Încarcă separat credit în contul OpenAI API și creează o cheie pentru proiectul tău. Un abonament ChatGPT nu include credit API.
2. În aplicație, deschide **Settings** (dreapta sus). Introdu cheia în **OpenAI API key** și apasă **Save AI settings**. Modelele se aleg separat:
   - **OpenAI model** face analiza imaginii, regizorul de cameră și verificarea efectelor; `gpt-6-luna` este suficient și foarte ieftin pentru ele;
   - **OpenAI writing model** scrie brief-ul cu hook-uri, scenariul, verificarea editorială, seriile și textele de publicare; gol înseamnă același model ca mai sus;
   - **Writing reasoning** (`low`, `medium`, `high`, implicit `medium`) reglează cât gândește modelul de scris. Mai mult raționament înseamnă cereri mai lente și puțin mai scumpe; bugetul de ieșire crește automat (×2 la `medium`, ×3 la `high`), pentru că raționamentul se numără în aceeași limită.

   Un test pe același proiect (*The Nightmare*, Fuseli, aceleași surse și notițe) a dat: `gpt-6-luna` la `medium` a avut nevoie de o reîncercare la brief și scenariul a fost respins de verificarea editorială; `gpt-6.1-terra` și `gpt-6.2-sol` la `medium` au trecut din prima, cu texte de calitate apropiată. Recomandarea este `gpt-6.1-terra` pentru scris (la jumătate din prețul lui Sol) și `gpt-6-luna` pentru restul. Un singur test nu este o măsurătoare statistică; compară pe proiectele tale.
3. Alege **OpenAI — configured model** în **AI provider**. Astfel, generarea folosește direct OpenAI. În Auto, ordinea este Local → OpenAI → Groq → Gemini.
4. **Check saved OpenAI key** verifică autentificarea și accesul la model fără generare de conținut. Verificarea nu confirmă soldul sau cota de generare. Cheile cu permisiuni restrânse au nevoie de acces la citirea modelului pentru acest control și de scriere în Responses pentru generare.
5. Încarcă imaginea, rulează analiza vizuală și generează scenariul. Aceste cereri consumă credit API. Vocea se încarcă separat; exportul video rămâne local.

Cheia este criptată prin Windows DPAPI, nu este returnată de API-ul de setări și nu este salvată în localStorage. Câmpul se golește după salvare; „Saved securely” indică existența cheii. Pentru înlocuire, introdu cheia nouă și salvează. Opțiunea **Remove saved API keys** șterge toate cheile salvate; variabilele de mediu configurate separat rămân active. Dacă cheia expiră după cele 30 de zile alese în platformă, creează una nouă și înlocuiește-o aici.

OpenAI primește imaginea redimensionată, instrucțiunile și cercetarea necesară sarcinii. Integrarea folosește Responses API cu `store: false`, scheme JSON stricte și validare locală. O structură invalidă poate produce o singură cerere suplimentară de corectare; răspunsurile HTTP 429/5xx pot fi reîncercate o dată. O conexiune întreruptă după începerea răspunsului nu este reîncercată automat la OpenAI. Erorile de cheie, acces și credit nu sunt reîncercate automat la același furnizor. Scenariul anterior este păstrat dacă generarea eșuează.

Generarea OpenAI afișează progresul recepției în timp real și permite până la 10 minute pentru fiecare cerere. Scenariul folosește un buget de ieșire adaptat duratei și numărului de secvențe. Efortul de raționament se trimite modelelor GPT-5, GPT-6 și seriei o (nu și modelelor mai vechi, ca `gpt-4o`): sarcinile de scris folosesc **Writing reasoning**, celelalte efortul `low`. **Cancel** oprește așteptarea și păstrează draftul. Textul parțial nu este salvat ca rezultat: aplicația așteaptă confirmarea finalizării și validează întregul pachet. Dacă apare în continuare o eroare de timeout, verifică conexiunea sau încearcă un model mai rapid. În **Auto**, aplicația poate continua cu următorul furnizor configurat.

Pentru dezvoltare se pot configura `OPENAI_API_KEY` și `OPENAI_MODEL` în mediul procesului; aplicația nu încarcă automat fișierul `.env`. Nu publica cheia în cod, capturi sau conversații.

Analiza imaginii limitează răspunsul la 18 regiuni de detaliu și 4 regiuni de acțiune, cu descrieri scurte verificate local. Bugetul său este de 6.144 tokeni pentru furnizorii obișnuiți și 12.288 pentru OpenAI, unde limita include și raționamentul intern; analiza primește efortul `low`. În Auto, fiecare furnizor își păstrează propriul buget. Scenariul primește o limită explicită de secvențe în funcție de durată și instrucțiuni de lungime pentru câmpurile auxiliare. Răspunsurile incomplete nu sunt salvate și nu declanșează o nouă generare OpenAI automată.

Documentație oficială: [Responses și Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=responses), [streaming](https://developers.openai.com/api/docs/guides/streaming-responses), [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna).

Aplicație desktop locală pentru transformarea unei imagini de artă într-un video vertical sau orizontal: cercetare cu surse, analiză vizuală, scenariu în engleză, metadate, recomandări de muzică, subtitrări temporizate și montaj cu mișcări lente de cameră.

Interfața Tauri, proiectele, analiza geometrică, sincronizarea vocii și randarea rulează local. Analiza semantică și scenariul pot folosi Ollama local, OpenAI, Groq sau Gemini. În modul Auto, eșecul procesării locale poate trimite imaginea, scenariul și sursele către furnizorii cloud configurați. Alege „Local only” pentru procesare AI exclusiv locală.

## Pornire desktop pe Windows

Installerul nativ este produs în:

`build/downloads/Art Story Video Studio 1.2_1.2.6_x64-setup.exe`

După instalare, aplicația pornește într-o fereastră proprie, lansează backend-ul local și îl oprește automat la ieșire. `run-desktop.cmd` rămâne disponibil doar ca launcher de dezvoltare/fallback.

## Cerințe

- Windows 10/11;
- Ollama și modelul local configurat, sau o cheie OpenAI/Groq/Gemini;
- internet pentru cercetare și descărcarea inițială a modelelor.

Node.js, motorul Python, FFmpeg și FFprobe sunt incluse în installerul desktop. Cheile API introduse în Settings sunt criptate cu Windows DPAPI pentru contul Windows curent. Numele modelelor și folderul muzical pot fi configurate din aceeași secțiune.

## Pornire pentru dezvoltare

```powershell
npm install
./setup-engine.ps1
npm run desktop:prepare
npm run dev
```

Aplicația de dezvoltare este disponibilă la `http://127.0.0.1:3000`. Dezvoltarea și construirea installerului necesită FFmpeg și FFprobe în `PATH`. Varianta desktop instalată folosește un port disponibil și verifică identitatea backend-ului înainte de deschiderea ferestrei.

## Flux de lucru

**Interfața:** bara de sus conține starea serviciilor locale și **Settings** (furnizor AI, chei, folderul de muzică, MyVoice), deschise ca panou suprapus care se închide la clic în afara lui sau cu Escape. Cu un proiect deschis, lista din stânga duce la fiecare pas (Project, Image & research, Script & camera, Voice & export, Production runs, Results), evidențiază pasul vizibil și bifează pașii terminați; sub 1180 px lățime devine o bandă orizontală. Bara proiectului are durata țintă, descărcările JSON, **Edit settings** (setările proiectului), **Projects** (lista proiectelor locale) și **Delete**.

**Efecte planificate de AI:** după analiza imaginii și alinierea vocii, alege **Plan tasteful spotlights** și apasă **Plan camera & effects**. AI-ul compune camera și propune accente rare, legate de cuvintele rostite; motorul local izolează obiectele, verifică vizibilitatea lor în camera finală și trimite previzualizarea pentru o verificare vizuală AI. Numai selecțiile acceptate sunt adăugate în video. **Plan spotlights with AI** actualizează doar efectele pentru camera existentă. Zero efecte este un rezultat valid. Efectele editate manual se păstrează, iar **Restore previous camera plan** recuperează camera și efectele împreună. Planificarea și verificarea vizuală pot consuma credit API; exportul folosește selecțiile salvate și nu face apeluri AI suplimentare. Integrarea folosește [răspunsuri structurate](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=responses) și [imagini de intrare](https://developers.openai.com/api/docs/guides/images-vision).

Verificarea include imaginea originală, detaliul, masca verde și cadrul video real. AI-ul poate corecta o singură dată selecția folosind coordonatele detaliului mărit; rezultatul este verificat din nou, apoi acceptat sau omis. Masca acceptată rămâne editabilă. Verificarea AI reduce erorile, însă previzualizarea vizuală înainte de publicare rămâne necesară.

Efectul opțional **Spotlight** păstrează culoarea unui detaliu și reduce culoarea fundalului. Adaugă un moment la poziția curentă, încadrează strâns obiectul, apoi folosește **Create selection**. Verifică atât suprapunerea verde, cât și rezultatul alăturat; **Keep / Remove** corectează părțile incluse. Refă selecția după corecții și salvează pachetul înainte de export. Selecția este calculată local, fără tokeni API. Culorile foarte apropiate dintre obiect și fundal pot necesita mai multe corecții; verificarea geometrică nu certifică izolarea artistică a obiectului.

Folosește momente de circa 2–4 secunde, motivate de narațiune, cu tranziția progresivă implicită. Efectele urmăresc imaginea în timpul mișcării camerei. Schimbarea încadrării este opțională și dezactivată implicit; două selecții active simultan își păstrează culoarea. Exportul cere refacerea unei selecții modificate sau lipsă și păstrează fișierul video anterior dacă operația eșuează.

1. Creezi proiectul, încarci imaginea și confirmi drepturile de utilizare.
2. Rulezi cercetarea și analiza vizuală, apoi verifici sursele.
3. Generezi și editezi scenariul în engleză și planul mișcărilor de cameră.
4. Încarci voice-over-ul și, opțional, o piesă muzicală licențiată.
5. Generezi subtitrările temporizate din scenariul aprobat, le verifici și randezi MP4-ul.

Motorul local folosește Faster-Whisper pentru timpi la nivel de cuvânt și aliniază rezultatul la scenariul aprobat. Un an scris în litere („seventeen seventy-six”) se potrivește cu cifrele scrise de Whisper („1776”), iar un nume auzit greșit („Peter” pentru „Pieter”) primește timpul cuvântului auzit; aceste nume rămân semnalate pentru ascultare. Prima utilizare descarcă modelul de voce selectat. Modul Auto detectează GPU-ul disponibil. Dacă alinierea nu este disponibilă, aplicația folosește temporizarea proporțională și afișează un avertisment în editor. Subtitrările SRT editate manual devin sursa folosită la export; nu mai sunt înlocuite cu vechii timpi pe cuvinte.

Editările au copii locale de recuperare, inclusiv după reîncărcarea paginii. „Restore previous draft” recuperează o versiune anterioară; copia trebuie verificată și salvată înainte de export. Schimbarea artistului, imaginii, surselor sau scenariului invalidează rezultatele dependente. Fișierul exportului anterior rămâne pe disc, dar nu este oferit drept rezultat curent.

Exportul oferă 1080p la 30/60 fps și previzualizare rapidă la 540p/30 fps. Vocea este măsurată și normalizată, iar muzica este redusă automat în timpul vorbirii. Operațiile incompatibile pe același proiect sunt blocate. Progresul este afișat pe etape și operațiile lungi pot fi anulate.

Randarea produce un fișier temporar și verifică dimensiunile, durata, fluxul audio și decodarea înainte să înlocuiască `final.mp4`. O eroare sau anulare păstrează exportul anterior. Rezultatele AI indisponibile nu sunt înlocuite cu descrieri vizuale sau scenarii prestabilite.

Analiza imaginii combină regiunile semantice Gemini cu saliență locală, detectarea fețelor, eliminarea regiunilor duplicate și calcularea unui zoom sigur pentru 9:16 sau 16:9. Heatmap-ul și regiunile verificate sunt vizibile în editor.

## Build desktop

```powershell
npm run desktop:build
```

Build-ul necesită Rust și Visual Studio Build Tools cu workload-ul C++. `prepare-desktop.ps1` construiește serverul Node într-un singur bundle și împachetează motorul Python într-un executabil autonom.

## Fișiere produse

În dezvoltare, proiectele sunt salvate în `data/projects/<id>`. Aplicația Tauri le salvează în directorul său Windows AppData. Un proiect poate conține `research.json`, `package.json`, `edit-plan.json`, `analysis-heatmap.jpg`, `captions.srt` și `final.mp4`.

## Verificări importante

- Gemini și Wikipedia nu dovedesc autenticitatea, autorul sau data unei lucrări. Verifică sursele primare.
- Cheile vechi găsite în profilul curent al browserului sunt migrate în stocarea criptată. Dacă versiunea veche folosea alt profil sau alt port, poate fi necesară reintroducerea lor. Pe alte sisteme decât Windows, cheile sunt păstrate doar în memoria sesiunii.
- Folosește numai imagini și muzică pentru care ai drepturi sau o licență compatibilă.
- Aplicația raportează o eroare dacă FFmpeg nu poate produce un fișier video; nu creează rezultate-placeholder.

## Verificări automate

```powershell
npm run lint
npm test
npm run build
npm run build:desktop-server
cargo check --offline --manifest-path src-tauri/Cargo.toml
```

`npm test` rulează testele motorului, testele API cu fișiere sintetice și testul de browser cu Microsoft Edge instalat. Acestea folosesc directoare temporare și nu apelează servicii AI reale. Acoperă corectarea subtitrărilor, exporturi reale, păstrarea rezultatului anterior la eroare/anulare, revizii concurente, criptarea cheilor și recuperarea editărilor din browser. Pentru testul de browser separat: `npm run test:browser`.

După build, `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests/desktop-smoke.ps1` verifică pornirea executabilului nativ, identitatea backend-ului, componentele incluse și oprirea backend-ului la închiderea ferestrei. Testul folosește propriul director de date și păstrează logurile în `.engine-test/native-*`.

API-ul local cere sesiunea creată prin pagina principală și respinge originile și gazdele externe. Un client de dezvoltare trebuie să citească tokenul `studio-token` din pagina principală și să-l trimită în antetul `X-Studio-Token`. Actualizările pot trimite revizia proiectului în `If-Match`; o revizie veche primește HTTP 412.

## Diagnosticarea generării AI

„Model installed” și „key saved” descriu configurația locală; nu confirmă un apel AI reușit. La generarea scenariului, Ollama și Gemini primesc schema JSON explicită, iar Groq primește schema în instrucțiuni. Răspunsurile cu structură invalidă sunt reîncercate o singură dată cu explicația câmpurilor respinse. Eșecul final afișează separat motivele furnizorilor, fără cheile API și fără a înlocui scenariul anterior.

Referințe pentru formatul structurat: [Ollama](https://docs.ollama.com/capabilities/structured-outputs), [Gemini](https://ai.google.dev/gemini-api/docs/structured-output).
