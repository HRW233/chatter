# chatter

A small chat room you open and hand to one friend. Sign in with a code emailed to you, keep every room code in one place, and add friends so your shared room is one click away.

**Live: https://hrw233.github.io/chatter/**

## How it works

- Static files, no build step: `index.html`, `styles.css`, `app.js` (the room and its presence logic), `account.js` (sign-in, saved rooms, friends, theme), `preview.js` (the in-browser accounts used until a mail endpoint is set) and `config.js` (the public mail endpoint). GitHub Pages serves them as-is.
- Delivery runs through the public [ntfy](https://ntfy.sh) relay. A room is the topic `chatter-<code>`: live messages arrive over its WebSocket feed, and the backlog comes from its 12-hour message cache. Presence and typing indicators ride the same topic.
- **Accounts** are an email and a six-digit code. The code is emailed from your Gmail by the Google Apps Script in [`mail/Code.gs`](mail/Code.gs), which stores accounts in a Google Sheet and files every code email under the **free buff** label. The site never holds a mail credential.
- **Your rooms:** opening or joining a room saves its code and title to your account, so the list follows you to another browser. **Forget** removes it from the list only.
- **Friends:** add someone by email (both sides see the link). **Chat** opens a room code derived from both emails, so either of you lands in the same place without an invite link.
- **Dark mode:** the button in the header (or the room's rail) switches theme and remembers it; the first visit follows your system setting.
- Rooms are still public to anyone holding the code. The chat itself needs no account; the account is the lobby that keeps your codes and friends.

## Turning on email

Until a mail endpoint is configured the site runs in **preview mode**: the code is shown on screen and accounts live in that browser. For real Gmail delivery, follow the five-minute setup in [`mail/README.md`](mail/README.md): paste `mail/Code.gs` and `mail/appsscript.json` into a new Apps Script, deploy it as a Web app, and put its `/exec` URL in `config.js`.

## Run it locally

```sh
python3 -m http.server 3000
```

Open http://localhost:3000. A local server gives the script tags and JSONP the
same-origin behaviour they get on Pages; opening `index.html` from disk will not
work.

## Layout

```
index.html          sign-in, account home and the room
styles.css          light and dark themes
preview.js          in-browser accounts (preview mode)
account.js          auth, saved rooms, friends, theme, mail client
app.js              the room: relay transport, messages, presence
config.js           public mail endpoint (empty = preview mode)
mail/Code.gs        Apps Script: Gmail codes + Sheet storage
mail/appsscript.json
mail/README.md      setup and troubleshooting
mail/test.js        Node harness for Code.gs (node mail/test.js)
```
