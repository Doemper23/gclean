# GClean – Gmail-postafiók takarító

Élő cím: https://gclean.domapp.link (🔒 domapp-kapu, a jelszó a https://domapp.link/admin.html oldalon állítható).

Átfésüli a Gmail-fiók leveleinek **fejléceit** (feladó, tárgy, méret, címkék, `List-Unsubscribe`), csoportosítja az
ismétlődő feladókat / domaineket / tárgyakat, pontozza, mi lehet feleslegesen tárolt levélszemét, és csoportosan:
kukába tesz (30 napig visszaállítható, az app naplójából visszavonható), archivál, olvasottnak jelöl, leiratkozik
(RFC 8058 egykattintásos, vagy link), illetve Gmail-szűrőt hoz létre a jövőbeli levelekre.

## Felépítés
- `public/` – statikus oldal (nincs build). Minden Gmail-hívás a böngészőből megy (Google Identity Services token kliens,
  1 órás hozzáférési token, nincs frissítő token, szerver nem tárol semmit). A fejléc-adatok a böngésző IndexedDB-jében
  gyorsítótárazódnak, így az újbóli átfésülés csak az új leveleket tölti le.
- `functions/_middleware.js` – a domapp jelszavas kapu (forrás: Doemper23/domapp `gate/_middleware.js`, változatlan másolat).
- `functions/api/config.js` – a `GOOGLE_CLIENT_ID` környezeti változót adja a böngészőnek.
- `functions/api/unsubscribe.js` – egykattintásos leiratkozás POST-ja (CORS miatt szerveroldalon).
- Hosting: Cloudflare Pages `gclean` projekt, a `claude/lucid-heisenberg-wpyaia` ágból automatikusan élesedik
  (kimeneti könyvtár: `public`).
- Pages környezeti változók: `GATE_APP=gclean`, `GATE_LABEL=GClean`, `GATE_SECRET` (titkos), `GOOGLE_CLIENT_ID`.

## Google OAuth kliens (egyszeri beállítás)
1. https://console.cloud.google.com → új projekt (pl. „gclean”).
2. *APIs & Services → Library* → **Gmail API** → Enable.
3. *Google Auth Platform / OAuth consent screen*: User type **External**, állapot **Testing**; *Audience → Test users*:
   add hozzá a saját Gmail-címed. (Tesztüzemben csak a felvett tesztfelhasználók léphetnek be; ellenőrzés nem kell.)
4. *Data access / Scopes*: `.../auth/gmail.modify` és `.../auth/gmail.settings.basic`.
5. *Clients → Create client* → **Web application**; *Authorized JavaScript origins*: `https://gclean.domapp.link`
   (redirect URI nem kell).
6. A Client ID-t (`….apps.googleusercontent.com`) add meg a Cloudflare Pages `gclean` projekt `GOOGLE_CLIENT_ID`
   változójaként (utána új deploy kell), **vagy** egyszerűen illeszd be az app első képernyőjén (a böngészőben tárolódik).

Belépéskor a Google „nem ellenőrzött alkalmazás” figyelmeztetést mutat (saját, tesztüzemű kliens): *Speciális → Tovább*.

## Pontozás (0–100, „szemét-gyanús” ≥ 65, „átnézendő” 40–64)
\+ leiratkozási fejléc (hírlevél), Gmail-kategória (Promóciók > Közösségi > Értesítések/Fórumok), olvasatlan arány,
mennyiség, no-reply/hírlevél jellegű cím; − ha írtál már a feladónak (elküldött levelek címzettjei), csillagozott levél,
saját címkével rendezett levelek, Gmail „fontos” jelölés (nem hírlevélnél).

## Korlátok
- A Gmail API kvótája miatt kb. 45 levél/mp a fejléc-letöltés: 10 000 levél első átfésülése ~4 perc.
- A feladó szerinti műveletek a teljes postafiókra vonatkoznak (Gmail-keresés `from:(…)`), a tárgy szerintiek csak az
  átfésült levelekre.
- Végleges törlés nincs (szándékosan): a kuka 30 nap után magától ürül.
