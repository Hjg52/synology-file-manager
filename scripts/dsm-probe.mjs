// Diagnostic: which way of passing the DSM session does this DSM accept?
// Run INSIDE the container (it has network access to DSM):
//   read -rp "DSM user: " U; read -rsp "Password: " P; echo
//   sudo docker exec -i -e U="$U" -e P="$P" synology-file-manager node --input-type=module - < scripts/dsm-probe.mjs
// Prints only success flags and DSM error codes. Never prints the sid or password.
const base = process.env.DSM_URL.replace(/\/+$/, "") + "/webapi/entry.cgi";
const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined));
const show = async (label, res) => {
  const t = await res.text();
  let j;
  try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 80) }; }
  console.log(label.padEnd(44), j.success ? "OK" : `error ${j.error?.code ?? JSON.stringify(j).slice(0, 80)}`);
  return j;
};

for (const token of [false, true]) {
  console.log(`\n--- login with enable_syno_token=${token ? "yes" : "no"} ---`);
  const lr = await fetch(base, { method: "POST", body: form({ api: "SYNO.API.Auth", version: "6", method: "login", account: process.env.U, passwd: process.env.P, session: "FileStation", format: "sid", enable_syno_token: token ? "yes" : undefined }) });
  const l = await show("login", lr);
  if (!l.success) continue;
  const sid = l.data.sid;
  const tok = l.data.synotoken;
  console.log("synotoken returned:".padEnd(44), Boolean(tok));
  const ls = { api: "SYNO.FileStation.List", version: "2", method: "list_share" };
  await show("POST body _sid", await fetch(base, { method: "POST", body: form({ ...ls, _sid: sid }) }));
  if (tok) await show("POST body _sid + SynoToken", await fetch(base, { method: "POST", body: form({ ...ls, _sid: sid, SynoToken: tok }) }));
  if (tok) await show("POST body _sid + X-SYNO-TOKEN header", await fetch(base, { method: "POST", headers: { "X-SYNO-TOKEN": tok }, body: form({ ...ls, _sid: sid }) }));
  await show("GET query _sid", await fetch(`${base}?${form({ ...ls, _sid: sid })}`));
  if (tok) await show("GET query _sid + SynoToken", await fetch(`${base}?${form({ ...ls, _sid: sid, SynoToken: tok })}`));
  await show("POST body, cookie id=sid", await fetch(base, { method: "POST", headers: { cookie: `id=${sid}`, ...(tok ? { "X-SYNO-TOKEN": tok } : {}) }, body: form(ls) }));
  await show("logout", await fetch(base, { method: "POST", body: form({ api: "SYNO.API.Auth", version: "6", method: "logout", session: "FileStation", _sid: sid }) }));
}
