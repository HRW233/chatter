# chatter mail & accounts

`Code.gs` is the whole backend: it stores accounts, saved room codes and friends
in a Google Sheet, and it emails sign-in codes **from your Gmail account**.
Every code email is filed under the **free buff** label, which the script creates
on first use.

A static GitHub Pages site cannot send email by itself — that needs a credential,
and a credential must never sit in the page. This Apps Script is the missing
piece, and because it runs as you it is the thing that both sends through Gmail
and applies the label.

## Setup (about five minutes)

1. Open <https://script.google.com> and choose **New project**.
2. In **Project Settings**, tick **Show “appsscript.json” manifest file in editor**.
3. Replace the contents of `Code.gs` with [`Code.gs`](./Code.gs).
4. Open `appsscript.json` in the editor and replace it with
   [`appsscript.json`](./appsscript.json).
5. **Deploy → New deployment → Web app**:
   - *Execute as:* **Me**
   - *Who has access:* **Anyone** (not “Anyone with a Google account”)
6. Authorize when Google asks. The script creates a spreadsheet called
   **chatter accounts** in your Drive and a Gmail label called **free buff** on
   its first email.
7. Copy the **Web app URL** — it ends in `/exec`.
8. Paste it into `config.js`:

   ```js
   window.CHATTER_CONFIG = {
     mailEndpoint: 'https://script.google.com/macros/s/…/exec',
   };
   ```

   For a quick try, the sign-in card also has an **Email delivery** panel
   that stores the URL in that browser only.

Until an endpoint is set, the site runs in **preview mode**: the six-digit code
is shown on screen and accounts stay in the browser. That is deliberate so the
app is usable before you set this up.

## Checking it works

1. Sign up on the site with your own email.
2. The email arrives from your Gmail address, subject `Your chatter code: …`,
   and carries the **free buff** label in Gmail.
3. Enter the code; you land in the account home.
4. Open a room, go back home: its code is in **Your rooms**.
5. Add a second account as a friend and press **Chat** on it.

## What is stored where

The script creates one spreadsheet, **chatter accounts**, with five tabs:

| Tab | Holds |
| --- | --- |
| `accounts` | email, display name, created time |
| `codes` | hashed six-digit codes, salt, expiry, attempts |
| `sessions` | hashed session tokens and expiry |
| `rooms` | each account's saved room codes and titles |
| `friends` | mutual friend links |

Codes and session tokens are stored as SHA-256 hashes, codes expire after ten
minutes and allow five attempts. Sessions last thirty days. Sending is limited
to five codes per email per hour and forty per hour overall, so a public endpoint
cannot drain the Gmail quota. If the **free buff** label cannot be applied, the
draft is deleted instead of being sent unlabeled.

To keep the data somewhere else, set the script property `CHATTER_SHEET` to an
existing spreadsheet's ID (Project Settings → Script properties).

## Notes and limits

- Gmail consumer accounts can send roughly 100 recipients a day (Workspace
  accounts more). The script checks the remaining quota and reports
  `mail_failed` rather than silently dropping a code. A failed labeling step also
  returns `mail_failed`: no code email is ever sent outside the **free buff**
  label.
- The web app URL is public. That is normal for a sign-in endpoint: it only
  performs the actions above, and account data is protected by the code and the
  session token. Do not put other secrets in the script.
- A Gmail filter is not used: the script adds the label to the draft's thread
  before sending, so sent mail is labelled as well as the copy in **Sent**.
- If you edit the script, **Deploy → Manage deployments → Edit → New version**
  so the `/exec` URL serves the change.
- Emails come from your own address. If you want a different sender name, change
  `{ name: 'chatter' }` in `sendCodeEmail`.
- To use a different label, change `LABEL_NAME` at the top of `Code.gs`.

## Troubleshooting

**The site says “Could not reach the mail service.”**
Deployment access is not **Anyone**, or the URL is not the `/exec` one. Open the
URL in a private window: it should return `{"ok":false,"error":"bad_request"}`,
not a Google sign-in page. The setup card stays available in live mode: open
**Email delivery** and paste the right URL (or **Clear saved URL**).

**No email arrives.**
Check the Gmail **Sent** folder and the **free buff** label, the spam folder on
the receiving side, and the remaining quota in the Apps Script execution log.

**A code is refused and Executions shows “Could not apply the "free buff" label”.**
Nothing was sent: the script deletes the draft rather than email a code outside
the label. Creating labels needs the Gmail scope in `appsscript.json`; restore
the scope, deploy a new version and try again.
