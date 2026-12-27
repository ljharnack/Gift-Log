# Gift log

A small web app for keeping track of gifts and writing thank-you notes. I made it for my sister's baby shower, where some gifts are shipped to her home in one state and others are handed over at the party in another. Two people can log gifts at the same time from their own phones.

![The gift list and a drafted thank-you note, with made-up data](docs/screenshot.png)

## What it does

- **Log a gift by speaking, typing or taking a photo.** Claude reads the description, gift card or packing slip and fills in who it's from, what it is and one personal detail. You check it before it saves.
- **Fill in contacts automatically.** Paste a guest list once, and emails and addresses appear when you log a gift.
- **Draft thank-you notes.** Each note is built around the personal detail you saved. The prompt tells Claude not to invent memories or facts.
- **Track progress.** Filter by notes to write, drafted, sent or missing an address, and download everything as a CSV.
- **Stay in sync.** Changes show up on the other person's screen as they are saved.

It also works without an API key. You type the details and notes yourself.

## Run it

You need [Node.js](https://nodejs.org) 22.13 or newer. There is nothing else to install.

```bash
cp .env.example .env    # then add your API key, if you have one
npm start
```

Open <http://localhost:3000>.

To read photos and draft notes, create an API key in the [Claude Console](https://platform.claude.com) and add it to `.env`. API use is billed separately from a Claude subscription.

### Settings

| Name                | What it does                                               | Default             |
| ------------------- | ---------------------------------------------------------- | ------------------- |
| `ANTHROPIC_API_KEY` | Turns on photo reading and note drafts                     | off                 |
| `APP_PASSWORD`      | Password for the whole app, with any user name             | none                |
| `HOST`              | `127.0.0.1` for this computer, `0.0.0.0` for other devices | `127.0.0.1`         |
| `PORT`              | Port to listen on                                          | `3000`              |
| `CLAUDE_MODEL`      | Which Claude model to use                                  | `claude-sonnet-5-6` |
| `DATA_DIR`          | Where the database and photos are kept                     | `./data`            |

### Share it with someone else

Host it somewhere that runs Node.js and keeps files between restarts (a persistent disk). Set `HOST=0.0.0.0`, a strong `APP_PASSWORD` and `DATA_DIR` on that disk, and serve it over HTTPS. Browsers only allow the microphone on HTTPS or localhost.

GitHub Pages will not work, because it can't run the server.

## Privacy

The log holds names, home addresses and photos.

- They are stored in `data/`, which Git ignores along with `.env`. Never commit either one.
- The server refuses to accept other devices until a password is set.
- The API key stays on the server and is never sent to the browser.
- To fill in a gift, the app sends Claude your description, photos and guest names, but not the guest list's emails or addresses. To draft a note, it sends that gift's details and your writing sample.
- Voice uses the browser's own speech recognition, which may send audio to the browser's maker.

## How it's built

| File                | Role                                                      |
| ------------------- | --------------------------------------------------------- |
| `server.js`         | HTTP server, SQLite storage, photo files, calls to Claude |
| `public/app.js`     | The interface, and the two prompts                        |
| `public/backend.js` | Connects the page to the server, microphone and downloads |
| `test/`             | Server tests                                              |

It uses plain JavaScript, Node's built-in SQLite and server-sent events for live updates, with no packages or build step. Run the tests with `npm test`.

## Known limits

- Everyone shares one password. There are no separate accounts.
- If two people edit the same field of the same gift at once, the last save wins.
- Speech recognition isn't available in every browser. A phone keyboard's microphone works everywhere.

Built with help from Claude.
