-- Base de Vivant (relançable sans risque : chaque étape vérifie ce qui existe déjà). __REF__ est remplacé au déploiement.
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Toutes les données de l'appli : un document par compte, comme dans l'appli Claude
create table if not exists public.state(id uuid primary key references auth.users on delete cascade, data jsonb not null, updated_at timestamptz not null default now());
alter table public.state enable row level security;
drop policy if exists own on public.state;
create policy own on public.state for all to authenticated using (auth.uid()=id) with check (auth.uid()=id);

-- Appareils qui reçoivent les notifications de fin de minuteur
create table if not exists public.push_subs(endpoint text primary key, user_id uuid not null references auth.users on delete cascade, sub jsonb not null, created_at timestamptz not null default now());
alter table public.push_subs enable row level security;
drop policy if exists own on public.push_subs;
create policy own on public.push_subs for all to authenticated using (auth.uid()=user_id) with check (auth.uid()=user_id);

-- Notifications déjà envoyées (lu et écrit par le serveur seulement)
create table if not exists public.push_sent(user_id uuid not null, k text not null, end_ms bigint not null, n int not null, at timestamptz not null default now(), primary key(user_id,k,end_ms,n));
alter table public.push_sent enable row level security;

-- Réglages publics (clé publique des notifications)
create table if not exists public.config(k text primary key, v text not null);
alter table public.config enable row level security;
drop policy if exists pub on public.config;
create policy pub on public.config for select to anon, authenticated using (true);

-- Mises à jour en direct entre téléphone et iPad
do $$ begin alter publication supabase_realtime add table public.state; exception when duplicate_object then null; end $$;

-- Vérification des minuteurs toutes les 15 secondes
select cron.unschedule(jobid) from cron.job where jobname='vivant-timers';
select cron.schedule('vivant-timers','15 seconds',$job$ select net.http_post(url:='https://__REF__.supabase.co/functions/v1/timers',body:='{}'::jsonb,headers:='{"Content-Type":"application/json"}'::jsonb) $job$);

-- ---- Click and collect ----
-- Le compte de Vincent (le premier créé) : seul à pouvoir publier la carte et lire les commandes
create or replace function public.vivant_owner() returns uuid language sql stable security definer set search_path=public as $$ select id from auth.users order by created_at limit 1 $$;

revoke all on function public.vivant_owner() from public, anon;
grant execute on function public.vivant_owner() to authenticated, service_role;

-- Carte publiée par l'appli : ouverture, jours de retrait (heure limite de chaque produit), produits et prix (lecture publique)
create table if not exists public.shop(id int primary key default 1 check (id=1), data jsonb not null, updated_at timestamptz not null default now());
alter table public.shop enable row level security;
drop policy if exists pub on public.shop;
create policy pub on public.shop for select to anon, authenticated using (true);
drop policy if exists own on public.shop;
create policy own on public.shop for all to authenticated using (auth.uid()=public.vivant_owner()) with check (auth.uid()=public.vivant_owner());

-- Commandes passées sur la page publique (créées seulement par place_order, lues et modifiées par Vincent)
create table if not exists public.web_orders(id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(),
  pickup date not null, name text not null, phone text not null, note text not null default '', items jsonb not null, total numeric(8,2) not null,
  pay text not null default 'place', paid boolean not null default false, imported boolean not null default false, notified boolean not null default false);
alter table public.web_orders enable row level security;
drop policy if exists own on public.web_orders;
create policy own on public.web_orders for all to authenticated using (auth.uid()=public.vivant_owner()) with check (auth.uid()=public.vivant_owner());
do $$ begin alter publication supabase_realtime add table public.web_orders; exception when duplicate_object then null; end $$;
-- Paiement en ligne : lien de paiement Qonto de la commande (créé par la fonction pay), vérifié chaque minute
alter table public.web_orders add column if not exists link_id text;
alter table public.web_orders add column if not exists link_url text;
-- E-mail du client : confirmation de commande envoyée par la fonction timers (mailed = déjà traité)
alter table public.web_orders add column if not exists email text not null default '';
alter table public.web_orders add column if not exists mailed boolean not null default false;
select cron.unschedule(jobid) from cron.job where jobname='vivant-pay';
select cron.schedule('vivant-pay','* * * * *',$job$ select net.http_post(url:='https://__REF__.supabase.co/functions/v1/pay',body:='{"sync":true}'::jsonb,headers:='{"Content-Type":"application/json"}'::jsonb) $job$);

-- Prise de commande : tout est vérifié ici avec la carte (ouverture, heure limite, produits du jour, prix), le total est recalculé
create or replace function public.place_order(p_pickup date, p_name text, p_phone text, p_note text, p_items jsonb, p_pay text, p_email text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare s jsonb; d jsonb; k text; tk text; q numeric; pr jsonb; tot numeric:=0; clean jsonb:='{}'; n int:=0; oid uuid;
begin
  select data into s from shop where id=1;
  if s is null or not coalesce((s->>'open')::boolean,false) then raise exception 'ferme'; end if;
  d:=s->'days'->(p_pickup::text);
  if d is null then raise exception 'jour'; end if;
  if p_pay not in ('place','qonto') or (p_pay='qonto' and not coalesce((s->>'qonto')::boolean,false)) then raise exception 'paiement'; end if;
  p_name:=left(btrim(coalesce(p_name,'')),60); p_phone:=left(btrim(coalesce(p_phone,'')),20); p_note:=left(btrim(coalesce(p_note,'')),200);
  if length(p_name)<2 or length(regexp_replace(p_phone,'[^0-9]','','g'))<9 then raise exception 'contact'; end if;
  p_email:=lower(left(btrim(coalesce(p_email,'')),120));
  if p_email<>'' and p_email !~ '^[^@\s]+@[^@\s]+\.[a-z]{2,}$' then raise exception 'email'; end if;
  for k,q in select key,(value#>>'{}')::numeric from jsonb_each(coalesce(p_items,'{}')) loop
    if q is null or q<=0 then continue; end if;
    pr:=s->'products'->k;
    if pr is null or d->'items'->>k is null then raise exception 'produit'; end if;
    if now() > (d->'items'->>k)::timestamptz then raise exception 'tard'; end if;
    if pr ? 'tiers' then
      -- Prix par lots (canelés) : seules les quantités de la grille, certains lots à commander au plus tard la veille à 19 h
      -- Clé de la grille : entier pour les canelés (« 6 »), décimale pour la focaccia en kg (« 0.2 »)
      tk:=case when q=round(q) then q::int::text else trim(trailing '0' from q::text) end;
      if pr->'tiers'->>tk is null then raise exception 'quantite'; end if;
      if q=round(q) and coalesce(pr->'early','[]'::jsonb) @> to_jsonb(q::int) and now() >= (((p_pickup - 1)::timestamp + time '19:00') at time zone 'Europe/Paris') then raise exception 'veille'; end if;
      clean:=clean||jsonb_build_object(k,q); tot:=tot+(pr->'tiers'->>tk)::numeric; n:=n+1;
    else
      if q>(pr->>'max')::numeric or abs(q/(pr->>'step')::numeric-round(q/(pr->>'step')::numeric))>0.001 then raise exception 'quantite'; end if;
      clean:=clean||jsonb_build_object(k,q); tot:=tot+q/(pr->>'step')::numeric*(pr->>'price')::numeric; n:=n+1;
    end if;
  end loop;
  if n=0 then raise exception 'vide'; end if;
  -- Pas plus de 3 commandes par téléphone et par jour de retrait
  if (select count(*) from web_orders where pickup=p_pickup and regexp_replace(phone,'[^0-9]','','g')=regexp_replace(p_phone,'[^0-9]','','g'))>=3 then raise exception 'limite'; end if;
  insert into web_orders(pickup,name,phone,note,items,total,pay,email) values(p_pickup,p_name,p_phone,p_note,clean,round(tot,2),p_pay,p_email) returning id into oid;
  return jsonb_build_object('id',oid,'total',round(tot,2));
end $$;
revoke all on function public.place_order(date,text,text,text,jsonb,text,text) from public;
-- Ancienne signature (pages encore en cache, sans e-mail) : même prise de commande
create or replace function public.place_order(p_pickup date, p_name text, p_phone text, p_note text, p_items jsonb, p_pay text default 'place')
returns jsonb language sql security definer set search_path=public as $$ select public.place_order(p_pickup,p_name,p_phone,p_note,p_items,p_pay,''::text) $$;
revoke all on function public.place_order(date,text,text,text,jsonb,text) from public;
-- Grilles du site publiées d'avance (20/12/2026), sans attendre l'ouverture de l'appli ; l'appli republie les mêmes valeurs ensuite.
update public.shop set data=jsonb_set(data,'{products,canele}',(data->'products'->'canele')||'{"price":1.5,"step":1,"max":48,"label":"6 = 8 € · 12 = 15 € · 24 = 28 € · 48 = 52 €","tiers":{"1":1.5,"6":8,"12":15,"24":28,"48":52},"early":[24,48]}'::jsonb)
  where id=1 and data->'products' ? 'canele' and not (data->'products'->'canele' ? 'tiers');
update public.shop set data=jsonb_set(data,'{products,focaccia}',(data->'products'->'focaccia')||'{"price":2.5,"step":0.2,"max":0.8,"label":"200 g · 400 g · 800 g","tiers":{"0.2":2.5,"0.4":5,"0.8":10},"perKg":12}'::jsonb)
  where id=1 and data->'products' ? 'focaccia' and not (data->'products'->'focaccia' ? 'tiers');
update public.shop set data=jsonb_set(data,'{products,epeautre,price}','6.3'::jsonb) where id=1 and (data->'products'->'epeautre'->>'price')::numeric=6;
update public.shop set data=jsonb_set(data,'{products,focaccia,perKg}','12'::jsonb) where id=1 and (data->'products'->'focaccia'->>'perKg')::numeric=12.5;
update public.shop set data=jsonb_set(data,'{products,focaccia}',(data->'products'->'focaccia')||'{"max":3.2,"label":"200 g · 400 g · 800 g · 1,6 kg · 3,2 kg","tiers":{"0.2":2.5,"0.4":5,"0.8":10,"1.6":20,"3.2":40}}'::jsonb)
  where id=1 and data->'products'->'focaccia' ? 'tiers' and not (data->'products'->'focaccia'->'tiers' ? '3.2');
update public.shop set data=jsonb_set(data,'{products,brioche}',(data->'products'->'brioche')||jsonb_build_object('price',(data->'products'->'brioche'->>'price')::numeric/2,'step',0.5,'max',10))
  where id=1 and (data->'products'->'brioche'->>'step')::numeric=1;

grant execute on function public.place_order(date,text,text,text,jsonb,text) to anon, authenticated;
grant execute on function public.place_order(date,text,text,text,jsonb,text,text) to anon, authenticated;

-- ---- Relevé des livraisons pro pour la facture mensuelle (tâche automatique Claude) ----
-- Lecture seule, protégée par un jeton dont seule l'empreinte SHA-256 est ici ; le jeton est gardé dans la tâche automatique.
create or replace function public.releve_pro(p_token text) returns jsonb language sql stable security definer set search_path=public as $$
  select case when encode(sha256(convert_to(coalesce(p_token,''),'UTF8')),'hex')='931f95d7eb20415837b1133feab767c496eff1ac3cfb852eb908eba7a79e4edb' then
    (select jsonb_build_object('deliv',coalesce(s.data->'deliv','{}'::jsonb),'clients',coalesce(s.data->'clients','[]'::jsonb),'w',coalesce(s.data->'params'->'w','{}'::jsonb),
      'closed',coalesce((select jsonb_agg(k) from jsonb_each(coalesce(s.data->'ca','{}'::jsonb)) e(k,v) where (v->>'closed')::boolean),'[]'::jsonb),'updated_at',s.updated_at)
     from public.state s where s.id=public.vivant_owner())
  else null end
$$;
revoke all on function public.releve_pro(text) from public;
grant execute on function public.releve_pro(text) to anon, authenticated, service_role;

-- ---- Lecture de toutes les données de l'appli par Claude (fils du projet Vivant) ----
-- Lecture seule, même jeton que releve_pro (seule l'empreinte est ici) ; renvoie le document de Vincent tel quel.
create or replace function public.lecture_vivant(p_token text) returns jsonb language sql stable security definer set search_path=public as $$
  select case when encode(sha256(convert_to(coalesce(p_token,''),'UTF8')),'hex')='931f95d7eb20415837b1133feab767c496eff1ac3cfb852eb908eba7a79e4edb' then
    (select jsonb_build_object('updated_at',s.updated_at,'data',s.data) from public.state s where s.id=public.vivant_owner())
  else null end
$$;
revoke all on function public.lecture_vivant(text) from public;
grant execute on function public.lecture_vivant(text) to anon, authenticated, service_role;

-- ---- Commandes clients dictées à Claude (« Commande Vivant ») ----
-- Ajoute une commande aux commandes de l'appli (rubrique orders) et la date comme modification la plus récente : l'appli la reprend en direct.
-- Appelée seulement par le workflow GitHub « Commande » (accès administrateur), jamais depuis une page.
create or replace function public.vivant_add_order(o jsonb) returns jsonb language plpgsql security definer set search_path=public as $$
declare ms bigint:=(extract(epoch from clock_timestamp())*1000)::bigint;
begin
  if coalesce(o->>'id','')='' or coalesce(o->>'date','') !~ '^\d{4}-\d{2}-\d{2}$' or jsonb_typeof(o->'items')<>'object' then raise exception 'commande incomplete'; end if;
  if exists(select 1 from state s, jsonb_array_elements(coalesce(s.data->'orders','[]'::jsonb)) e where s.id=vivant_owner() and e->>'id'=o->>'id') then return jsonb_build_object('ok',true,'deja',true); end if;
  update state set data=data||jsonb_build_object('orders',coalesce(data->'orders','[]'::jsonb)||jsonb_build_array(o),'ts',coalesce(data->'ts','{}'::jsonb)||jsonb_build_object('orders',ms),'updatedAt',ms),updated_at=now()
    where id=vivant_owner();
  if not found then raise exception 'compte introuvable'; end if;
  return jsonb_build_object('ok',true,'id',o->>'id');
end $$;
revoke all on function public.vivant_add_order(jsonb) from public, anon, authenticated;

-- ---- Accès de la comptable au CA jour par jour (page compta.html, lien privé) ----
-- Un seul lien à la fois ; la table ne garde que l'empreinte du jeton. Personne d'autre ne lit ni n'écrit cette table.
create table if not exists public.compta(id int primary key default 1 check (id=1), token text not null, created_at timestamptz not null default now());
alter table public.compta enable row level security;
drop policy if exists own on public.compta;
create policy own on public.compta for all to authenticated using (auth.uid()=public.vivant_owner()) with check (auth.uid()=public.vivant_owner());
-- Lien actuel de Ludivine (30/11/2026) : seule l'empreinte SHA-256 du jeton est ici ; changer cette empreinte coupe l'ancien lien.
insert into public.compta(id,token) values(1,'a16737d7935542438bd6237b30ecdae69e2a47fabe845513081df94acb6fc2e4') on conflict(id) do update set token=excluded.token, created_at=case when public.compta.token=excluded.token then public.compta.created_at else now() end;

-- Lecture seule pour le lien : seulement carte, espèces et jours fermés de la caisse (ni l'autre caisse, ni le Z, ni rien d'autre de l'appli)
create or replace function public.ca_compta(p_token text) returns jsonb language sql stable security definer set search_path=public as $$
  select case when length(coalesce(p_token,''))>=32 and exists(select 1 from public.compta c where c.id=1 and c.token=encode(sha256(convert_to(p_token,'UTF8')),'hex')) then
    (select jsonb_build_object('updated_at',s.updated_at,'tva',coalesce(s.data->'params'->'tva','0.055'::jsonb),
      'ca',coalesce((select jsonb_object_agg(k,jsonb_strip_nulls(jsonb_build_object('cb',v->'cb','esp',v->'esp','closed',v->'closed')))
        from jsonb_each(coalesce(s.data->'ca','{}'::jsonb)) e(k,v) where jsonb_typeof(v)='object' and k ~ '^\d{4}-\d{2}-\d{2}$'),'{}'::jsonb))
     from public.state s where s.id=public.vivant_owner())
  else null end
$$;
revoke all on function public.ca_compta(text) from public;
grant execute on function public.ca_compta(text) to anon, authenticated;

-- Fonction de passage unique de l'historique de caisse (24/11/2026), utilisée puis retirée
drop function if exists public.vivant_merge_ca(text,jsonb);

-- Heure limite de commande = ouverture de la boutique le jour du retrait (Vincent, 24/12/2026) : mar 16 h, mer-ven 12 h, sam 10 h, 24 et 31/12 10 h.
-- Recalcule les échéances déjà publiées par l'appli (idempotent ; l'appli publie la même règle depuis ccUntil).
update public.shop set data=jsonb_set(data,'{days}',(select coalesce(jsonb_object_agg(t.d,jsonb_set(t.v,'{items}',(select coalesce(jsonb_object_agg(k,to_jsonb(to_char(((t.d::date)::timestamp+make_interval(hours=>case when t.d in ('2026-12-24','2026-12-31') then 10 when extract(isodow from t.d::date)=2 then 16 when extract(isodow from t.d::date)=6 then 10 else 12 end)) at time zone 'Europe/Paris' at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS".000Z"'))),'{}'::jsonb) from jsonb_object_keys(t.v->'items') k))),'{}'::jsonb) from jsonb_each(data->'days') t(d,v))) where id=1 and jsonb_typeof(data->'days')='object';
