# Art Story Video Studio

Aplicație desktop locală pentru transformarea unei imagini de artă într-un video vertical sau orizontal: cercetare cu surse, analiză vizuală, scenariu în engleză, metadate, recomandări de muzică, subtitrări temporizate și montaj cu mișcări lente de cameră.

Interfața Tauri, proiectele, analiza geometrică, sincronizarea vocii și randarea rulează local. Wikipedia oferă surse factuale, Gemini este folosit pentru interpretarea semantică și scenariu, iar FFmpeg produce videoclipul final.

## Pornire desktop pe Windows

Installerul nativ este produs în:

`src-tauri/target/release/bundle/nsis/Art Story Video Studio_1.0.0_x64-setup.exe`

După instalare, aplicația pornește într-o fereastră proprie, lansează backend-ul local și îl oprește automat la ieșire. `run-desktop.cmd` rămâne disponibil doar ca launcher de dezvoltare/fallback.

## Cerințe

- Windows 10/11;
- FFmpeg disponibil în `PATH` pentru randare;
- o cheie Gemini API introdusă în interfață sau variabila `GEMINI_API_KEY`.

Node.js, Python și motorul local sunt incluse în build-ul desktop și nu trebuie instalate de utilizatorul final.

## Pornire pentru dezvoltare

```powershell
npm install
npm run desktop:prepare
npm run dev
```

Aplicația este disponibilă la `http://127.0.0.1:3000`.

## Flux de lucru

1. Creezi proiectul, încarci imaginea și confirmi drepturile de utilizare.
2. Rulezi cercetarea și analiza vizuală, apoi verifici sursele.
3. Generezi și editezi scenariul în engleză și planul mișcărilor de cameră.
4. Încarci voice-over-ul și, opțional, o piesă muzicală licențiată.
5. Generezi subtitrările temporizate din scenariul aprobat, le verifici și randezi MP4-ul.

Motorul local folosește Faster-Whisper pentru timpi la nivel de cuvânt și aliniază rezultatul la scenariul aprobat. Prima utilizare descarcă modelul de voce selectat. Dacă alinierea nu este disponibilă, aplicația folosește temporizarea proporțională și afișează avertismentul în datele proiectului.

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
- Cheia introdusă în interfață este stocată în profilul local al ferestrei desktop.
- Folosește numai imagini și muzică pentru care ai drepturi sau o licență compatibilă.
- Aplicația raportează o eroare dacă FFmpeg nu poate produce un fișier video; nu creează rezultate-placeholder.
