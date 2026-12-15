# Deployment on Synology DS223 (Container Manager)

## 0. Prerequisites
- DSM 7.x with **Container Manager** and **File Station** installed.
- Your existing Cloudflare Tunnel (no new tunnel needed).
- Each person who will use the app has a DSM account with the **File Station** application privilege (Control Panel > Application Privileges).

## 1. Get the code onto the NAS
Create a folder such as `/volume1/docker/synology-file-manager` and put the repository there (clone with Git, or download the ZIP from GitHub and extract it in File Station).

## 2. Configure
1. Copy `.env.example` to `.env` in that folder.
2. Generate a secret on any computer: `openssl rand -base64 48`, and paste it as `SESSION_SECRET`.
3. Set `DSM_URL=http://10.223.0.1:5000`. That is the gateway of the Docker network pinned in `docker-compose.yml`, i.e. the NAS itself as seen from the container, so traffic never leaves the NAS. **Don't use the NAS's LAN IP**: on the DS223 a container's connection to the NAS's own LAN IP times out, even with a firewall allow rule. If DSM's firewall is on, allow `10.223.0.0/24` to ports 5000/5001. If you get "Pool overlaps with other one", pick another free subnet: list used ones with `sudo docker network inspect $(sudo docker network ls -q) -f '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'`, then set `APP_SUBNET`, `APP_GATEWAY` and `DSM_URL` in `.env` together.
4. Set `PUBLIC_ORIGIN=https://files.<your-domain>`.
5. Set `CF_ACCESS_TEAM_DOMAIN` (e.g. `yourteam.cloudflareaccess.com`) and `CF_ACCESS_AUD` (Zero Trust dashboard > Access > Applications > your app > Overview > *Application Audience (AUD) Tag*).
6. App data (SQLite) lives in a Docker named volume (`app-data`), which Docker creates writable for the app's user. No folder setup is needed. (If you switch to a bind-mounted folder, it must be owned by uid 1000.)

## 3. Start
Container Manager > **Project** > Create > path = the folder above > "Use existing docker-compose.yml" > Build. The first build on the DS223 takes several minutes (it compiles the frontend). Then open `http://<nas-ip>:8090/setup` from the NAS itself or adjust `HOST_BIND` temporarily to check the connection page.

## 4. Connect to the existing Cloudflare Tunnel
In Zero Trust > Networks > Tunnels > *your tunnel* > Public Hostname > Add:
- Subdomain `files`, domain `<your-domain>`.
- Service: `HTTP` → `localhost:8090` if cloudflared runs on the NAS (package, or container with host networking). If cloudflared runs in a bridge-networked container, use `http://10.223.0.1:8090` with `HOST_BIND=0.0.0.0`.

Then in Access > Applications, add a self-hosted application for `files.<your-domain>` with your policy (e.g. your email). Copy its AUD tag into `.env` and restart the project. Then work through `docs/HARDENING.md`.

## 5. Update
**Easiest:** over SSH on the NAS run

```
sudo sh /volume1/docker/synology-file-manager/scripts/update-nas.sh
```

It asks for a GitHub token with read access to the private repo (fine-grained, *Contents: read*). It downloads branch **`nas-build`**: the latest `main` plus the prebuilt app (`bundle/sfm-bundle.tar.gz`, published with `scripts/publish-nas-build.sh`), keeps `.env`, builds a runtime-only image with `docker/Dockerfile.bundle` (seconds, no `npm install` on the NAS), then restarts the container. The old container keeps serving until the new image is ready. The token isn't saved or shown. Override `APP_DIR` or `PROJECT` with environment variables if yours differ. A copy saved outside the repo's folders (such as `update.sh` in the app folder) is never touched by the update.

Why prebuilt: building from source on a DS223 (2 GB RAM, slow disk) runs two `npm ci` installs in parallel and can take 10+ minutes or stall. No GitHub Actions minutes are needed: the bundle is built where the code is developed and pushed to the `nas-build` branch.

**By hand:**
1. Update the code in the project folder (`sudo git pull`, or copy a fresh ZIP from GitHub over it, keeping `.env`).
2. Rebuild from source (slow on a DS223) **under the same project name Container Manager uses** (shown in Container Manager > Project, e.g. `file-access`):
   ```
   cd /volume1/docker/synology-file-manager
   sudo docker compose -p <project-name> up -d --build
   sudo docker logs --tail 20 synology-file-manager
   ```
   Or in the UI: Project > *your project* > Action > Build.

**Gotcha:** running plain `docker compose up` over SSH uses the folder name as the project name. Because the container has a fixed name (`synology-file-manager`), that clashes with the container Container Manager created, and the old container keeps running the old image. If that happens: `sudo docker rm -f synology-file-manager`, then the `-p <project-name>` command above. A healthy start logs `Server listening at http://...:8080`.

Migrations run automatically at start. Sessions survive restarts.

**After changing DSM's firewall:** clicking Save in Control Panel > Security > Firewall rewrites the NAS's iptables rules and can remove Docker's, which leaves containers unreachable (Bad Gateway, DSM timeouts) or Container Manager stopped. Run `sudo synopkg restart ContainerManager`, then `sudo docker ps -a` and start anything that should be running. The firewall rule the app needs: allow the app subnet (default `10.223.0.0/255.255.255.0`) to ports 5000/5001; if cloudflared runs in its own bridge container, also allow its subnet (e.g. `172.16.0.0/12`) to port 8090.

## 6. Backup and restore
Only `app.db` in the `app-data` volume holds state (sessions + audit log). Over SSH: `docker run --rm -v <project>_app-data:/data -v $PWD:/backup alpine cp /data/app.db /backup/` while the project is stopped. Losing it only signs everyone out.

## Resource notes
Compose caps the container at 384 MB RAM and gives it a lower CPU priority (`cpu_shares: 512`). A hard CPU cap (`cpus:`) can't be used on DSM: its kernel lacks CFS quota support and the container fails to create with "NanoCPUs can not be set". Idle usage is expected around 60-90 MB. **[live]** measure on the DS223 and record in TEST_RESULTS.
