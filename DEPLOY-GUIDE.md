# Store Machine Install Guide

How to set up a POS on a small PC that stays in the store: install it, back it up, update it, and recover it if the machine dies.

**What has and has not been tested.** The database, migrations, health check, backups and restores were tested for real (see the test files `migrate`, `health` and `deploy`). The start-up sequence was run on a fresh database. **The Docker image build, the Ubuntu install steps, and the offsite and remote-access sections have NOT been run yet.** They are marked below. Your first install is their real test. Keep this guide open, note every place where it is wrong, and send me the errors.

---

## 1. What you need

| Item | Notes |
|---|---|
| A small PC | 4 GB RAM minimum, 8 GB comfortable. An SSD (128 GB or more), not a spinning disk. A refurbished business mini PC is the kind of machine to look for. |
| A UPS (battery backup) | Short power cuts must not turn the machine off mid-sale. |
| The store's router | The machine should use a cable, not Wi-Fi, if it can. |
| Internet during setup | For downloads. Selling does not need internet afterwards. |

---

## 2. Install Ubuntu (not tested here)

1. Download **Ubuntu 24.04 LTS Desktop** from ubuntu.com and put it on a USB stick (use balenaEtcher). Choose **Desktop**, not Server, if the same machine will also be the cashier screen.
2. Install it. Give the user a simple name, for example `pos`, and a strong password that you write down for yourself.
3. In the BIOS settings, find **"Restore on AC power loss"** (the name varies) and set it to **Power On**. Then the machine starts by itself after a blackout.
4. Run the updates:
   ```
   sudo apt update && sudo apt -y upgrade
   ```

---

## 3. Install Docker (not tested here)

```
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
```
Log out and back in, then check:
```
docker --version
docker compose version
```

---

## 4. Get the software (not tested here)

The code lives in a private GitHub repository, so the machine needs a **read-only key**.

1. On the store machine:
   ```
   ssh-keygen -t ed25519 -C "store machine" -f ~/.ssh/id_ed25519 -N ""
   cat ~/.ssh/id_ed25519.pub
   ```
2. On GitHub: your repository → **Settings → Deploy keys → Add deploy key**. Paste the line, give it a name, and leave "Allow write access" **unticked**.
3. Back on the store machine:
   ```
   git clone git@github.com:lovelaceDee/DM_POS.git pos-core
   cd pos-core
   ```
   Use a fresh key for each store, so you can cut off one machine without affecting the others.

---

## 5. Settings file

```
cp .env.example .env
nano .env
```
Fill in:
- `DB_PASSWORD`: run `openssl rand -hex 16` and paste the result.
- `POS_SECRET`: run `openssl rand -hex 32` and paste the result.
- `POS_BIND`: leave `127.0.0.1` if only this machine's own screen is used. Use `0.0.0.0` if tablets or other PCs in the store should connect too.
- `POS_COOKIE_SECURE`: leave `false` (the POS runs over plain http inside the store).

**Keep this file secret.** It is never committed to GitHub, and you should keep a copy of the passwords somewhere safe (a password manager).

If `POS_BIND` is `0.0.0.0`, anyone on the store network can open the login page. PINs cross the store network unencrypted, so use a Wi-Fi password and never let customers on the same network.

---

## 6. Start it (not tested here)

```
docker compose up -d --build
```
The first time takes several minutes. Then check:
```
docker compose ps
curl http://localhost:3000/health
```
`/health` should show `"ok":true,"db":true`. If it doesn't:
```
docker compose logs app
```

Both programs restart by themselves after a power cut or reboot.

---

## 7. Create the store

On the store machine, commands that you would normally run as `npm run ...` are run inside the container:

```
docker compose exec app npm run new-store -- --name "Aling Nena Store" --address "Poblacion, Davao City" --mode basic --owner "Nena" --pin 4821
```
(See `STORE-SETUP-MANUAL.md` for all the options, including BIR mode.) Then open the login link it prints, replacing the address with `http://localhost:3000`. Do the owner's first-day checklist from the manual.

Useful ones:
```
docker compose exec app npm run list-stores
docker compose exec app npm run set-owner-pin -- "Aling Nena Store" "Nena" 5927
```

---

## 8. Backups (the scripts are tested; cron is not)

Take a backup now and check that it restores:
```
bash deploy/backup.sh
bash deploy/restore-check.sh
```
You should see `PASS: the backup restores and the checks pass.`

Make it automatic every night, and check a backup restores every week:
```
crontab -e
```
Add (change `pos` to the machine's username):
```
0 2 * * * cd /home/pos/pos-core && bash deploy/backup.sh >> backups/backup.log 2>&1
30 2 * * 0 cd /home/pos/pos-core && bash deploy/restore-check.sh >> backups/backup.log 2>&1
```
- Backups are kept in `backups/`, the newest 14 days.
- `curl http://localhost:3000/health` shows `lastBackupAt`. If that time is more than a day old, backups are failing: look at `backups/backup.log`.

**A backup on the same machine is not enough.** If the machine is stolen, burns, or its disk dies, the backups go with it. Set up the offsite copy below before the store goes live.

### Offsite copy to Cloudflare R2 (not tested here)

Do this together on the first machine, and test it before relying on it.
1. In Cloudflare: create an **R2 bucket** (the first 10 GB are free) and an **API token** for it.
2. Install rclone: `sudo apt install rclone`
3. Run `rclone config`. Create a remote of type S3, provider Cloudflare R2 with your keys and endpoint. Then create a second remote of type **crypt** that wraps it, with a password. **Write that password down in two places. Without it, the backups cannot be read.** Encryption matters because the backups contain customer data.
4. Test: `rclone lsd <crypt remote>:`
5. Put the remote in the cron line:
   ```
   0 2 * * * cd /home/pos/pos-core && RCLONE_REMOTE=<crypt remote>:pos-backups bash deploy/backup.sh >> backups/backup.log 2>&1
   ```
If the offsite copy fails, `backup.sh` ends with an error but the local backup is still saved.

---

## 9. Updating the software

1. Take a backup first: `bash deploy/backup.sh`
2. Then:
   ```
   git pull
   docker compose up -d --build
   ```
   Database changes are applied automatically when the app starts (you will see `Applied 00X_...` in `docker compose logs app`). A failed change is undone completely and the app does not start with half a change.
3. Check `curl http://localhost:3000/health`.

If an update goes wrong: `git log --oneline` to find the previous version, `git checkout <that version>`, `docker compose up -d --build`. If the data itself is damaged, restore (next section).

---

## 10. If the machine dies

1. Set up a replacement machine: sections 2 to 5.
2. Bring the latest backup file onto it (from the offsite copy with `rclone copy`, or from the old disk) into `pos-core/backups/`.
3. Start only the database, restore, then start everything:
   ```
   docker compose up -d db
   bash deploy/restore.sh backups/pos-YYYYMMDD-HHMMSS-NNNN.dump
   docker compose up -d --build
   ```
   `restore.sh` asks you to type `RESTORE`. Everything sold after that backup is lost, so the owner should write down any sales since then.
4. Check the health page and make a test sale.

---

## 11. Remote support (not set up yet)

The plan is to reach each machine through a Cloudflare Tunnel (or Tailscale) so you can fix things without visiting. Set it up together on the first machine, and test it before promising stores remote support. What I checked: Tunnel itself is free, and Cloudflare's free Zero Trust plan covers up to 50 users (the people you let in, not the stores' staff). Sources disagree on whether SSH access works on the free plan, so test that part.

---

## 12. Not built yet

- Receipt printer and cash drawer support.
- A single screen showing all your stores' health.
- Offsite backups checked from the app.
- Automatic updates.

---

## 13. Checklist for each store machine

- [ ] BIOS set to power on after a power cut
- [ ] Ubuntu updated, Docker installed
- [ ] `.env` filled in, copy of the passwords saved safely
- [ ] `docker compose up -d --build` runs, health shows ok
- [ ] Store created, owner logged in
- [ ] First backup taken and `restore-check` says PASS
- [ ] Nightly backup and weekly check in cron
- [ ] Offsite backup working, crypt password saved in two places
- [ ] Machine restarted once to confirm the POS comes back by itself
- [ ] UPS connected
