# PBLabs

<img src="./public/1.png" />

Unofficial browser version of Point Blank: TypeScript, Vite, three.js, Rapier, and WebRTC peer-to-peer matches.

Includes Deathmatch, Bomb Mission, Destroy, HeadHunter, Chaos, weapon presets, AI bots, lobby/rooms, shop, inventory, missions, clan, friends, chat, reports, and GM commands.

## Requirements

- Node.js 22.18+ (24 recommended)
- Game assets in `public/assets/` from the [releases page](https://github.com/fitri-hy/PBLabs/releases)
- Database: SQLite for local/offline, or PostgreSQL 16+ for distributed hosting

## Quick start: SQLite

No PostgreSQL or Docker required.

```sh
npm run install:all
cp server/.env.example server/.env.local # Windows: copy server\.env.example server\.env.local
```

Set in `server/.env.local`:

```dotenv
PB_DB=sqlite
# Optional; relative to server/
PB_SQLITE_PATH=./pb.sqlite
```

Then:

```sh
npm start
```

Open <http://localhost:8000>. On first start, `server/pb.sqlite` is created and seeded from `db/sqlite/schema.sql` and `db/sqlite/seed.sql`.

Demo accounts: `player` / `player` (GM), `player1` / `player1`.

## PostgreSQL

PostgreSQL is the default (`PB_DB=postgres`) and is required for distributed or multi-process servers. Configure `PB_DB_HOST`, `PB_DB_PORT`, `PB_DB_NAME`, `PB_DB_USER`, and `PB_DB_PASS` in `server/.env.local`, or use Docker:

```sh
npm start -- --docker
```

After changing `db/init/*.sql`, regenerate the SQLite schema and seed from a fresh seeded PostgreSQL database:

```sh
node server/scripts/pg-to-sqlite.mjs
```

## Commands

| Command | Description |
| --- | --- |
| `npm start` | Production server + static frontend |
| `npm start -- --docker` | Production with Docker PostgreSQL |
| `npm run dev` | Development server + Vite |
| `npm run build:prod` | Build frontend into `dist/` |
| `npm run start:status` | Check production ports and status |

## Documentation

- [DISTRIBUTED_SERVERS.md](DISTRIBUTED_SERVERS.md) — multiple game servers sharing PostgreSQL
- [EVENTS.md](EVENTS.md) — event tables and configuration
- [GM_COMMAND.md](GM_COMMAND.md) — GM roles and commands

## Legal

Source code only. Game assets, protocols, and raw data belong to Zepetto and are not covered by the MIT License. Educational/experimental use only; commercial use is prohibited.
