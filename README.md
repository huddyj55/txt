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

## Putting it online

To text friends anywhere, host it on a service that runs Node apps (for example Render, Railway or Fly.io):

- Start command: `npm start`
- Set `SECURE_COOKIE=true` when the site uses https.
- Set `DATA_DIR` to a persistent disk folder so accounts and messages are kept between restarts.

All data lives in one SQLite file: `data/txt.db`.
