# txt

A private texting app with a black and orange theme. Works on phones and computers.

- **Accounts**: sign up with a username and password (passwords are salted and hashed with scrypt, never stored as plain text).
- **Friends**: add friends by username. They have to accept before you can text each other.
- **Lots of chats**: one-on-one chats and group chats (name them, rename them, leave them).
- **Real-time**: messages, unread counts and "typing…" show up instantly.
- **Phone + computer**: the layout adapts to small screens. On a phone you can "Add to Home Screen" and it opens like an app.
- **Private**: only people in a chat can see its messages. Sessions use secure, HttpOnly cookies.

## Run it

You need [Node.js](https://nodejs.org) 22.5 or newer.

```bash
npm install
npm start
```

Then open http://localhost:3000. Make an account, have a friend make one, add each other, and start texting.

To use it from your phone on the same Wi-Fi, open `http://<your-computer's-IP>:3000` on the phone.

## Putting it online (Railway)

1. Sign in at https://railway.com with your GitHub account.
2. **New Project** → **Deploy from GitHub repo** → pick `txt`.
3. Open the service → **Settings** → **Networking** → **Generate Domain**. That is your app's web address.
4. Right-click the service on the canvas → **Attach volume**, with mount path `/data`.
5. Service → **Variables** → add `DATA_DIR` = `/data`.

Step 4 and 5 keep accounts and messages saved when the app restarts. Without them, everything is wiped on each redeploy.

Every push to GitHub redeploys the app automatically.

All data lives in one SQLite file: `tecst.db` in `DATA_DIR` (default `data/`).
