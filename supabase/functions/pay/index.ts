// Paiement en ligne des commandes (liens de paiement Qonto, encaissés par Mollie)
// { id } : crée (ou rend) le lien de paiement d'une commande « en ligne » et renvoie son adresse.
// { sync: true } : appelé chaque minute ; marque payées les commandes dont le lien est réglé (l'appli les reprend alors avec ✓).
// Clé : secret QONTO_API_KEY au format « identifiant:clé secrète » (Qonto › Paramètres › Intégrations).
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const KEY = Deno.env.get("QONTO_API_KEY") ?? "";
const API = "https://thirdparty.qonto.com/v2/payment_links";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Content-Type": "application/json" };
const out = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: CORS });
const qonto = (path: string, init: RequestInit = {}) => fetch(API + path, { ...init, headers: { Authorization: KEY, "Content-Type": "application/json", Accept: "application/json" } });
const money = (v: number) => (Math.round(v * 100) / 100).toFixed(2);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (!KEY) return out({ error: "off" }, 503);
  let body: { id?: string; sync?: boolean } = {};
  try { body = await req.json(); } catch { /* vide */ }

  if (body.sync) {
    const since = new Date(Date.now() - 7 * 864e5).toISOString();
    const { data } = await sb.from("web_orders").select("id, link_id").eq("pay", "qonto").eq("paid", false).not("link_id", "is", null).gte("created_at", since);
    let paid = 0;
    for (const o of data ?? []) {
      const r = await qonto("/" + o.link_id);
      if (!r.ok) continue;
      const l = (await r.json()).payment_link;
      if (l?.status === "paid") { await sb.from("web_orders").update({ paid: true, imported: false }).eq("id", o.id); paid++; }
    }
    return out({ checked: data?.length ?? 0, paid });
  }

  if (!body.id || !/^[0-9a-f-]{36}$/.test(body.id)) return out({ error: "id" }, 400);
  const { data: o } = await sb.from("web_orders").select("*").eq("id", body.id).maybeSingle();
  if (!o || o.pay !== "qonto") return out({ error: "commande" }, 404);
  if (o.paid) return out({ paid: true });
  if (o.link_url) return out({ url: o.link_url });
  if (Date.now() - Date.parse(o.created_at) > 2 * 864e5) return out({ error: "expire" }, 410);
  const { data: s } = await sb.from("shop").select("data").eq("id", 1).maybeSingle();
  const P = (s?.data?.products ?? {}) as Record<string, { name: string; price: number; step: number; label?: string }>;
  // Une ligne par produit : quantité en unités vendues (6 canelés, ½ plaque de focaccia…) au prix TTC de la carte, TVA 5,5 %
  const items = Object.entries(o.items as Record<string, number>).filter(([k]) => P[k]).map(([k, q]) => {
    const p = P[k];
    return { title: p.name + (p.label ? ` (${p.label})` : ""), type: "good", quantity: Math.round(q / p.step), measure_unit: "unit", unit_price: { value: money(p.price), currency: "EUR" }, vat_rate: "0.055" };
  });
  if (!items.length) return out({ error: "vide" }, 400);
  const r = await qonto("", { method: "POST", body: JSON.stringify({ payment_link: { reusable: false, potential_payment_methods: ["credit_card", "apple_pay"], items } }) });
  if (!r.ok) { console.error("qonto", r.status, await r.text()); return out({ error: "qonto" }, 502); }
  const l = (await r.json()).payment_link;
  await sb.from("web_orders").update({ link_id: l.id, link_url: l.url }).eq("id", o.id);
  return out({ url: l.url });
});
