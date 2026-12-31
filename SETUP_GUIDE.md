# FolderSync — पूरा Setup Guide (Neon + Render + GitHub)

यह guide उन steps को बताता है जो deploy करने के लिए करने हैं:
1. Code GitHub पर (हो गया है — repo नीचे है)
2. Neon Postgres में database
3. Render पर backend deploy
4. Desktop app में backend URL डालना
5. Test करना

एक बार ये हो गया, तो दोस्त को सिर्फ **room code** डालना है। कोई address, Wi-Fi या relay server नहीं चाहिए — बस दोनों PCs पर internet.

## जल्दी शुरू करना (सबसे छोटा रास्ता)

- **App download:** https://github.com/AadritIND/foldersync/releases/latest → `FolderSync.1.1.0.exe` (portable; दोनों PCs पर चलाओ)
- **Backend URL:** `https://foldersync-backend.onrender.com` (app में पहले से भरा है; दोनों PCs पर same रखो)

नीचे के Section 1 (Neon) और Section 2 (Render deploy) सिर्फ तब चाहिए जब तुम अपना खुद का backend deploy करना चाहो. अपना backend पहले से deploy है, तो सीधे Section 3 पर जाओ.

---

## 0. क्या-क्या चाहिए

- एक GitHub account (code इस repo में है)
- एक Neon account (free) — https://neon.tech
- एक Render account (free) — https://render.com
- दोनों PCs पर FolderSync desktop app

GitHub repo: **https://github.com/AadritIND/foldersync** (public)

अगर Render repo नहीं दिखा रहा, तो Render में GitHub connect करते समय repo access दो.

---

## 1. Neon Postgres (database)

Room codes और host का token इसी database में रहते हैं.

1. https://neon.tech पर जाओ → **Sign up** (GitHub account से कर सकते हो).
2. **Create project** दबाओ.
   - Name: `foldersync`
   - Postgres version: default रहने दो.
   - Region: अपने देश के पास वाला (जैसे Singapore / Mumbai).
3. Project खुलने पर **Connect** दबाओ (ऊपर dashboard में मिलता है).
   - **Connection string** दिखेगी, जो ऐसी दिखती है:
     ```
     postgresql://neondb_owner:password@ep-xxxx-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
     ```
   - पूरी string **copy** करो और कहीं safe रखो. यही `DATABASE_URL` है.
4. Table अपने आप बन जाएगी जब backend पहली बार start होगा. चाहो तो Neon dashboard → **SQL Editor** खोलकर repo की `backend/schema.sql` file का सारा text paste करके **Run** दबा सकते हो.

> Neon free plan में 30 दिन बाद भी database use कर सकते हो; inactivity पर database सो जाता है और पहली query पर जल्दी जाग जाता है.

---

## 2. Render पर backend deploy

Backend repo के `backend/` folder में है. Render उसे चलाएगा.

### तरीका A — Blueprint (सबसे आसान, repo में `render.yaml` है)

1. https://dashboard.render.com पर जाओ → **Sign up / Sign in** (GitHub से).
2. **New +** → **Blueprint** दबाओ.
3. GitHub connect करो (अगर पूछे) और repo **AadritIND/foldersync** select करो.
4. Render `render.yaml` पढ़ लेगा (service name: `foldersync-backend`, root directory: `backend`).
5. **Environment Variable** `DATABASE_URL` मांगेगा — Step 1 में copy की Neon connection string paste करो.
6. **Apply** / **Deploy** दबाओ.

### तरीका B — Manual Web Service

1. Dashboard → **New +** → **Web Service**.
2. repo **AadritIND/foldersync** select करो.
3. ये settings भरो:
   - **Name:** `foldersync-backend` (कोई भी नाम)
   - **Region:** Singapore (या अपने पास वाला)
   - **Root Directory:** `backend`  ← यह ज़रूरी है
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
4. **Environment Variables** में जोड़ो:
   - Key: `DATABASE_URL`
   - Value: Neon की पूरी connection string
5. **Create Web Service** दबाओ.
6. Deploy होने तक wait करो (2–4 मिनट). Logs में ऐसा दिखना चाहिए:
   ```
   FolderSync backend listening on port 10000 (room store: postgres)
   ```

### Deploy के बाद check

Render page पर ऊपर तुम्हारा URL दिखेगा, जैसे:

```
https://foldersync-backend-xxxx.onrender.com
```

वह URL browser में खोलो. ऐसा दिखना चाहिए:

```json
{"ok":true,"service":"foldersync-backend","db":"postgres"}
```

`"db":"postgres"` का मतलब Neon जुड़ गया है. अगर `"memory"` दिखे तो `DATABASE_URL` नहीं लगा — Render → Environment में जोड़कर redeploy करो.

---

## 3. Desktop app में backend URL

दोनों PCs पर:

1. App खोलो. Latest exe: https://github.com/AadritIND/foldersync/releases/latest (file `FolderSync.1.1.0.exe`). खुद build करना हो तो repo folder में `npm install` फिर `npm run dist` → `dist/FolderSync 1.1.0.exe`.
2. Setup screen पर नीचे **Backend server URL** field में पहले से यह URL भरा होता है:
   ```
   https://foldersync-backend.onrender.com
   ```
   इसे ऐसा ही रहने दो. अगर तुमने अपना backend deploy किया है (Section 2), तो उसका URL डालकर **Save** दबाओ. (App URL याद रखता है.)
3. दोनों PCs पर **वही URL** होना चाहिए.

---

## 4. Use कैसे करना है

1. **Host PC:** Step 1 में folder चुनो → **Start room** दबाओ → 6 अक्षर का **room code** मिलेगा.
2. **Friend PC:** **Join room** वाले box में वही room code डालो → **Join room** दबाओ. (Save location default Desktop है; **Change...** से बदल सकते हो.)
3. Connect होते ही friend के PC पर host वाले folder के **उसी नाम** का folder बन जाता है, अंदर सारी files और nested folders same structure में.
4. उसके बाद किसी भी तरफ का live change (नई file, edit, rename, delete, नया folder) दूसरी तरफ तुरंत दिखता है.
5. काम खत्म होने पर host **Disconnect** दबाए — room बंद हो जाता है.

---

## 5. Local पर test करना (deploy से पहले)

Terminal में repo folder से:

```bash
# terminal 1 — backend (DATABASE_URL के बिना memory mode में चलेगा)
cd backend
npm install
npm start            # http://localhost:8080

# terminal 2 — desktop app
npm install
npm start
```

App में **Backend server URL** बदलकर `http://localhost:8080` डालो और **Save** दबाओ (app default में hosted URL भरता है). `npm start` दो बार चलाकर दो windows खोलो: पहली में folder चुनकर **Start room**, दूसरी में code डालकर **Join room**.

Engine + backend का अपने आप चलने वाला check:

```bash
npm run check:sync
```

---

## 6. Problems और उनके fix

| Problem | क्या करना है |
|---|---|
| `Could not reach the backend server` | Backend URL गलत है या internet बंद है. App में Backend URL `https://foldersync-backend.onrender.com` रखो और Browser में वह URL खोलकर देखो. |
| `Backend server did not answer in time` | Render free server 15 मिनट inactivity के बाद सो जाता है. पहला request 30–60 सेकंड ले सकता है. थोड़ा wait करके **दोबारा try** करो. |
| `Room code "XXXXXX" was not found` | Code गलत है, या room expire/close हो गया. Host से नया code लो. दोनों apps में एक ही Backend URL हो. |
| `This room is closed now` | Host ने Disconnect दबाया या app बंद कर दिया. Host दोबारा **Start room** दबाए. |
| Check में `"db":"memory"` दिखा | Render में `DATABASE_URL` env variable नहीं लगा. जोड़ो और redeploy करो. |
| Deploy fail हुआ, logs में `password authentication failed` / `ENOTFOUND` | Neon connection string ध्यान से copy करो (पूरी string, `?sslmode=require` के साथ). Render में env variable फिर से set करो. |
| Render पर repo नहीं दिख रहा | Render के GitHub connection में repo access दो. |
| Neon में `relation "rooms" does not exist` | backend पहली बार successfully start नहीं हुआ. Render logs देखो, या `backend/schema.sql` Neon SQL Editor में चला दो. |
| Room codes 24 घंटे बाद काम नहीं करते | ऐसा ही रखा गया है. `ROOM_TTL_HOURS` env variable से बदल सकते हो (जैसे `72`). |

---

## 7. कौन-सी file क्या करती है

| Path | काम |
|---|---|
| `backend/server.js` | REST API (`POST /api/rooms`, `GET /api/rooms/:code`, `POST /api/rooms/:code/close`) और WebSocket `/ws` room pairing |
| `backend/db.js` | Neon Postgres (`pg`) से rooms table; `DATABASE_URL` न हो तो memory mode |
| `backend/schema.sql` | `rooms` table का SQL |
| `render.yaml` | Render Blueprint config |
| `main.js` | Desktop app का main process: backend API call, folder picker, IPC |
| `lib/sync.js` | Live sync engine (files, nested folders, delete, rename) |
| `src/` | Explorer-style UI |
| `scripts/sync-check.js` | Backend + sync engine का check |

### REST API (एक नज़र में)

- `POST /api/rooms` body `{hostName, folderName}` → `{code, token, expiresAt}` (host token किसी को नहीं देना)
- `GET /api/rooms/CODE` → `{exists, open, folderName, connected, expiresAt}`
- `GET /health` → `{ok, service, db}`
- WebSocket `/ws?room=CODE&role=host&token=...` (host) और `/ws?room=CODE&role=guest` (guest)

### ऐप update करने के बाद GitHub पर push

```bash
git add -A
git commit -m "your message"
git push origin main
```

Render पर auto-deploy चालू है (GitHub repo से जुड़ा है), तो push के बाद backend अपने आप नया हो जाता है.
