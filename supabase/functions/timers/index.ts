// Appelé toutes les 15 s : envoie une notification (avec sonnerie) à chaque minuteur terminé, puis la répète chaque minute pendant 5 min tant qu'il n'est pas arrêté.
// Nouvelles commandes en ligne : une notification chacune, et un e-mail de confirmation au client s'il a donné son adresse (secret RESEND_API_KEY, expéditeur commande@boulangerievivant.fr).
// Commandes clients du jour : une notification 30 min avant l'ouverture (mardi 15h30, mercredi à vendredi 11h30, samedi 9h30) s'il reste des commandes à mettre de côté.
// Alerte de commande au moulin (calculée par l'appli, rubrique ordA) : une notification à 8 h le jour du mail (une semaine avant la livraison du mardi), répétée chaque matin pendant 7 jours tant que la commande n'est pas copiée.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
webpush.setVapidDetails("https://vbedel-coder.github.io", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);

type Timer = { k: string; n: string; end: number; cnt?: number };
type OrdA = { at?: number; txt?: string };
type Order = { date?: string; name?: string; items?: Record<string, number>; done?: boolean };
// Heure d'envoi (heure de Paris) par jour : 30 min avant l'ouverture de la boutique
const CMD_AT: Record<number, number> = { 2: 15.5, 3: 11.5, 4: 11.5, 5: 11.5, 6: 9.5 };
const NAMES: Record<string, string> = { froment: "Froment", epeautre: "Petit épeautre", khorasan: "Khorasan", fss: "Froment, seigle & sarrasin", focaccia: "Focaccia", graine: "Graine",
  meteil: "Méteil aux noix", chataigne: "Châtaigne", seigle: "Tourte de seigle", riz: "Riz & sarrasin", mie: "Pain de mie", brioche: "Brioche", blesAnciens: "Blés anciens", rugbrod: "Rugbrød", canele: "Canelé", nordique: "Nordique" };
const paris = (ms: number) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, h: +p.hour + +p.minute / 60, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) }; };

// ---- E-mail de confirmation de commande (Resend) ----
const MAIL_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const MAIL_FROM = "Vivant <commande@boulangerievivant.fr>";
const AVANT: Record<string, string> = { "2026-12-24": "16 h", "2026-12-31": "16 h" };
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const nb = (q: number, d = 1) => q.toLocaleString("fr-FR", { maximumFractionDigits: d });
// Même écriture que la page de commande : pains en nombre (1,5 = un pain et demi), focaccia en grammes, canelés à la pièce
const qty = (k: string, q: number, p?: { step?: number; tiers?: unknown }) => {
  if (k === "focaccia" && p?.tiers) return Math.round(q * 1000) + " g";
  if (k === "focaccia") { const h = Math.round(q / (p?.step || 1.3)), w = Math.floor(h / 2); return (w || "") + (h % 2 ? "½" : "") + " plaque"; }
  return nb(q);
};
type WebOrder = { id: string; name: string; email: string; pickup: string; total: number; pay: string; paid: boolean; items: Record<string, number>; note: string };
async function mail(o: WebOrder, P: Record<string, { name?: string; step?: number; tiers?: unknown }>) {
  const day = new Date(o.pickup + "T12:00:00Z").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Paris" });
  const when = day + (AVANT[o.pickup] ? `, avant ${AVANT[o.pickup]}` : "");
  const lines = Object.entries(o.items ?? {}).filter(([, q]) => q > 0).map(([k, q]) => [P[k]?.name || NAMES[k] || k, qty(k, q, P[k])]);
  const eur = Number(o.total).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
  const reg = o.paid ? "Payé en ligne" : "À régler au retrait";
  const td = "padding:10px 0;border-bottom:1px solid #eee";
  const html = `<!doctype html><html lang="fr"><body style="margin:0;background:#fff;font-family:-apple-system,Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:480px;margin:0 auto;padding:32px 20px">
<div style="font-family:Georgia,serif;font-weight:700;font-size:28px;text-align:center;margin-bottom:28px">Vivant</div>
<h1 style="font-size:20px;margin:0 0 6px">Commande confirmée</h1>
<p style="margin:0 0 24px;color:#555">Bonjour ${esc(o.name)}, votre commande est bien enregistrée.</p>
<p style="margin:0 0 4px;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.04em">Retrait</p>
<p style="margin:0 0 24px;font-size:17px"><b>${esc(when[0].toUpperCase() + when.slice(1))}</b><br><span style="color:#555">34 rue Servan, Paris 11e</span>${o.note ? `<br><span style="color:#555">${esc(o.note)}</span>` : ""}</p>
<table style="width:100%;border-collapse:collapse;font-size:16px">${lines.map(([n, q]) => `<tr><td style="${td}">${esc(n)}</td><td style="${td};text-align:right;font-weight:600">${esc(q)}</td></tr>`).join("")}
<tr><td style="padding:12px 0"><b>Total</b><br><span style="font-size:13px;color:#888">${reg}</span></td><td style="padding:12px 0;text-align:right;font-weight:700">${eur}</td></tr></table>
<p style="margin:28px 0 0;font-size:13px;color:#888;text-align:center">Pour modifier votre commande, voyez-nous en boutique.<br><a href="https://boulangerievivant.fr/commande.html" style="color:#8F6F00">boulangerievivant.fr</a></p>
</div></body></html>`;
  const text = `Commande confirmée\n\nBonjour ${o.name}, votre commande est bien enregistrée.\n\nRetrait : ${when}\n34 rue Servan, Paris 11e${o.note ? "\n" + o.note : ""}\n\n${lines.map(([n, q]) => `${q} · ${n}`).join("\n")}\n\nTotal : ${eur} (${reg.toLowerCase()})\n\nPour modifier votre commande, voyez-nous en boutique.\nhttps://boulangerievivant.fr/commande.html`;
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + MAIL_KEY, "Content-Type": "application/json", "Idempotency-Key": "cmd-" + o.id },
      body: JSON.stringify({ from: MAIL_FROM, to: [o.email], subject: `Commande Vivant · ${day}`, html, text }) });
    if (!r.ok) console.error("resend", r.status, await r.text());
    return r.ok;
  } catch (e) { console.error("resend", e); return false; }
}

Deno.serve(async () => {
  const now = Date.now();
  const { data: rows, error } = await sb.from("state").select("id, timers:data->timers, ordA:data->ordA, orders:data->orders, names:data->params->names");
  if (error) return new Response(error.message, { status: 500 });
  let sent = 0;
  const send = async (uid: string, payload: Record<string, string>, ttl: number) => {
    const { data: subs } = await sb.from("push_subs").select("endpoint, sub").eq("user_id", uid);
    for (const s of subs ?? []) {
      try { await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: ttl, urgency: "high" }); sent++; }
      catch (e) { const c = (e as { statusCode?: number }).statusCode; if (c === 404 || c === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint); }
    }
  };
  const pz = paris(now);
  for (const row of rows ?? []) {
    // Commandes du jour à mettre de côté (envoyée une seule fois par jour, dans les 3 h qui suivent l'heure prévue)
    const at = CMD_AT[pz.wd];
    if (at !== undefined && pz.h >= at && pz.h < at + 3) {
      const todo = ((Array.isArray(row.orders) ? row.orders : []) as Order[]).filter((x) => x.date === pz.date && !x.done);
      if (todo.length) {
        const day = Date.UTC(+pz.date.slice(0, 4), +pz.date.slice(5, 7) - 1, +pz.date.slice(8, 10));
        const { data: ins } = await sb.from("push_sent").upsert({ user_id: row.id, k: "cmdjour", end_ms: day, n: 0 }, { onConflict: "user_id,k,end_ms,n", ignoreDuplicates: true }).select();
        if (ins?.length) {
          const tot: Record<string, number> = {};
          todo.forEach((x) => Object.entries(x.items ?? {}).forEach(([k, q]) => { if (q > 0) tot[k] = (tot[k] ?? 0) + q; }));
          const nm = (row.names ?? {}) as Record<string, string>;
          const list = Object.entries(tot).map(([k, q]) => `${String(Math.round(q * 10) / 10).replace(".", ",")}${k === "focaccia" ? " kg" : ""} ${nm[k] || NAMES[k] || k}`).join(", ");
          await send(row.id, { title: `${todo.length} commande${todo.length > 1 ? "s" : ""} à mettre de côté`, body: list, tag: "cmdjour", url: "./?cmd=" + pz.date }, 10800);
        }
      }
    }
    const o = (row.ordA ?? {}) as OrdA;
    if (typeof o.at === "number" && now >= o.at && now < o.at + 7 * 86400000) {
      const n = Math.floor((now - o.at) / 86400000);
      const { data: ins } = await sb.from("push_sent").upsert({ user_id: row.id, k: "moulin", end_ms: o.at, n }, { onConflict: "user_id,k,end_ms,n", ignoreDuplicates: true }).select();
      if (ins?.length) await send(row.id, { title: "Commande au moulin", body: o.txt || "Commande de farines à passer", tag: "moulin", url: "./?stock" }, 43200);
    }
    const timers: Timer[] = Array.isArray(row.timers) ? row.timers : [];
    for (const t of timers) {
      const late = now - t.end;
      if (!(late >= 0 && late < 6 * 60000)) continue;
      const n = Math.floor(late / 60000);
      const { data: ins } = await sb.from("push_sent").upsert({ user_id: row.id, k: t.k, end_ms: t.end, n }, { onConflict: "user_id,k,end_ms,n", ignoreDuplicates: true }).select();
      if (!ins?.length) continue;
      await send(row.id, { title: t.n, body: n ? "Minuteur terminé depuis " + n + " min" : "Minuteur terminé", tag: "tm-" + t.k }, 300);
    }
  }
  // Nouvel appareil abonné : une notification de bienvenue, une seule fois, pour vérifier que tout marche
  const { data: fresh } = await sb.from("push_subs").select("endpoint, user_id, sub, created_at").gt("created_at", new Date(now - 10 * 60000).toISOString());
  for (const s of fresh ?? []) {
    const { data: ins } = await sb.from("push_sent").upsert({ user_id: s.user_id, k: "bienvenue", end_ms: Date.parse(s.created_at), n: 0 }, { onConflict: "user_id,k,end_ms,n", ignoreDuplicates: true }).select();
    if (!ins?.length) continue;
    try { await webpush.sendNotification(s.sub, JSON.stringify({ title: "Notifications activées", body: "Vous serez prévenu à chaque nouvelle commande en ligne.", tag: "bienvenue" }), { TTL: 3600, urgency: "high" }); sent++; } catch (_) { /* appareil refusé : rien */ }
  }
  // Commandes en ligne (click and collect) : une notification par nouvelle commande, qui ouvre les commandes du jour de retrait
  const { data: news } = await sb.from("web_orders").select("id, name, pickup, total, pay, paid, items, note").eq("notified", false);
  if (news?.length) {
    const { data: owner } = await sb.rpc("vivant_owner");
    for (const o of news) {
      const { data: upd } = await sb.from("web_orders").update({ notified: true }).eq("id", o.id).eq("notified", false).select("id");
      if (!upd?.length || !owner) continue;
      const day = new Date(o.pickup + "T12:00:00Z").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Paris" });
      const list = Object.entries((o.items ?? {}) as Record<string, number>).filter(([, q]) => q > 0).map(([k, q]) => `${String(q).replace(".", ",")}${k === "focaccia" ? " kg" : ""} ${k === "canele" ? (q > 1 ? "canelés" : "canelé") : NAMES[k] || k}`).join(", ");
      const eur = Number(o.total).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
      await send(owner as string, { title: "Nouvelle commande", body: `${o.name} · ${day} · ${eur}${o.paid ? " payée" : ""}${list ? "\n" + list : ""}${o.note ? "\n" + o.note : ""}`, tag: "cmd-" + o.id, url: "./?cmd=" + o.pickup }, 86400);
    }
  }
  // E-mail de confirmation au client : une seule tentative d'envoi réussie, réessayée pendant 30 min en cas d'échec
  if (MAIL_KEY) {
    const { data: mails } = await sb.from("web_orders").select("id, name, email, pickup, total, pay, paid, items, note").eq("mailed", false).neq("email", "").gt("created_at", new Date(now - 30 * 60000).toISOString());
    if (mails?.length) {
      const { data: s } = await sb.from("shop").select("data").eq("id", 1).maybeSingle();
      const P = (s?.data?.products ?? {}) as Record<string, { name?: string; step?: number; tiers?: unknown }>;
      for (const o of mails) {
        const { data: upd } = await sb.from("web_orders").update({ mailed: true }).eq("id", o.id).eq("mailed", false).select("id");
        if (!upd?.length) continue;
        if (!(await mail(o, P))) await sb.from("web_orders").update({ mailed: false }).eq("id", o.id);
      }
    }
  }
  await sb.from("push_sent").delete().lt("at", new Date(now - 8 * 86400000).toISOString());
  return new Response(JSON.stringify({ sent }), { headers: { "Content-Type": "application/json" } });
});
