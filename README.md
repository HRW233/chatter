# chatter

A small chat room you open and hand to one friend. Sign in with a name and password, keep every room code in one place, and add friends so your shared room is one click away.

**Live: https://hrw233.github.io/chatter/**

## How it works

- Static files, no build step and no server: `index.html`, `styles.css`, `account.js` (accounts, saved rooms, friends, theme) and `app.js` (the room and its presence logic). GitHub Pages serves them as-is.
- **Accounts** are a name and a password. The password is stored only as a salted PBKDF2-SHA256 hash (150,000 iterations, random per-account salt) in this browser's `localStorage`; nothing is emailed and no credential leaves the page. Creating an account signs you in; **Sign in** verifies the password.
- Because there is no backend, accounts and saved room lists live in the browser they were created in. Clearing site data removes them. Room codes themselves work anywhere: the chat travels through the public [ntfy](https://ntfy.sh) relay.
- **Your rooms:** opening or joining a room saves its code and title to your account, so the list stays with that browser. **Forget** removes it from the list only.
- **Friends:** add someone by name. **Chat** opens a room code derived from both names, so both of you land in the same room without an invite link — spell the name the same way on both sides.
- **Dark mode:** the button in the header (or the room's rail) switches theme and remembers it; the first visit follows your system setting.
- Rooms are public to anyone holding the code. The chat itself needs no account; the account is the lobby that keeps your codes and friends.

## Run it locally

```sh
python3 -m http.server 3000
```

Open http://localhost:3000. Web Crypto (used for password hashing) needs a secure context; `localhost` counts, but opening `index.html` from disk does not.

## Layout

```
index.html          sign-in, account home and the room
styles.css          light and dark themes
account.js          name/password accounts, saved rooms, friends, theme
app.js              the room: relay transport, messages, presence
```
