# Deployment: main is what runs

What runs on laptop-server is always the newest commit on `main` on GitHub. Push to `main` and the
server deploys it within a minute or two.

A deploy script shared by all the apps on the server (it lives there, not here) checks GitHub every
minute. When `origin/main` moved, it:

1. builds the commit into a new image while the old container keeps serving. The build type-checks
   and runs the tests, so a commit that fails either never goes live.
2. copies the database, installs `deploy/docker-compose.yml` and switches containers.
3. checks that the new version is healthy and that no data went missing. If not, the old version
   comes back by itself, and the reason goes to the owner's phone.

In `/srv/services/macros`: `.env` (what's deployed: commit, subject, time, `ui` hash), `state/` (the deploy's
notes and `build.log`), `repo/` (the clone it builds from) and `data/` (`macros.db`).

On the server: `macros-deploy now` (don't wait for the timer), `status`, `rollback`, `hold [why]` / `release`,
and `app-deploy macros check` to run the build's checks on uncommitted work.

`GET /api/version` (no sign-in) says what's deployed.

## Address

https://laptop-server.tail3adf5e.ts.net:9443, from `tailscale serve` (9443 -> 127.0.0.1:8775). The
container's port is published on localhost only, so Tailscale is the only way in.

## Commands in the container

```
docker exec macros macros pairing-code        # pair a new device (15 minutes, once)
docker exec macros macros clients             # paired devices, with ids
docker exec macros macros remove-client ID    # unpair one (also from Settings > Devices)
docker exec macros macros import /data/x.json # import an Android export (safe to repeat)
docker exec macros macros backup /data/y.db   # consistent copy (the snapshot uses this)
```

## Claude (AI entries)

`POST /api/ai/estimate` runs `claude -p` (Claude Code, installed in the image) with the model the
app asks for (`haiku`, `sonnet`, `opus`), no tools, and a JSON schema for the answer. The request
goes in as a stream-json message, so a meal photo (shrunk to 1568 px JPEG on the phone) can go
with it as an image block; the answer is the last line of the stream-json output. It signs in
with the Claude subscription's long-lived token: `CLAUDE_CODE_OAUTH_TOKEN` in `/etc/claude-token.env`
on the server (root:alex 640), which `docker-compose.yml` loads if it exists. The token comes from
`claude setup-token` and lasts about a year; `/srv/docs/claude.md` says how to renew it.
