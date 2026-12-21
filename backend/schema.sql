-- DObet - esquema PostgreSQL (idempotente: se puede ejecutar varias veces)

create table if not exists groups (
  id             serial primary key,
  name           text not null unique,
  manager        text,
  phone          text,
  commission_pct numeric(5,2)  not null default 15,
  -- Pagos por cada peso apostado (ajustar a las reglas reales del consorcio)
  pay_q1         numeric(12,2) not null default 60,     -- quiniela 1er premio
  pay_q2         numeric(12,2) not null default 8,      -- quiniela 2do premio
  pay_q3         numeric(12,2) not null default 4,      -- quiniela 3er premio
  pay_pale       numeric(12,2) not null default 1000,   -- palé con el 1er premio (1ro-2do / 1ro-3ro)
  pay_pale23     numeric(12,2) not null default 100,    -- palé 2do-3ro
  pay_tripleta   numeric(12,2) not null default 10000,  -- tripleta: 3 aciertos
  pay_tripleta2  numeric(12,2) not null default 10,     -- tripleta: 2 aciertos
  void_minutes   int           not null default 25,     -- minutos para anular un ticket
  pay_days       int           not null default 30,     -- días para cobrar un ticket ganador
  pay_scope      text          not null default 'group' check (pay_scope in ('banca','group')),
  active         boolean       not null default true,
  created_at     timestamptz   not null default now()
);

create table if not exists routes (
  id       serial primary key,
  name     text not null,
  group_id int  not null references groups(id) on delete cascade,
  days     text not null default 'Lun-Dom',
  unique (group_id, name)
);

create table if not exists bancas (
  id          serial primary key,
  code        text not null unique,
  name        text not null,
  group_id    int  not null references groups(id),
  route_id    int  references routes(id) on delete set null,
  daily_limit numeric(14,2) not null default 0,   -- 0 = sin límite
  max_play    numeric(14,2) not null default 0,   -- monto máximo por jugada, 0 = sin límite
  header1     text,
  header2     text,
  address     text,
  phone       text,
  footer      text,
  config      jsonb not null default '{}'::jsonb, -- resto de la configuración de la banca
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table if not exists terminals (
  id              serial primary key,
  banca_id        int  not null references bancas(id) on delete cascade,
  terminal_no     int  not null default 1,
  name            text not null,
  cashier         text not null unique,
  password_hash   text not null,
  pair_code       text unique,          -- código de validación de un solo uso (lo genera el admin)
  device_id       text,                 -- ID del dispositivo Android enlazado
  device_bound_at timestamptz,
  active          boolean not null default true,
  perms           jsonb not null default '{"void":true,"pay":true}'::jsonb,
  printer_type    text not null default 'bt58' check (printer_type in ('bt58','bt80','sunmi')),
  last_login      timestamptz,
  last_ping       timestamptz,
  failed_attempts int not null default 0,
  locked_until    timestamptz,
  created_at      timestamptz not null default now(),
  unique (banca_id, terminal_no)
);

create table if not exists lotteries (
  id         text primary key,
  name       text not null,
  close_time time not null,
  active     boolean not null default true,
  sort       int not null default 0
);

create table if not exists daily_results (
  business_date date not null,
  lottery_id    text not null references lotteries(id) on delete cascade,
  b1            char(2),
  b2            char(2),
  b3            char(2),
  updated_at    timestamptz not null default now(),
  primary key (business_date, lottery_id)
);

create sequence if not exists ticket_seq;

create table if not exists tickets (
  id            bigserial primary key,
  serial        text not null unique,
  business_date date not null,
  terminal_id   int  not null references terminals(id),
  banca_id      int  not null references bancas(id),
  total         numeric(14,2) not null,
  prize_total   numeric(14,2) not null default 0,
  status        text not null default 'valid' check (status in ('valid','void','paid')),
  created_at    timestamptz not null default now(),
  voided_at     timestamptz,
  paid_at       timestamptz,
  paid_terminal int references terminals(id),
  client_ref    text                 -- evita duplicar tickets si el teléfono reintenta la petición
);
create unique index if not exists tickets_client_ref on tickets (terminal_id, client_ref) where client_ref is not null;
create index if not exists tickets_date_banca on tickets (business_date, banca_id);
create index if not exists tickets_terminal_date on tickets (terminal_id, business_date);

create table if not exists ticket_plays (
  id         bigserial primary key,
  ticket_id  bigint not null references tickets(id) on delete cascade,
  lottery_id text   not null references lotteries(id),
  number     text   not null,
  play_type  text   not null check (play_type in ('quiniela','pale','tripleta')),
  amount     numeric(14,2) not null,
  prize      numeric(14,2) not null default 0,
  settled    boolean not null default false
);
create index if not exists plays_ticket on ticket_plays (ticket_id);
create index if not exists plays_lottery on ticket_plays (lottery_id);

create table if not exists collectors (
  id              serial primary key,
  name            text not null,
  phone           text,
  route_id        int references routes(id) on delete set null,
  username        text not null unique,
  pin_hash        text not null,
  active          boolean not null default true,
  failed_attempts int not null default 0,
  locked_until    timestamptz
);

create table if not exists collector_moves (
  id            bigserial primary key,
  business_date date not null,
  collector_id  int not null references collectors(id),
  banca_id      int references bancas(id),
  action        text not null check (action in ('cobro','entrega','gasto')),
  amount        numeric(14,2) not null check (amount > 0),
  note          text,
  status        text not null default 'approved' check (status in ('pending','approved','rejected')),
  created_at    timestamptz not null default now(),
  decided_by    text,
  decided_at    timestamptz
);
create index if not exists moves_date on collector_moves (business_date);

create table if not exists admin_users (
  id              serial primary key,
  username        text not null unique,
  password_hash   text not null,
  failed_attempts int not null default 0,
  locked_until    timestamptz
);

create table if not exists audit_log (
  id         bigserial primary key,
  actor      text not null,
  action     text not null,
  detail     jsonb,
  created_at timestamptz not null default now()
);

-- ---- Ampliaciones para el panel de administración (idempotentes) ----
alter table groups      add column if not exists config jsonb not null default '{}'::jsonb;
alter table terminals   add column if not exists config jsonb not null default '{}'::jsonb;
alter table routes      add column if not exists collector_name text;
alter table collectors  add column if not exists token text;
alter table collector_moves add column if not exists label text;

-- =====================================================================
-- MULTI-CONSORCIO (idempotente). Cada consorcio ve solo sus propios datos.
-- Los datos que ya existían quedan en el consorcio "principal" (id 1).
-- =====================================================================
create table if not exists consortiums (
  id             serial primary key,
  slug           text not null unique check (slug ~ '^[a-z0-9]{2,20}$'),
  name           text not null,
  cashier_prefix text not null default '',   -- se antepone al usuario de las terminales nuevas
  max_bancas     int  not null default 0,    -- 0 = sin límite
  active         boolean not null default true,
  created_at     timestamptz not null default now()
);
insert into consortiums (id, slug, name) values (1, 'principal', 'Consorcio Principal') on conflict (id) do nothing;
select setval(pg_get_serial_sequence('consortiums','id'), greatest((select max(id) from consortiums), 1));

alter table groups      add column if not exists consortium_id int references consortiums(id);
alter table bancas      add column if not exists consortium_id int references consortiums(id);
alter table collectors  add column if not exists consortium_id int references consortiums(id);
alter table admin_users add column if not exists consortium_id int references consortiums(id);
alter table admin_users add column if not exists is_super boolean not null default false;
alter table audit_log   add column if not exists consortium_id int references consortiums(id);
alter table daily_results add column if not exists consortium_id int references consortiums(id);

update groups      set consortium_id = 1 where consortium_id is null;
update bancas b    set consortium_id = g.consortium_id from groups g where g.id = b.group_id and b.consortium_id is null;
update collectors  set consortium_id = 1 where consortium_id is null;
update admin_users set consortium_id = 1 where consortium_id is null;
update daily_results set consortium_id = 1 where consortium_id is null;

alter table groups        alter column consortium_id set not null;
alter table bancas        alter column consortium_id set not null;
alter table collectors    alter column consortium_id set not null;
alter table admin_users   alter column consortium_id set not null;
alter table daily_results alter column consortium_id set not null;

-- Nombres de grupo y códigos de banca: únicos dentro de cada consorcio (no en todo el sistema)
alter table groups drop constraint if exists groups_name_key;
create unique index if not exists groups_consortium_name on groups (consortium_id, name);
alter table bancas drop constraint if exists bancas_code_key;
create unique index if not exists bancas_consortium_code on bancas (consortium_id, code);
create index if not exists collectors_consortium on collectors (consortium_id);

-- Resultados: cada consorcio digita su propia pizarra
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'daily_results_pkey'
              and array_length(conkey, 1) = 2) then
    alter table daily_results drop constraint daily_results_pkey;
    alter table daily_results add primary key (consortium_id, business_date, lottery_id);
  end if;
end $$;

-- =====================================================================
-- LOTERÍAS: formulario completo (siglas, horarios por día, cierre de emergencia…)
-- =====================================================================
alter table lotteries add column if not exists abbr             text not null default '';
alter table lotteries add column if not exists open_time        time not null default '00:00';
alter table lotteries add column if not exists max_close_time   time;
alter table lotteries add column if not exists product_unique   text check (product_unique in ('quiniela','pale','tripleta'));
alter table lotteries add column if not exists lottery_type     text not null default 'local' check (lottery_type in ('local','internacional'));
alter table lotteries add column if not exists allow_emergency  boolean not null default true;
alter table lotteries add column if not exists auto_prize       boolean not null default false;
-- 7 posiciones (0 = domingo … 6 = sábado): {"on": true, "close": "HH:MM", "draw": "HH:MM"}.
-- Vacío = juega todos los días y cierra a close_time.
alter table lotteries add column if not exists schedule         jsonb not null default '[]';
-- Cierre de emergencia: solo para ese día; al día siguiente se abre sola.
alter table lotteries add column if not exists emergency_closed_on date;

-- Hora de cierre de HOY según el horario por día
create or replace function lottery_close_today(l lotteries, tz text) returns time
language sql stable as $$
  select coalesce((l.schedule -> extract(dow from now() at time zone tz)::int ->> 'close')::time, l.close_time)
$$;

-- ¿Juega hoy?
create or replace function lottery_plays_today(l lotteries, tz text) returns boolean
language sql stable as $$
  select coalesce((l.schedule -> extract(dow from now() at time zone tz)::int ->> 'on')::boolean, true)
$$;

-- ¿Se puede vender ahora mismo? (activa, juega hoy, sin cierre de emergencia, entre apertura y cierre)
create or replace function lottery_open_now(l lotteries, tz text) returns boolean
language sql stable as $$
  select l.active
     and lottery_plays_today(l, tz)
     and l.emergency_closed_on is distinct from (now() at time zone tz)::date
     and (now() at time zone tz)::time >= l.open_time
     and (now() at time zone tz)::time < lottery_close_today(l, tz)
$$;

-- =====================================================================
-- LÍMITES DE VENTA: registros (perfiles) que se asignan a consorcios y grupos.
-- Valor = monto máximo que una banca puede vender de UN MISMO número
-- (por lotería, día de la semana y tipo de jugada). Sin valor o 0 = sin límite.
-- =====================================================================
create table if not exists limit_profiles (
  id         serial primary key,
  name       text not null,
  comment    text not null default '',
  created_at timestamptz not null default now()
);
create unique index if not exists limit_profiles_name on limit_profiles (lower(name));

create table if not exists limit_values (
  profile_id int  not null references limit_profiles(id) on delete cascade,
  play_type  text not null check (play_type in ('quiniela','pale','super_pale','tripleta')),
  lottery_id text not null references lotteries(id) on delete cascade,
  dow        int  not null check (dow between 0 and 6),   -- 0 = domingo
  amount     numeric(12,2) not null check (amount >= 0),
  primary key (profile_id, play_type, lottery_id, dow)
);

-- Asignación: el grupo usa su propio registro; si no tiene, el del consorcio.
alter table consortiums add column if not exists limit_profile_id int references limit_profiles(id) on delete set null;
alter table groups      add column if not exists limit_profile_id int references limit_profiles(id) on delete set null;
-- Límite propio de una banca (tiene prioridad sobre el del grupo y el del consorcio)
alter table bancas add column if not exists limit_profile_id int references limit_profiles(id) on delete set null;

-- =====================================================================
-- COMISIONES: registros con el % por lotería y tipo de jugada.
-- =====================================================================
create table if not exists commission_profiles (
  id         serial primary key,
  name       text not null,
  comment    text not null default '',
  created_at timestamptz not null default now()
);
create unique index if not exists commission_profiles_name on commission_profiles (lower(name));
create table if not exists commission_values (
  profile_id int  not null references commission_profiles(id) on delete cascade,
  play_type  text not null check (play_type in ('quiniela','pale','super_pale','tripleta')),
  lottery_id text not null references lotteries(id) on delete cascade,
  pct        numeric(6,2) not null check (pct >= 0 and pct <= 100),
  primary key (profile_id, play_type, lottery_id)
);

-- =====================================================================
-- PAGOS: registros con cuánto se paga por cada peso, por lotería y tipo de jugada.
--   quiniela   v1 = 1er premio, v2 = 2do, v3 = 3er, v4 = dobles
--   pale       v1 = 1ra y 2da,  v2 = 1ra y 3ra, v3 = 2da y 3ra
--   super_pale v1 = pago
--   tripleta   v1 = 3 números,  v2 = 2 números
-- Si una lotería no tiene valores en el registro, se usan los pagos del grupo.
-- =====================================================================
create table if not exists payout_profiles (
  id                        serial primary key,
  name                      text not null,
  comment                   text not null default '',
  commission_profile_id     int references commission_profiles(id) on delete set null,
  sup_commission_profile_id int references commission_profiles(id) on delete set null,
  created_at                timestamptz not null default now()
);
create unique index if not exists payout_profiles_name on payout_profiles (lower(name));
create table if not exists payout_values (
  profile_id int  not null references payout_profiles(id) on delete cascade,
  play_type  text not null check (play_type in ('quiniela','pale','super_pale','tripleta')),
  lottery_id text not null references lotteries(id) on delete cascade,
  v1 numeric(12,2) not null default 0,
  v2 numeric(12,2) not null default 0,
  v3 numeric(12,2) not null default 0,
  v4 numeric(12,2) not null default 0,
  primary key (profile_id, play_type, lottery_id)
);

-- Asignación (la banca manda sobre el grupo)
alter table groups add column if not exists commission_profile_id int references commission_profiles(id) on delete set null;
alter table groups add column if not exists payout_profile_id     int references payout_profiles(id) on delete set null;
alter table bancas add column if not exists commission_profile_id int references commission_profiles(id) on delete set null;
alter table bancas add column if not exists payout_profile_id     int references payout_profiles(id) on delete set null;

-- =====================================================================
-- MONITOREAR BALANCE: riferos, cajas/bancos, empleados y transferencias.
-- =====================================================================
-- Vendedores y riferos son distintos, pero se cuadran igual que un custodio
alter table collectors add column if not exists kind text not null default 'custodio';
alter table collectors drop constraint if exists collectors_kind_check;
alter table collectors add constraint collectors_kind_check check (kind in ('custodio','vendedor','rifero'));

create table if not exists cash_accounts (
  id            serial primary key,
  consortium_id int  not null references consortiums(id),
  name          text not null,
  token         text,
  kind          text not null default 'caja' check (kind in ('caja','banco')),
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);
create index if not exists cash_accounts_consortium on cash_accounts (consortium_id);

create table if not exists employees (
  id            serial primary key,
  consortium_id int  not null references consortiums(id),
  name          text not null,
  code          text,
  department    text not null default 'General',
  salary        numeric(14,2) not null default 0 check (salary >= 0),
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);
create index if not exists employees_consortium on employees (consortium_id);

-- Movimiento de dinero entre banca, custodio/rifero, caja/banco y empleado
-- (cuadrar banca, cuadrar custodio, cuadrar caja, pagar empleado).
create table if not exists transfers (
  id            bigserial primary key,
  consortium_id int  not null references consortiums(id),
  business_date date not null,
  from_kind     text not null check (from_kind in ('banca','custodio','caja','empleado')),
  from_id       int  not null,
  to_kind       text not null check (to_kind in ('banca','custodio','caja','empleado')),
  to_id         int  not null,
  amount        numeric(14,2) not null check (amount > 0),
  note          text,
  created_by    text,
  created_at    timestamptz not null default now(),
  voided_at     timestamptz
);
create index if not exists transfers_from on transfers (consortium_id, from_kind, from_id, business_date);
create index if not exists transfers_to   on transfers (consortium_id, to_kind, to_id, business_date);

-- =====================================================================
-- REGISTRO DE RESPONSABLES: custodios/cobradores, cajas, bancos, vendedores y riferos.
-- =====================================================================
create table if not exists custodian_groups (
  id            serial primary key,
  consortium_id int  not null references consortiums(id),
  name          text not null,
  created_at    timestamptz not null default now()
);
create unique index if not exists custodian_groups_name on custodian_groups (consortium_id, lower(name));

alter table collectors add column if not exists cedula             text;
alter table collectors add column if not exists account            text;
alter table collectors add column if not exists balance_limit      numeric(14,2) not null default 0;
-- por defecto Sí para no bloquear a los cobradores que ya existen
alter table collectors add column if not exists allow_exceed       boolean not null default true;
alter table collectors add column if not exists validate_route     boolean not null default true;
alter table collectors add column if not exists custodian_group_id int references custodian_groups(id) on delete set null;
alter table collectors add column if not exists external_code      text;

alter table cash_accounts add column if not exists cedula             text;
alter table cash_accounts add column if not exists account            text;
alter table cash_accounts add column if not exists balance_limit      numeric(14,2) not null default 0;
alter table cash_accounts add column if not exists allow_exceed       boolean not null default false;
alter table cash_accounts add column if not exists validate_route     boolean not null default false;
alter table cash_accounts add column if not exists custodian_group_id int references custodian_groups(id) on delete set null;
alter table cash_accounts add column if not exists external_code      text;

-- =====================================================================
-- CUENTAS CONTABLES (catálogo de cuentas por consorcio)
-- =====================================================================
create table if not exists accounting_accounts (
  id            serial primary key,
  consortium_id int  not null references consortiums(id),
  code          text not null,
  name          text not null,
  type          text not null default 'activo' check (type in ('activo','pasivo','capital','ingreso','gasto')),
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (consortium_id, code)
);
-- =====================================================================
-- SUPERVISORES (encargados de grupos; ganan un % de la venta bruta del grupo)
-- =====================================================================
create table if not exists supervisors (
  id            serial primary key,
  consortium_id int  not null references consortiums(id),
  name          text not null,
  cedula        text,
  phone         text,
  pct           numeric(5,2) not null default 0 check (pct >= 0 and pct <= 100),
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);
alter table groups add column if not exists supervisor_id int references supervisors(id) on delete set null;
-- =====================================================================
-- RECARGAS (listas para conectar un proveedor; mientras tanto se registran
-- como "pendiente" y la oficina las marca como aplicadas)
-- =====================================================================
alter table consortiums add column if not exists recharges_enabled boolean not null default false;
alter table consortiums add column if not exists recharge_provider text not null default 'manual';
create table if not exists recharge_operators (
  id             serial primary key,
  consortium_id  int  not null references consortiums(id),
  name           text not null,
  commission_pct numeric(5,2) not null default 0 check (commission_pct >= 0 and commission_pct <= 100),
  min_amount     numeric(14,2) not null default 25,
  max_amount     numeric(14,2) not null default 5000,
  active         boolean not null default true,
  unique (consortium_id, name)
);
create table if not exists recharges (
  id             bigserial primary key,
  consortium_id  int  not null references consortiums(id),
  banca_id       int  not null references bancas(id),
  terminal_id    int  not null references terminals(id),
  operator_id    int  not null references recharge_operators(id),
  business_date  date not null,
  phone          text not null,
  amount         numeric(14,2) not null check (amount > 0),
  commission     numeric(14,2) not null default 0,
  status         text not null default 'pending' check (status in ('pending','done','failed','void')),
  provider       text not null default 'manual',
  provider_ref   text,
  note           text,
  client_ref     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz
);
create unique index if not exists recharges_client_ref on recharges (terminal_id, client_ref) where client_ref is not null;
create index if not exists recharges_date_banca on recharges (business_date, banca_id);
-- =====================================================================
-- PIZARRA AUTOMÁTICA: un programa lee los resultados en páginas públicas y,
-- si no puede, un agente de IA los busca. Todo queda "pendiente" hasta que
-- el administrador de cada consorcio lo aprueba.
-- =====================================================================
alter table lotteries add column if not exists source_name text;   -- nombre en enloteria.com
alter table lotteries add column if not exists source2     text;   -- segunda fuente, p. ej. 'loteka:Quiniela'
create table if not exists app_settings (
  key   text primary key,
  value jsonb not null default '{}'::jsonb
);
create table if not exists result_suggestions (
  id            bigserial primary key,
  business_date date not null,
  lottery_id    text not null references lotteries(id) on delete cascade,
  b1 char(2) not null, b2 char(2) not null, b3 char(2) not null,
  method        text not null check (method in ('programa','ia')),
  agree         boolean,                 -- true: 2 fuentes iguales; false: no coinciden; null: una sola fuente
  sources       text not null default '',
  source_url    text,
  note          text,
  created_at    timestamptz not null default now(),
  unique (business_date, lottery_id, method)
);
create table if not exists result_fetch_log (
  id            bigserial primary key,
  at            timestamptz not null default now(),
  business_date date not null,
  lottery_id    text references lotteries(id) on delete cascade,
  method        text not null,
  ok            boolean not null,
  message       text not null
);
create index if not exists result_fetch_log_day on result_fetch_log (business_date, lottery_id);
-- La API de EnLoteria es un tercer origen de sugerencias
alter table result_suggestions drop constraint if exists result_suggestions_method_check;
alter table result_suggestions add constraint result_suggestions_method_check check (method in ('programa','ia','api'));
-- WhatsApp: aviso de resultados al superadministrador, que los aprueba o rechaza con botones
alter table result_suggestions add column if not exists status     text not null default 'pending';
alter table result_suggestions add column if not exists wa_sent_at timestamptz;
alter table result_suggestions add column if not exists decided_by text;
-- Asistente de IA por WhatsApp: últimos mensajes de la conversación (solo para dar contexto)
create table if not exists assistant_messages (
  id      bigserial primary key,
  phone   text not null,
  role    text not null check (role in ('user','assistant')),
  content text not null,
  at      timestamptz not null default now()
);
create index if not exists assistant_messages_phone on assistant_messages (phone, at);
-- =====================================================================
-- APK: el teléfono genera su Código de Validación y la oficina lo autoriza
-- (así nadie pone ni quita terminales sin permiso).
-- =====================================================================
alter table terminals add column if not exists device_auth    text;          -- código autorizado por la oficina
alter table terminals add column if not exists device_auth_at timestamptz;
-- =====================================================================
-- MENÚ DEL POS: la banca registra Entregar Cuadre (cobro), Recibir Efectivo (entrega) y Gastos
-- al instante. Un gasto de la banca no lleva cobrador.
-- =====================================================================
alter table collector_moves alter column collector_id drop not null;
alter table collector_moves add column if not exists terminal_id int references terminals(id);
alter table collector_moves add column if not exists client_ref  text;
-- gasto de la banca: lo autoriza un mensajero con su token, pero no se le carga a él
alter table collector_moves add column if not exists authorized_by int references collectors(id);
create unique index if not exists collector_moves_client_ref on collector_moves (terminal_id, client_ref) where client_ref is not null;
create index if not exists collector_moves_banca on collector_moves (banca_id, business_date);

-- Avisos de la oficina a las bancas (banca_id nulo = a todas) y respuestas de las bancas
create table if not exists pos_messages (
  id            bigserial primary key,
  consortium_id int  not null references consortiums(id),
  banca_id      int  references bancas(id) on delete cascade,
  from_office   boolean not null,
  body          text not null,
  created_by    text,
  created_at    timestamptz not null default now(),
  read_at       timestamptz              -- respuestas: cuando la oficina la leyó
);
create index if not exists pos_messages_cid on pos_messages (consortium_id, created_at desc);
create table if not exists pos_message_reads (
  message_id  bigint not null references pos_messages(id) on delete cascade,
  banca_id    int    not null references bancas(id) on delete cascade,
  read_at     timestamptz not null default now(),
  primary key (message_id, banca_id)
);
-- =====================================================================
-- TICKET: número (desde 1000, uno solo para todo el consorcio) y serial
-- (6 números + 3 letras). Para pagar o anular hacen falta los dos; el QR los lleva.
-- La copia (reimpresión) no lleva el serial.
-- =====================================================================
alter table tickets add column if not exists ticket_no bigint;
alter table tickets add column if not exists pay_code  text;
create table if not exists ticket_counters (
  consortium_id int primary key references consortiums(id),
  last_no       bigint not null
);
create index if not exists tickets_ticket_no on tickets (ticket_no);
-- =====================================================================
-- DOBLE VERIFICACIÓN DEL SUPERADMIN: al entrar al panel, además de la clave,
-- un código de 6 números que llega por WhatsApp. Se activa solo después de
-- comprobar que el código llega. Emergencia: ADMIN_2FA=off en Render la apaga.
-- =====================================================================
alter table admin_users add column if not exists twofa_phone   text;
alter table admin_users add column if not exists twofa_enabled boolean not null default false;
create table if not exists admin_login_codes (
  id          uuid primary key,
  admin_id    int  not null references admin_users(id) on delete cascade,
  purpose     text not null check (purpose in ('login','setup')),
  code_hash   text not null,
  phone       text not null,
  attempts    int  not null default 0,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists admin_login_codes_admin on admin_login_codes (admin_id, created_at desc);

-- Seguridad: las sesiones del panel abiertas antes de esta hora ya no sirven (cambio o reinicio de clave)
alter table admin_users add column if not exists tokens_valid_after timestamptz;
-- =====================================================================
-- SUPER PALÉ: un palé (2 números) en DOS loterías. Gana si cada número sale en
-- PRIMERA en una de las dos loterías (sin importar el orden).
-- lottery_id = primera lotería, lottery2_id = segunda. Paga lo que diga Pagos → Super Palé.
-- =====================================================================
alter table ticket_plays add column if not exists lottery2_id text references lotteries(id);
do $$ begin
  alter table ticket_plays drop constraint if exists ticket_plays_play_type_check;
  alter table ticket_plays add constraint ticket_plays_play_type_check
    check (play_type in ('quiniela','pale','super_pale','tripleta'));
exception when others then null; end $$;
do $$ begin
  alter table ticket_plays add constraint ticket_plays_super_pale_check
    check ((play_type = 'super_pale') = (lottery2_id is not null));
exception when duplicate_object then null; end $$;
create index if not exists plays_lottery2 on ticket_plays (lottery2_id) where lottery2_id is not null;

-- Opciones del panel que el superadministrador le apaga a un consorcio (vacío = las ve todas)
alter table consortiums add column if not exists features_off text[] not null default '{}';

-- Auditoría de seguridad: al cambiar la clave de una terminal o el PIN de un cobrador,
-- las sesiones abiertas antes dejan de servir (igual que admin_users.tokens_valid_after).
alter table terminals add column if not exists tokens_valid_after timestamptz;
alter table collectors add column if not exists tokens_valid_after timestamptz;
-- Intentos fallidos del token de mensajero en la POS, guardados en la base de datos
alter table terminals add column if not exists token_fails int not null default 0;
alter table terminals add column if not exists token_fails_day date;
alter table terminals add column if not exists token_locked_until timestamptz;
