# Hardening checklist (Cloudflare Tunnel + Access deployment)

The app already enforces what it can (see `SECURITY.md` and `SECURITY_REVIEW_2026-12-15.md`). The rest lives in Cloudflare, DSM, your router and your accounts. Work through this once, top to bottom. Items marked **must** close real gaps; **should** items reduce risk further.

## 1. Accounts that control everything (must)
- **Cloudflare account:** turn on two-factor authentication (a security key or authenticator app). Whoever controls this account controls who gets in.
- **GitHub account:** two-factor on. The NAS installs code from the private repo, so the GitHub account is part of the supply chain.
- **DSM:** two-factor on for every account that can sign in to the file manager, and for every administrator. The default `admin` account stays disabled.
- **Email account** used for Cloudflare one-time PINs: two-factor on, because a PIN sent there is a key to the front door.

## 2. Cloudflare Access application for the file manager (must)
Zero Trust > Access controls > Applications > your `files.` application > Edit:
- **Policy:** Action *Allow*, Include *Emails*: only your own address(es). No "Everyone", no email-domain or "any valid email" rule, no bypass or service-auth policies.
- **Session duration:** 8 hours or less.
- **One exception, for the home-screen icon (optional):** iPhones fetch the icon without the Access cookie, so behind Access they show a letter instead. Add a *separate* self-hosted application named "Files icons" with these exact paths on the same hostname: `apple-touch-icon.png`, `apple-touch-icon-precomposed.png`, `icon-192.png`, `icon-512.png`, `favicon.svg`. Give it one policy: Action *Bypass*, Include *Everyone*. A more specific path wins over the main application, so only those files skip the login. The app itself also serves only those exact files without an Access token (TD-029). Nothing else may be bypassed.
- **Login method:** your identity provider with two-factor, or One-time PIN to a two-factor-protected mailbox.
- **Advanced settings > Cookie settings:** *HttpOnly* on, *Binding cookie* on (a stolen Access cookie then stops working), *SameSite* Lax (Strict can cause redirect loops).
- Optional extra rule: *Require* Country = the countries you actually use it from.

Then set the same emails in the app's `.env` as `CF_ACCESS_ALLOWED_EMAILS` (step 5). The app checks them on every request, so a later mistake in the Access policy still can't let a stranger in.

## 3. Cloudflare zone settings for your domain (should)
- **SSL/TLS > Edge Certificates:** Always Use HTTPS on, Minimum TLS 1.2, TLS 1.3 on.
- **Caching > Cache Rules:** a rule for hostname `files.<your-domain>` with *Bypass cache*. The app already marks everything "no-store"; this makes sure nothing is cached even by mistake.
- **Security > WAF > Custom rules:** block requests to `files.<your-domain>` from countries you never use.
- **Security > WAF > Rate limiting rules** (if your plan includes one): limit `POST /api/auth/login` per IP.
- **Speed/Scrape Shield:** turn off Rocket Loader, Email Obfuscation and anything else that rewrites pages for this hostname (it can't run under the app's security policy anyway).

## 4. The tunnel (must)
Zero Trust > Networks > Tunnels > your tunnel > Public Hostnames:
- Only `files.<your-domain>` should point at the app. **No public hostname may point at DSM itself** (ports 5000/5001) or at other NAS services you didn't intend to publish.
- Every published hostname must have an Access application in front of it.

## 5. App settings on the NAS (must)
Over SSH (replace the email with yours):
```sh
cd /volume1/docker/synology-file-manager
sudo cp .env .env.bak
setkey(){ if sudo grep -q "^$1=" .env; then sudo sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" | sudo tee -a .env >/dev/null; fi; }
setkey CF_ACCESS_ALLOWED_EMAILS you@example.com
setkey PUBLIC_ORIGIN https://files.stipplehouse.net
setkey SESSION_IDLE_MINUTES 15
setkey SESSION_ABSOLUTE_HOURS 8
setkey MEDIA_BROWSER_CACHE false
setkey AUDIT_RETENTION_DAYS 30
sudo chown root:root .env && sudo chmod 600 .env
sudo grep -E '^(CF_ACCESS_TEAM_DOMAIN|CF_ACCESS_AUD)=.' .env | cut -d= -f1
```
The last line must print both `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`. From v0.2.1 the app refuses sign-in in production without them. Then update the app as usual (`scripts/update-nas.sh`).

Check after the update:
```sh
curl -s http://127.0.0.1:8090/healthz; echo            # {"status":"ok"}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/   # 403: nothing served without Cloudflare Access
sudo docker port synology-file-manager                  # ideally 127.0.0.1:8090
```
If the port shows `0.0.0.0:8090` (needed when cloudflared runs in its own bridge container), the app is reachable on your LAN, but it now answers 403 to anything that didn't come through Access.

## 6. DSM and network (should)
- **Router:** no port forwards to the NAS, and UPnP off (so the NAS can't open ports by itself). The tunnel needs no open inbound ports.
- **DSM > External Access > QuickConnect:** off unless you use it (it is another way in from the internet).
- **DSM > Security > Account:** auto block on (for example, 5 attempts in 5 minutes); never allow-list the Docker subnets.
- **DSM > Security > Firewall:** allow your LAN and the Docker subnets only; deny everything else.
- **DSM > Terminal & SNMP:** turn SSH off when you're not using it.
- **DSM > Update & Restore:** install important updates automatically. Run **Security Advisor** monthly.
- **Shared folders with very sensitive data:** consider DSM shared-folder encryption, so pulled disks are unreadable.

## 7. Your devices (should)
- Sign out (or use **Sign out everywhere**) on any shared or borrowed computer.
- Use a private/incognito window on computers that aren't yours.
- Clear history for `files.stipplehouse.net` once, to remove folder addresses from before v0.2.1.
- Keep the browser and OS up to date; a compromised device sees everything you see.

## What remains visible, even with all of this
- **Your Wi-Fi or mobile provider** sees that you connect to `files.stipplehouse.net` (and Cloudflare), when, and how much data moves. Not file names, contents or your login.
- **Cloudflare** decrypts traffic in memory to pass it on. It doesn't store it (everything is marked no-store), and its logs and analytics only see scrambled links. A legal demand, a rogue insider or a breach at Cloudflare is the remaining risk; only a private network such as Tailscale removes Cloudflare from the path.
- **The NAS administrator** (you) can read the audit log: sign-in IPs and file operations, for `AUDIT_RETENTION_DAYS`.
