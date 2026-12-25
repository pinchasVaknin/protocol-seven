# Running the game server on Railway

Two services, two jobs:

| Service | What it does | Why there |
|---|---|---|
| **Render** (already up) | Serves the page: HTML, code, models, textures | It fetches the Git LFS models, and sending files needs almost no CPU |
| **Railway** (new) | Runs the match: bots, hits, positions | Up to 1 vCPU for free, where Render's free plan gives 0.1 |

The player still opens the same Render address. The page then opens its WebSocket to Railway.

## 1. Create the service

1. Sign in at [railway.com](https://railway.com) with GitHub. No card is asked for.
2. **New Project** → **Deploy from GitHub repo** → `protocol-seven`. Railway finds `Dockerfile`
   by itself.
3. In the service's **Settings**, set the region to **EU West (Amsterdam)**. The region can be
   chosen during the 30-day trial; on the Free plan that follows, Railway picks it.
4. Under **Settings**, set the healthcheck path to `/healthz`.

## 2. Tell the server which page may connect

In the service's **Variables**, add one:

| Key | Value |
|---|---|
| `ALLOWED_ORIGINS` | The Render address, exactly as the browser shows it: `https://<your-app>.onrender.com`, with no slash at the end |

**Railway copies the variables out of `render.yaml` when it creates the service**, and one of them is
wrong here: `CLIENT_IP_HEADER` arrives as `cf-connecting-ip`. Set it to `x-real-ip`. `NODE_VERSION`,
`VITE_SERVER_URL` and `WARMUP_BOTS` do nothing useful here and can go.

Without it every player is refused, and the log says
`refused a socket from origin ... (ALLOWED_ORIGINS)`. Do not set `PORT`; Railway does.
`STATIC_DIR` and `CLIENT_IP_HEADER` are set in the `Dockerfile`.

## 3. Get its address and check it

**Settings → Networking → Public Networking → Generate Domain**, then:

```bash
curl -i https://<your-server>.up.railway.app/healthz     # 200 ok
```

In the log, the `listening` line should end with your Render address after `origins`, and say
`by the x-real-ip header`.

## 4. Point the page at it

Only once step 3 answers. In **Render → Environment**, change:

| Key | From | To |
|---|---|---|
| `VITE_SERVER_URL` | `1` | `wss://<your-server>.up.railway.app/ws` |

Then **Manual Deploy**: the value is compiled into the page, so it needs a build. If the Render
service is linked to the Blueprint, change it in `render.yaml` too, or the next sync restores `1`.

**To go back:** set it to `1` again and redeploy. Render's own game server is still there.

## Did it work?

Play a match, then read the `metrics` line in Railway's log. `ticksLate` is a running total: on
Render it rose by 17-33 a second with one player in a match. Here it should barely move.

Measured on Railway the day it moved (Amsterdam, one headless player from Israel, 280 s, most of it
in a live match): **one** late tick and none dropped in five minutes, 90 ms round trip, no snapshot
lost.

Measured before the move (2026-12-25): this image in Docker, one headless player in a match with nine
bots, a minute each. Held to 0.1 CPU, 1,724 late ticks and 205 dropped. Held to 1 CPU, none of
either, using about a sixth of a core.

## What it costs

Nothing, and with no card there is nothing to charge. Railway gives an allowance of $5 of usage:
once for the first 30 days, then every month on the Free plan. When it runs out the service
**stops** until the next cycle. The usage page shows how much is left.

- During the trial the server stays awake. On the Free plan it sleeps after 5-10 minutes in which
  it sends nothing, and the first connection after that can fail while it wakes; press PLAY again.
- **When the trial ends,** check that the service is running and which region it is in.

## Things to know

- **Both services deploy from `main`.** A push that moves `PROTOCOL_VERSION` breaks joining until
  both have finished building.
- **Railway runs no tests.** Its build is the server bundle alone; the gate is Render's build and
  `npm run check` on your machine.
