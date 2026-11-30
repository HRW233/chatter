# chatter

A small chat room you open and hand to one friend. No accounts, no app, no downloads: name the room, share the code, start talking.

**Live: https://hrw233.github.io/chatter/**

## How it works

- Three static files and no build step: `index.html`, `styles.css`, `app.js`. GitHub Pages serves them as-is.
- Delivery runs through the public [ntfy](https://ntfy.sh) relay. A room is the topic `chatter-<code>`: live messages arrive over its WebSocket feed, and the backlog comes from its 12-hour message cache. Presence and typing indicators ride the same topic.
- The four-character suffix on a room code (`movie-night-x7k2`) keeps rooms from colliding. Whoever holds the code can read and write in the room.
- ntfy's free tier allows a limited number of published messages per address per day, so presence is announced by activity (joining, typing, returning to the tab) rather than a background heartbeat. A tab that stays in the background for more than a few seconds goes quietly *away*: it leaves the friend's list without a line in the conversation. Only leaving the room — closing the tab or going back to the landing page — is announced.

## Run it locally

```sh
python3 -m http.server 3000
```

Open http://localhost:3000, then open a second window to test a room on your own.
