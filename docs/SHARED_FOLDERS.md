# Shared folders for other people: design

**Status: decided 2026-12-21: not sharing.** Harry chose to keep the app for one person only. Nothing here is built. This page is kept as a record, and as the starting point if that ever changes.

## In short

It can be done safely, but not by just adding people today. So far the app has only had to protect one person, and four things need fixing first (see "What must change first").

**Recommendation: option A.** Make a separate shared folder in DSM only for sharing. Give each person their own DSM account that can reach that folder and nothing else. Start read-only with one person.

Two findings drive this, both confirmed by running the app against the test DSM:

1. **Folder locks don't protect against other accounts.** A lock and its disguise name belong to the account that made them. In the test, a second account with DSM access to the same share saw the locked folder's real name, listed it and downloaded a file from it.
2. **Anyone who can write to a folder can encrypt it with their own password.** In the test, the second account ran both encryption steps and the originals were replaced by files only it could open. DSM's Recycle Bin, if on, or a backup would be the only way back.

## Options

| | How it works | For | Against |
|---|---|---|---|
| **A. Separate shared folder, one DSM account per person (recommended)** | New DSM share, e.g. `Shared`. Everything else is "No access" for those people. | DSM keeps the two worlds apart, so a bug in this app can't reveal private folders. Easy to check and to revoke. | Files have to be copied or moved into the share. |
| **B. Open up existing folders** | Grant people access to folders inside your current shares, with DSM's per-folder permissions. | No copying. | One wrong or inherited permission exposes private files. Locked folders, deleted files and folder names nearby are at risk. |
| **C. One guest account for everyone** | A shared username and password. | Least setup. | No record of who did what, and removing one person means changing it for all. Rejected. |
| **D. Public links** | DSM share links, opened without an account. | Easy for the recipient. | Needs a hole in Cloudflare Access; whoever has the link has the file. Rejected for this purpose. |
| **E. A second copy of the app for guests** | Own hostname, database and secret. Combined with A. | Guests never touch the app holding your sessions. | Twice the updates, and more memory on a 2 GB NAS. Worth it only for people you don't know well. |

## How people sign in

Two checks, as for you today, and both must pass:

1. **Cloudflare Access.** Their email is added by exact address to the Access policy *and* to `CF_ACCESS_ALLOWED_EMAILS`. Their mailbox needs two-factor, because the one-time PIN goes there. This replaces the "only your own address" rule in `HARDENING.md` §2; never use a domain rule or "Everyone".
2. **DSM.** Their own account, never an administrator, with a strong password and 2-step verification. They enrol in 2-step once in DSM itself, with you, on your network; the app can't do that step.

DSM groups set what they may do:

| DSM group | `Shared` | Every other share | Applications |
|---|---|---|---|
| `share-read` | Read only | No access | File Station only, from the app's Docker network only |
| `share-write` | Read/Write | No access | Same |

- In a conflict DSM applies *No access*, then *Read/Write*, then *Read only* ([DSM 7.1 user guide](https://www.manualowl.com/m/Synology/DS720/Manual/674375?page=22)). So someone in both groups can write. Don't set "No access" on a built-in group you are in yourself, or you lock yourself out.
- Deny SMB, Synology Drive, Photos, FTP and the DSM desktop, or the same account becomes a way around this app. The existing `file-access` group shows the pattern.

## What they can see and change

| | Read | Write |
|---|---|---|
| Browse, preview, download, search in `Shared` | Yes | Yes |
| Upload, new folder, rename, move, delete in `Shared` | No (DSM refuses) | Yes |
| Your other shares, even their names | No | No |
| Your favourites, recents, signed-in devices, locks | No | No |
| Lock or encrypt folders | No (after change 2) | No (after change 2) |

Also true, and worth knowing:
- A writer can delete or overwrite everyone's files in `Shared`. Turn on the Recycle Bin and keep a backup or snapshot.
- The share's Recycle Bin may be visible to them, including things *you* deleted there. Restrict it to administrators in the share's settings. Restore in the app then works only for administrators.
- The Storage page shows any signed-in account the free and total space of volumes it can reach.
- If DSM home folders are on, each person also has their own empty `home`.

## Locked and encrypted folders

The rule: **they never live in `Shared`.** They stay in shares where other people have No access, so DSM itself keeps them out and nothing depends on this app's locks.

As a second layer (change 2), the app treats your locks as "doesn't exist" for every other account: not listed, not in search, refused if asked for directly, even while you have the folder unlocked. That covers mistakes, and only inside this app; File Station would still show the folder to anyone DSM lets in. For an encrypted folder they would see random file names there, and with write access they could delete them.

## Audit trail

| Today | Needed |
|---|---|
| Sign-ins, uploads, renames, moves and deletes are recorded with account, IP and path for 30 days | Keep |
| **Downloads and opened files aren't in the audit table** | Record download, zip and preview, with path (one line per file, not per chunk) |
| Sign-ins don't record which Cloudflare email was used | Record it |
| Another account's action on a folder you locked is written with its real name, because only the acting account's locks are checked | Check the owner's locks too |
| No way to read the log except opening the database | A read-only command over SSH. No admin page, so there's nothing to attack |

This means recording what other people open. Tell them so before they accept, and keep the 30-day limit.

## Revoking access

**Everyday change** (write to read, or a different folder): change the DSM group. DSM is asked again on every action, so it should apply on their next click. *To confirm on the NAS.*

**Removing someone**, in this order:
1. Cloudflare: remove their email from the policy, then revoke the user's sessions. Removing the email alone may leave a running session alive until it expires; [Cloudflare documents revoke as immediate](https://developers.cloudflare.com/cloudflare-one/identity/users/session-management/).
2. NAS: remove the email from `CF_ACCESS_ALLOWED_EMAILS` and restart the container. The list is only read at start-up. The restart also stops their transfers.
3. DSM: disable the account and end any connection it still has.
4. App: run the new `revoke-user` command (change 4) to delete their sessions, passkeys and trusted browsers. A passkey holds an encrypted copy of their DSM password, so it shouldn't outlive the account.

If in a hurry, step 1 alone shuts them out from the internet. **Nothing can take back files they already downloaded.**

## What must change first

| # | Change | Why |
|---|---|---|
| 1 | **Tie each email to one DSM account** (setting such as `ACCESS_ACCOUNTS=email=account`). A mismatch refuses sign-in, passkeys included. | Today any allowed email can sign in as *any* DSM account whose password (and code) it has. Each person you add becomes another way to try your account. |
| 2 | **Owner setting** (`OWNER_ACCOUNTS`): only owners can lock or encrypt, and owners' locks hide folders from everyone else. | The two findings above. |
| 3 | **Audit additions** from the table above. | Otherwise you can't tell what was taken. |
| 4 | **`revoke-user` and audit-reading commands**, run over SSH. | Clean, checkable removal. |

Changes 1 and 2 need a decision, because the project rule is "no app-side permission logic". They keep its purpose: like folder locks and the email allow-list, they can only *refuse*, never grant. DSM still decides everything it is asked. If approved, record them in `TECHNICAL_DECISIONS.md`.

One setting also needs fixing. Every sign-in reaches DSM from the container's address, so **one person's wrong passwords can make DSM block everyone, you included.** The app stops an account after 8 failures, but `HARDENING.md` §6 suggests DSM auto-block at 5. Set `ACCOUNT_LOCKOUT_THRESHOLD=3` and DSM auto-block well above it, e.g. 20. Several people failing at once still add up, so the DSM number needs that headroom.

## Risks that remain

| Risk | Level | What limits it |
|---|---|---|
| Their phone, mailbox or password is compromised | Medium, the main one | Two-factor on both, one small share, read-only by default, revoke steps |
| A DSM permission is set wrong | Medium | Separate share; the live test below; DSM's permission preview for the account |
| A writer deletes files or uploads malware | Medium | Read-only by default, Recycle Bin, backup. The app doesn't scan files |
| A bug in this app exposes another account's session | Low, serious | Sessions are separate and encrypted; option E removes it |
| A person fills the disk or slows the NAS | Low | DSM quota; the app's upload limits |
| Cloudflare can technically see their traffic | Same as today | See `HARDENING.md` |

## Before the first person is added

1. The two-account results (L2 to L8 in `TEST_RESULTS.md`) are filled in. Harry has reported running the test, but the results aren't recorded, and all of this rests on DSM enforcing permissions through the app.
2. Changes 1 to 4 are built, tested with two accounts, and on the NAS.
3. A test account in `share-read`, then in `share-write`, is checked on the real NAS: sees only `Shared`; can't write when read-only; can't see locked folders or the Recycle Bin; can't sign in to DSM, SMB or Drive from outside the app; loses access at each revoke step.
4. One real person, read-only, for two weeks. Then look at the audit log and decide about write access.

**Not confirmed:** Synology's help pages couldn't be read while writing this, so the DSM details without a link (application rules by address, Recycle Bin restriction, how fast a disabled account loses a running session) come from general knowledge and are to be checked in step 3.

## Decisions for Harry (answered: don't share)

1. Go ahead with option A, or not at all? Not sharing is the most private choice.
2. Who, and does anyone really need to write? Recommended: read-only to start.
3. Are changes 1 and 2 acceptable as "refuse-only" exceptions to the no-permission-logic rule? Recommended: yes. Without them, don't add anyone.
