import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};

function sanitizeArena(value: any) {
  const allowedThemes = ['classic', 'night', 'blue', 'sand', 'stadium'];
  const width = Number(value?.fieldWidth);
  const height = Number(value?.fieldHeight);
  return {
    theme: allowedThemes.includes(value?.theme) ? value.theme : 'classic',
    fieldWidth: Number.isFinite(width) && width >= 20 && width <= 200 ? width : 68,
    fieldHeight: Number.isFinite(height) && height >= 20 && height <= 200 ? height : 105,
  };
}

const DISCORD_PERMISSION_GUILD_ID = Deno.env.get('DISCORD_GUILD_ID') || '1384014347654926468';
const DISCORD_CHARACTER_EDITOR_ROLE_IDS = new Set([
  '1424085219811786893',
  '1424085327202619523',
]);
// Use the same configurable participant-role allow-list as verify-discord-role.
const DISCORD_RP_PARTICIPANT_ROLE_IDS = new Set([
  ...((Deno.env.get('DISCORD_ALLOWED_ROLE_IDS') ?? '').split(',').map((id) => id.trim()).filter(Boolean)),
  '1424088864917688521',
]);

function resolveDiscordUserId(user: any): string {
  // Only trust the provider-linked Discord identity. user_metadata is user-editable.
  const identity = user?.identities?.find((item: any) => item.provider === 'discord');
  const identityData = identity?.identity_data ?? {};
  const candidates = [
    identityData.sub, identityData.provider_id, identityData.user_id, identityData.id,
    identity?.provider_id, identity?.id,
  ];
  return String(candidates.find((value) => /^\d{17,20}$/.test(String(value ?? ''))) ?? '');
}

async function fetchDiscordMemberRoles(discordUserId: string): Promise<{ roles: string[]; error?: string; status?: number }> {
  const botToken = Deno.env.get('DISCORD_BOT_TOKEN');
  if (!botToken) return { roles: [], error: 'DISCORD_BOT_TOKEN is not configured in Supabase Edge Function secrets' };
  const guildId = Deno.env.get('DISCORD_GUILD_ID') || DISCORD_PERMISSION_GUILD_ID;
  try {
    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${discordUserId}`, {
      headers: { Authorization: `Bot ${botToken}` },
    });
    if (!response.ok) {
      const messages: Record<number, string> = {
        401: 'Discord rejected the bot token. Update DISCORD_BOT_TOKEN in Supabase secrets after resetting the bot token.',
        403: 'The bot cannot access this Discord server/member. Check that it is still in the server.',
        404: 'The signed-in Discord account is not a member of the configured server, or the server ID is incorrect.',
      };
      return { roles: [], status: response.status, error: messages[response.status] ?? `Discord API returned HTTP ${response.status}` };
    }
    const member = await response.json();
    return { roles: Array.isArray(member.roles) ? member.roles.map((role: unknown) => String(role)) : [] };
  } catch {
    return { roles: [], error: 'Could not reach the Discord API from the Supabase Edge Function' };
  }
}

async function hasConfiguredDiscordEditorRole(admin: ReturnType<typeof createClient>, userId: string) {
  const { data, error } = await admin.auth.admin.getUserById(userId);
  if (error || !data.user) return false;
  const discordUserId = resolveDiscordUserId(data.user);
  if (!discordUserId) return false;
  const result = await fetchDiscordMemberRoles(discordUserId);
  return result.roles.some((role) => DISCORD_CHARACTER_EDITOR_ROLE_IDS.has(role));
}
async function getDiscordMemberRoles(admin: ReturnType<typeof createClient>, userId: string): Promise<{ roles: string[]; error?: string; status?: number; discordIdFound: boolean }> {
  const { data, error } = await admin.auth.admin.getUserById(userId);
  if (error || !data.user) return { roles: [], error: 'Could not load the signed-in Supabase user', discordIdFound: false };
  const discordUserId = resolveDiscordUserId(data.user);
  if (!discordUserId) return { roles: [], error: 'Discord user ID is missing from the linked account identity. Sign out and sign in with Discord again.', discordIdFound: false };
  return { ...await fetchDiscordMemberRoles(discordUserId), discordIdFound: true };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors });
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function base64ToBytes(value: string) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}
async function encryptionKey() {
  const raw = Deno.env.get('MATCH_DATA_ENCRYPTION_KEY');
  if (!raw) throw new Error('MATCH_DATA_ENCRYPTION_KEY is not configured');
  const bytes = base64ToBytes(raw);
  if (bytes.length !== 32) throw new Error('MATCH_DATA_ENCRYPTION_KEY must be base64 for exactly 32 random bytes');
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function encryptJson(value: unknown) {
  const key = await encryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return { v: 1, alg: 'A256GCM', iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(encrypted)) };
}
async function decryptJson(value: {v:number;alg:string;iv:string;data:string}) {
  if (value?.v !== 1 || value?.alg !== 'A256GCM') throw new Error('Unsupported encrypted payload');
  const key = await encryptionKey();
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(value.iv) },
    key,
    base64ToBytes(value.data),
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const url = Deno.env.get('SUPABASE_URL');
  const anon = Deno.env.get('SUPABASE_ANON_KEY');
  const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !anon || !service) return json({ error: 'Server configuration is incomplete' }, 500);

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const authHeader = req.headers.get('Authorization');
  let userId: string | null = null;
  if (authHeader) {
    const authClient = createClient(url, anon, { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await authClient.auth.getUser();
    if (!error && data.user) userId = data.user.id;
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'Invalid JSON body' }, 400); }
  const action = body?.action;
  const indicatorId = typeof body?.indicatorId === 'string' ? body.indicatorId.trim() : '';
  if (action === 'list_official') {
    const { data: rows, error } = await admin.from('match_permissions').select('indicator_id,settings,updated_at');
    if (error) return json({ error: 'Could not load official matches' }, 500);
    const active = (rows ?? []).map((row: any) => ({ indicator_id: row.indicator_id, state: row.settings?.officialMatch }))
      .filter((row: any) => row.state?.active === true);
    const matches = await Promise.all(active.map(async (row: any) => {
      const { data: board } = await admin.from('match_boards').select('name').eq('indicator_id', row.indicator_id).maybeSingle();
      return { indicator_id: row.indicator_id, official_id: row.state.id, title: row.state.title ?? 'Официальный матч', name: board?.name ?? 'Матч', started_at: row.state.started_at ?? null };
    }));
    return json({ matches: matches.sort((a: any, b: any) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? '')) ) });
  }

  if (action === 'verify_character_registration') {
    if (!userId) return json({ isRegistered: false, isGM: false });
    const roleResult = await getDiscordMemberRoles(admin, userId);
    const isGM = roleResult.roles.some((role) => DISCORD_CHARACTER_EDITOR_ROLE_IDS.has(role));
    const { data: authData } = await admin.auth.admin.getUserById(userId);
    const discordUserId = resolveDiscordUserId(authData?.user);
    if (!discordUserId) return json({ isRegistered: isGM, isGM, characterFound: false, roleCheckConfigured: !!Deno.env.get('DISCORD_BOT_TOKEN'), roleCheckError: roleResult.error ?? null, discordHttpStatus: roleResult.status ?? null, discordIdFound: false });
    const { data: character, error: characterError } = await admin.from('characters')
      .select('id').eq('discord_id', discordUserId).maybeSingle();
    if (characterError) return json({ error: 'Could not verify registered character' }, 500);
    return json({ isRegistered: isGM || !!character, isGM, characterFound: !!character, roleCheckConfigured: !!Deno.env.get('DISCORD_BOT_TOKEN'), roleCheckError: roleResult.error ?? null, discordHttpStatus: roleResult.status ?? null, discordIdFound: true });
  }

  if (action === 'verify_gm_role') {
    if (!userId) return json({ isGM: false });
    return json({ isGM: await hasConfiguredDiscordEditorRole(admin, userId) });
  }

  // Global GM-only character directory. Character ownership is keyed by immutable Discord ID,
  // never by the mutable Discord username stored for display.
  if (action === 'list_registered_characters') {
    if (!userId || !(await hasConfiguredDiscordEditorRole(admin, userId))) {
      return json({ error: 'Only a Discord GM can view the registered character directory' }, 403);
    }
    const { data: characters, error } = await admin.from('characters')
      .select('id,discord_id,guild_id,name,character_name,shot_acc,shot_power,passing,weak_foot,dribble,control,header,tackle,steal,strength,jump,stamina,speed,game_read,vision,points_train,points_practice,position,ego_type,bonus_stat,weak_foot_stars,owner_id,gk_grip,gk_throw,gk_rush,gk_save,gk_reaction,created_at')
      .order('id', { ascending: false });
    if (error) return json({ error: 'Could not load registered characters' }, 500);

    const { data: teamLinks, error: teamError } = await admin.from('team_players').select('discord_id,team_id');
    if (teamError) return json({ error: 'Could not load character teams' }, 500);
    const { data: teams, error: teamsError } = await admin.from('teams').select('id,name');
    if (teamsError) return json({ error: 'Could not load team names' }, 500);
    const teamNames = new Map((teams ?? []).map((team: any) => [String(team.id), team.name]));
    const teamByDiscord = new Map((teamLinks ?? []).map((link: any) => [String(link.discord_id), teamNames.get(String(link.team_id)) ?? 'Без команды']));

    const ownerCache = new Map<string, Promise<string>>();
    const currentOwnerName = (guildId: string, discordId: string, fallback: string) => {
      const key = guildId + ':' + discordId;
      if (!ownerCache.has(key)) ownerCache.set(key, (async () => {
        const token = Deno.env.get('DISCORD_BOT_TOKEN');
        if (!token) return fallback;
        try {
          const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${discordId}`, {
            headers: { Authorization: `Bot ${token}` },
          });
          if (!response.ok) return fallback;
          const member = await response.json();
          return String(member?.user?.username || member?.nick || member?.user?.global_name || fallback);
        } catch { return fallback; }
      })());
      return ownerCache.get(key)!;
    };

    const [careerResult, costResult] = await Promise.all([
      admin.from('career_stats').select('discord_id,goals,assists,saves,pushkas,forward_of_season,midfielder_of_season,defender_of_season,golden_glove,league_cup,mvp_season,mvp_match,goals_outside_box,penalties_scored,image_url'),
      admin.from('player_costs').select('discord_id,cost'),
    ]);
    if (careerResult.error || costResult.error) return json({ error: 'Could not load character career data' }, 500);
    const careerByDiscord = new Map((careerResult.data ?? []).map((row: any) => [String(row.discord_id), row]));
    const costByDiscord = new Map((costResult.data ?? []).map((row: any) => [String(row.discord_id), row.cost]));
    const result = await Promise.all((characters ?? []).map(async (row: any) => ({
      ...row,
      owner_name: await currentOwnerName(String(row.guild_id), String(row.discord_id), String(row.name ?? 'Неизвестный пользователь')),
      team_name: teamByDiscord.get(String(row.discord_id)) ?? 'Без команды',
      career_stats: careerByDiscord.get(String(row.discord_id)) ?? null,
      market_cost: costByDiscord.get(String(row.discord_id)) ?? null,
    })));
    return json({ characters: result });
  }

  if (action === 'update_registered_character') {
    if (!userId || !(await hasConfiguredDiscordEditorRole(admin, userId))) {
      return json({ error: 'Only a Discord GM can edit registered characters' }, 403);
    }
    const characterId = Number(body?.characterId);
    const incoming = body?.character;
    if (!Number.isInteger(characterId) || characterId <= 0 || !incoming || typeof incoming !== 'object') {
      return json({ error: 'Invalid character update' }, 400);
    }
    const allowedText = ['character_name','position','ego_type','bonus_stat'] as const;
    const patch: Record<string, unknown> = {};
    for (const key of allowedText) {
      if (typeof incoming[key] === 'string') patch[key] = incoming[key].trim().slice(0, 120);
    }
    const allowedStats = ['shot_acc','shot_power','passing','weak_foot','dribble','control','header','tackle','steal','strength','jump','stamina','speed','game_read','vision','weak_foot_stars','gk_grip','gk_throw','gk_rush','gk_save','gk_reaction','points_train','points_practice'] as const;
    for (const key of allowedStats) {
      if (incoming[key] === undefined) continue;
      const value = Number(incoming[key]);
      const max = key === 'points_train' || key === 'points_practice' ? 100000 : 100;
      if (!Number.isInteger(value) || value < 0 || value > max) return json({ error: `Invalid value for ${key}` }, 400);
      patch[key] = value;
    }
    const careerIncoming = incoming.career_stats && typeof incoming.career_stats === 'object' ? incoming.career_stats : {};
    const careerKeys = ['goals','assists','saves','pushkas','forward_of_season','midfielder_of_season','defender_of_season','golden_glove','league_cup','mvp_season','mvp_match','goals_outside_box','penalties_scored'] as const;
    const careerPatch: Record<string, unknown> = {};
    for (const key of careerKeys) {
      if (careerIncoming[key] === undefined) continue;
      const value = Number(careerIncoming[key]);
      if (!Number.isInteger(value) || value < 0 || value > 100000) return json({ error: `Invalid career value for ${key}` }, 400);
      careerPatch[key] = value;
    }
    if (careerIncoming.image_url !== undefined) {
      if (typeof careerIncoming.image_url !== 'string' || careerIncoming.image_url.length > 2048) return json({ error: 'Invalid image URL' }, 400);
      const imageUrl = careerIncoming.image_url.trim();
      if (imageUrl && !/^https:\/\//i.test(imageUrl)) return json({ error: 'Image URL must use HTTPS' }, 400);
      careerPatch.image_url = imageUrl || null;
    }
    if (!Object.keys(patch).length && !Object.keys(careerPatch).length) return json({ error: 'No editable fields supplied' }, 400);
    let data: any = null;
    if (Object.keys(patch).length) {
      const result = await admin.from('characters').update(patch).eq('id', characterId)
        .select('id,discord_id,guild_id,name,character_name,shot_acc,shot_power,passing,weak_foot,dribble,control,header,tackle,steal,strength,jump,stamina,speed,game_read,vision,points_train,points_practice,position,ego_type,bonus_stat,weak_foot_stars,gk_grip,gk_throw,gk_rush,gk_save,gk_reaction')
        .maybeSingle();
      if (result.error) return json({ error: 'Could not update character' }, 500);
      data = result.data;
    } else {
      const result = await admin.from('characters').select('id,discord_id,guild_id,name,character_name,shot_acc,shot_power,passing,weak_foot,dribble,control,header,tackle,steal,strength,jump,stamina,speed,game_read,vision,points_train,points_practice,position,ego_type,bonus_stat,weak_foot_stars,gk_grip,gk_throw,gk_rush,gk_save,gk_reaction').eq('id', characterId).maybeSingle();
      if (result.error) return json({ error: 'Could not load character' }, 500);
      data = result.data;
    }
    if (!data) return json({ error: 'Character not found' }, 404);
    let careerStats: any = null;
    if (Object.keys(careerPatch).length) {
      const result = await admin.from('career_stats').upsert({ discord_id: data.discord_id, ...careerPatch }, { onConflict: 'discord_id' }).select('*').maybeSingle();
      if (result.error) return json({ error: 'Could not update career statistics' }, 500);
      careerStats = result.data;
    } else {
      const result = await admin.from('career_stats').select('*').eq('discord_id', data.discord_id).maybeSingle();
      if (result.error) return json({ error: 'Could not load career statistics' }, 500);
      careerStats = result.data;
    }
    return json({ ok: true, character: { ...data, career_stats: careerStats } });
  }

  if (!indicatorId || indicatorId.length > 128) return json({ error: 'indicatorId is required' }, 400);

  const { data: match, error: matchError } = await admin.from('match_boards')
    .select('indicator_id,owner_id,name').eq('indicator_id', indicatorId).maybeSingle();
  if (matchError) return json({ error: 'Database error' }, 500);

  // Public tactical boards are addressable by link before a registered match exists.
  // Reading a missing board must return an empty board, not a 404 that leaves the
  // client permanently waiting for its initial cloud load.
  if (action === 'read_public') {
    const { data, error } = await admin.from('match_public_boards').select('board')
      .eq('indicator_id', indicatorId).maybeSingle();
    if (error) return json({ error: 'Database error' }, 500);
    if (data?.board) return json({ board: { ...data.board, arena: sanitizeArena(data.board?.arena) }, registered: !!match });
    const { data: legacy } = await admin.from('match_boards').select('board').eq('indicator_id', indicatorId).maybeSingle();
    const old = legacy?.board;
    if (!old || !Array.isArray(old.players)) return json({ board: { players: [], ball: {x:50,y:62}, paths: [] }, registered: !!match });
    return json({ board: {
      players: old.players.map((p: any) => ({ id:p.id, name:p.name, number:p.number, team:p.team, x:p.x, y:p.y, role:p.role, dummy:p.dummy === true })),
      ball: old.ball ?? {x:50,y:62}, paths: Array.isArray(old.paths) ? old.paths : [], arena: sanitizeArena(old.arena),
    }, registered: !!match });
  }

  if (action === 'set_official') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    if (!match) return json({ error: 'Match not found' }, 404);
    const isGlobalGM = await hasConfiguredDiscordEditorRole(admin, userId);
    if (!isGlobalGM) return json({ error: 'Only users with a configured Discord GM role can manage official matches' }, 403);
    const active = body?.official === true;
    const { data: existing } = await admin.from('match_permissions').select('settings').eq('indicator_id', indicatorId).maybeSingle();
    const settings = { ...(existing?.settings ?? {}), officialMatch: active ? {
      active: true,
      id: crypto.randomUUID(),
      title: typeof body?.title === 'string' ? body.title.trim().slice(0, 120) : 'Официальный матч',
      started_at: new Date().toISOString(),
      started_by: userId,
    } : { active: false, ended_at: new Date().toISOString() } };
    const { error } = await admin.from('match_permissions').upsert({ indicator_id: indicatorId, settings, updated_at: new Date().toISOString() }, { onConflict: 'indicator_id' });
    if (error) return json({ error: 'Could not update official match status' }, 500);
    return json({ ok: true, officialMatch: settings.officialMatch });
  }

  if (action === 'get_training_state') {
    if (!match) return json({ error: 'Match not found' }, 404);
    const { data } = await admin.from('match_permissions').select('settings').eq('indicator_id', indicatorId).maybeSingle();
      const state = data?.settings?.trainingState ?? { score: [0, 0], half: 1, clock: '00:00', clockRunning: false, eventLog: [] };
    // Match state and its public event log are visible to everyone with the match link.
    // Only the creator/GM may write them (enforced in save_training_state).
    return json({ state: { score: Array.isArray(state.score) ? state.score : [0,0], half: state.half === 2 ? 2 : 1, clock: /^\\d{2,3}:\\d{2}$/.test(String(state.clock ?? '')) ? state.clock : '00:00', clockRunning: state.clockRunning === true, eventLog: Array.isArray(state.eventLog) ? state.eventLog.slice(0,100) : [] }, canSeeLog: true });
  }

  if (action === 'save_training_state') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    if (!match) return json({ error: 'Match not found' }, 404);
    const { data: participant } = await admin.from('match_participants').select('match_role').eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    if (match.owner_id !== userId && participant?.match_role !== 'gm') return json({ error: 'Only the board creator or a Discord GM can update training state' }, 403);
    const incoming = body?.state ?? {};
    const score = Array.isArray(incoming.score) && incoming.score.length === 2 ? incoming.score.map((v: any) => Math.max(0, Math.min(99, Math.floor(Number(v) || 0)))) : [0,0];
    const clock = /^\\d{2,3}:\\d{2}$/.test(String(incoming.clock ?? '')) ? String(incoming.clock) : '00:00';
    const eventLog = Array.isArray(incoming.eventLog) ? incoming.eventLog.slice(0,100).map((e: any) => ({ time: String(e?.time ?? '').slice(0,12), message: String(e?.message ?? '').slice(0,300) })) : [];
    const { data: existing } = await admin.from('match_permissions').select('settings').eq('indicator_id', indicatorId).maybeSingle();
    const settings = { ...(existing?.settings ?? {}), trainingState: { score, half: incoming.half === 2 ? 2 : 1, clock, clockRunning: incoming.clockRunning === true, eventLog } };
    const { error } = await admin.from('match_permissions').upsert({ indicator_id: indicatorId, settings, updated_at: new Date().toISOString() }, { onConflict: 'indicator_id' });
    return error ? json({ error: 'Could not save training state' }, 500) : json({ ok: true });
  }

  if (action === 'create_match') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    if (match) return json({ error: 'Match already exists' }, 409);
    const incoming = body?.board;
    if (!incoming || !Array.isArray(incoming.players) || !incoming.ball || !Array.isArray(incoming.paths)) return json({ error: 'Invalid board payload' }, 400);
    const safe = {
      players: incoming.players.map((p: any) => ({ id:p.id, name:p.name, number:p.number, team:p.team, x:p.x, y:p.y, role:p.role, dummy:p.dummy === true })),
      ball: incoming.ball,
      paths: incoming.paths,
      arena: sanitizeArena(incoming.arena),
    };
    const { error: createError } = await admin.from('match_boards').insert({
      indicator_id: indicatorId,
      name: typeof body.name === 'string' ? body.name.slice(0,120) : 'Матч',
      board: safe,
      owner_id: userId,
    });
    if (createError) return json({ error: 'Could not create match' }, 500);
    const { error: publicError } = await admin.from('match_public_boards').upsert({
      indicator_id: indicatorId, board: safe, updated_at: new Date().toISOString(),
    }, { onConflict: 'indicator_id' });
    if (publicError) return json({ error: 'Could not initialize public board' }, 500);
    const { error: participantError } = await admin.from('match_participants').upsert({
      indicator_id: indicatorId, user_id: userId, match_role: 'creator', team: null,
    }, { onConflict: 'indicator_id,user_id' });
    if (participantError) return json({ error: 'Match created but creator membership could not be initialized' }, 500);
    const { error: permissionsError } = await admin.from('match_permissions').upsert({
      indicator_id: indicatorId,
    }, { onConflict: 'indicator_id' });
    if (permissionsError) return json({ error: 'Match created but permissions could not be initialized' }, 500);
    return json({ ok: true, board: safe });
  }

  if (action === 'set_bookmark') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    if (!match) return json({ error: 'Match not found' }, 404);
    const bookmarked = body?.bookmarked === true;
    if (bookmarked) {
      const { error } = await admin.from('match_bookmarks').upsert({ indicator_id: indicatorId, user_id: userId }, { onConflict: 'indicator_id,user_id' });
      if (error) return json({ error: 'Could not bookmark this match' }, 500);
    } else {
      const { error } = await admin.from('match_bookmarks').delete().eq('indicator_id', indicatorId).eq('user_id', userId);
      if (error) return json({ error: 'Could not remove match bookmark' }, 500);
    }
    return json({ ok: true, bookmarked });
  }

  if (action === 'list_bookmarks') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    if (!match) return json({ error: 'Match not found' }, 404);
    const { data: mine, error: mineError } = await admin.from('match_bookmarks').select('user_id')
      .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    if (mineError) return json({ error: 'Could not load bookmark status' }, 500);
    const { data, error } = await admin.from('match_bookmarks').select('user_id,created_at')
      .eq('indicator_id', indicatorId).order('created_at');
    if (error) return json({ error: 'Could not load bookmarked users' }, 500);
    const users = await Promise.all((data ?? []).map(async (row: any) => {
      const { data: authData } = await admin.auth.admin.getUserById(row.user_id);
      const metadata = authData?.user?.user_metadata ?? {};
      return {
        user_id: row.user_id,
        display_name: metadata.full_name ?? metadata.name ?? metadata.user_name ?? metadata.preferred_username ?? row.user_id,
        avatar_url: metadata.avatar_url ?? metadata.picture ?? null,
        created_at: row.created_at,
      };
    }));
    return json({ bookmarked: !!mine, users });
  }

  if (action === 'get_match_access') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    if (!match) return json({ error: 'Match not found' }, 404);
    const isOwner = match.owner_id === userId;
    const { data: participant, error } = await admin.from('match_participants')
      .select('match_role,team').eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    if (error) return json({ error: 'Could not load match access' }, 500);
    const { data: legacyMember } = await admin.from('match_members').select('team')
      .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    return json({
      isOwner,
      role: isOwner ? 'creator' : (participant?.match_role ?? (legacyMember ? 'player' : 'spectator')),
      team: participant?.team ?? legacyMember?.team ?? null,
    });
  }

  if (action === 'sync_participant') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    if (!match) return json({ error: 'Match not found' }, 404);
    const { data: existing } = await admin.from('match_participants')
      .select('match_role,team').eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    const isGlobalGM = await hasConfiguredDiscordEditorRole(admin, userId);
    if (isGlobalGM) {
      await admin.from('match_participants').upsert({ indicator_id: indicatorId, user_id: userId, match_role: 'gm', team: null }, { onConflict: 'indicator_id,user_id' });
      await admin.from('match_members').delete().eq('indicator_id', indicatorId).eq('user_id', userId);
      return json({ role: 'gm', team: null, isOwner: match.owner_id === userId });
    }
    if (match.owner_id === userId) {
      await admin.from('match_participants').upsert({ indicator_id: indicatorId, user_id: userId, match_role: 'creator', team: null }, { onConflict: 'indicator_id,user_id' });
      return json({ role: 'creator', team: null, isOwner: true });
    }
    const { data: config } = await admin.from('match_permissions')
      .select('blue_discord_server_id,blue_discord_role_id,red_discord_server_id,red_discord_role_id')
      .eq('indicator_id', indicatorId).maybeSingle();
    const botToken = Deno.env.get('DISCORD_BOT_TOKEN');
    const { data: authData } = await admin.auth.admin.getUserById(userId);
    const identity = authData?.user?.identities?.find((item: any) => item.provider === 'discord');
    const identityData = (identity as any)?.identity_data ?? {};
    const metadata = authData?.user?.user_metadata ?? {};
    const discordUserId = String([
      identityData.sub, identityData.user_id, identityData.provider_id, identityData.id,
      metadata.sub, metadata.provider_id, metadata.user_id, metadata.discord_id,
    ].find((value) => /^\d{17,20}$/.test(String(value ?? ''))) ?? '');
    let detectedTeam: 'blue' | 'red' | null = null;
    if (botToken && discordUserId && config) {
      for (const teamName of ['blue', 'red'] as const) {
        const guildId = config[teamName === 'blue' ? 'blue_discord_server_id' : 'red_discord_server_id'];
        const roleId = config[teamName === 'blue' ? 'blue_discord_role_id' : 'red_discord_role_id'];
        if (!guildId || !roleId) continue;
        try {
          const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${discordUserId}`, {
            headers: { Authorization: `Bot ${botToken}` },
          });
          if (!response.ok) continue;
          const member = await response.json();
          if (Array.isArray(member.roles) && member.roles.includes(roleId)) {
            detectedTeam = teamName;
            break;
          }
        } catch { /* Treat unavailable Discord membership as spectator. */ }
      }
    }
    const role = detectedTeam ? 'player' : 'spectator';
    const { error: participantError } = await admin.from('match_participants').upsert({
      indicator_id: indicatorId, user_id: userId, match_role: role, team: detectedTeam,
    }, { onConflict: 'indicator_id,user_id' });
    if (participantError) return json({ error: 'Could not sync match participant' }, 500);
    if (detectedTeam) {
      const { error } = await admin.from('match_members').upsert({ indicator_id: indicatorId, user_id: userId, team: detectedTeam }, { onConflict: 'indicator_id,user_id' });
      if (error) return json({ error: 'Could not sync team membership' }, 500);
    } else {
      await admin.from('match_members').delete().eq('indicator_id', indicatorId).eq('user_id', userId);
    }
    return json({ role, team: detectedTeam });
  }

  if (!userId) return json({ error: 'Sign-in required' }, 401);
  if (!match) return json({ error: 'Match not found' }, 404);
  const isOwner = match.owner_id === userId;
  const { data: membership } = await admin.from('match_members').select('team')
    .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
  const { data: participant } = await admin.from('match_participants').select('match_role,team')
    .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
  const team = (isOwner || participant?.match_role === 'gm') ? 'gm' : (membership?.team ?? participant?.team);
  if (!team) return json({ error: 'You are not a participant in this match' }, 403);

  if (action === 'save_public') {
    if (team !== 'gm') return json({ error: 'Only the match creator or a GM can update the public board' }, 403);
    const board = body?.board;
    if (!board || !Array.isArray(board.players) || !board.ball || !Array.isArray(board.paths)) {
      return json({ error: 'Invalid board payload' }, 400);
    }
    const safe = {
      players: board.players.map((p: any) => ({ id:p.id, name:p.name, number:p.number, team:p.team, x:p.x, y:p.y, role:p.role, dummy:p.dummy === true })),
      ball: board.ball,
      paths: board.paths,
      arena: sanitizeArena(board.arena),
    };
    const { error } = await admin.from('match_public_boards').upsert({
      indicator_id: indicatorId, board: safe, updated_at: new Date().toISOString(),
    }, { onConflict: 'indicator_id' });
    return error ? json({ error: 'Could not save board' }, 500) : json({ ok: true });
  }

  if (action === 'save_player_stats') {
    if (team !== 'gm') return json({ error: 'Only the match creator or a GM can manage player stats' }, 403);
    const playerId = Number(body?.playerId);
    const playerTeam = body?.team;
    if (!Number.isInteger(playerId) || !['blue','red'].includes(playerTeam) || !body?.stats || typeof body.stats !== 'object') {
      return json({ error: 'Invalid player stats payload' }, 400);
    }
    const isGlobalGM = participant?.match_role === 'gm' || await hasConfiguredDiscordEditorRole(admin, userId);
    if (!isGlobalGM) {
      if (!isOwner) return json({ error: 'Only a Discord GM can edit real player stats' }, 403);
      const { data: publicBoard } = await admin.from('match_public_boards').select('board').eq('indicator_id', indicatorId).maybeSingle();
      const target = publicBoard?.board?.players?.find((p: any) => Number(p.id) === playerId && p.team === playerTeam);
      if (!target?.dummy) return json({ error: 'The board creator may edit stats only for dummy characters' }, 403);
    }
    const ciphertext = await encryptJson({ stats: body.stats, weapons: body.weapons ?? [], practice: body.practice ?? 0, training: body.training ?? 0, rating: body.rating ?? 0 });
    const { error } = await admin.from('match_player_secrets').upsert({
      indicator_id: indicatorId, player_id: playerId, team: playerTeam, ciphertext, updated_at: new Date().toISOString(),
    }, { onConflict: 'indicator_id,player_id' });
    return error ? json({ error: 'Could not save player stats' }, 500) : json({ ok: true });
  }

  if (action === 'read_team_stats') {
    const requestedTeam = body?.team;
    if (!['blue','red'].includes(requestedTeam)) return json({ error: 'Invalid team' }, 400);
    if (team !== 'gm' && requestedTeam !== team) {
      const { data: permissionRow } = await admin.from('match_permissions').select('settings').eq('indicator_id', indicatorId).maybeSingle();
      const settings = permissionRow?.settings ?? {};
      const allowed = settings.viewAllStats === true || (settings.viewOpponentStats === true && (team === 'blue' || team === 'red'));
      if (!allowed) return json({ error: 'You may only view your own team stats unless the board creator enables opponent/all stats' }, 403);
    }
    const { data, error } = await admin.from('match_player_secrets').select('player_id,ciphertext')
      .eq('indicator_id', indicatorId).eq('team', requestedTeam);
    if (error) return json({ error: 'Could not load team stats' }, 500);
    try {
      const players = await Promise.all((data ?? []).map(async row => ({
        playerId: row.player_id, ...(await decryptJson(row.ciphertext)),
      })));
      return json({ team: requestedTeam, players });
    } catch { return json({ error: 'Could not decrypt player stats' }, 500); }
  }

  if (action === 'add_member') {
    if (!isOwner) return json({ error: 'Only the match owner can assign participants' }, 403);
    const targetUserId = typeof body?.userId === 'string' ? body.userId : '';
    const targetTeam = body?.team;
    if (!targetUserId || !['blue','red'].includes(targetTeam)) return json({ error: 'Valid userId and team are required' }, 400);
    const { error } = await admin.from('match_members').upsert({
      indicator_id: indicatorId, user_id: targetUserId, team: targetTeam,
    }, { onConflict: 'indicator_id,user_id' });
    return error ? json({ error: 'Could not assign participant' }, 500) : json({ ok: true });
  }

  if (action === 'list_participants') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    const { data: me } = await admin.from('match_participants').select('match_role,team')
      .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    if (!isOwner && !me) return json({ error: 'You are not a participant in this match' }, 403);
    const { data, error } = await admin.from('match_participants')
      .select('user_id,match_role,team,character_id,discord_server_id,discord_role_id,created_at')
      .eq('indicator_id', indicatorId).order('created_at');
    if (error) return json({ error: 'Could not load participants' }, 500);
    const participants = await Promise.all((data ?? []).map(async (row: any) => {
      const { data: authData } = await admin.auth.admin.getUserById(row.user_id);
      const metadata = authData?.user?.user_metadata ?? {};
      return {
        ...row,
        is_creator: row.user_id === match.owner_id,
        display_name: metadata.full_name ?? metadata.name ?? metadata.user_name ?? metadata.preferred_username ?? row.user_id,
        discord_username: metadata.custom_claims?.global_name ?? metadata.global_name ?? metadata.user_name ?? null,
      };
    }));
    return json({ participants });
  }

  if (action === 'set_participant_character') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    const isOwner = match?.owner_id === userId;
    const { data: me } = await admin.from('match_participants').select('match_role')
      .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    if (!isOwner && me?.match_role !== 'gm') return json({ error: 'Only the match creator or a GM can link characters' }, 403);
    const targetUserId = typeof body?.userId === 'string' ? body.userId : '';
    const characterId = body?.characterId === null || body?.characterId === '' ? null : String(body?.characterId ?? '').slice(0,128);
    if (!targetUserId) return json({ error: 'userId is required' }, 400);
    const { data: target } = await admin.from('match_participants').select('user_id')
      .eq('indicator_id', indicatorId).eq('user_id', targetUserId).maybeSingle();
    if (!target) return json({ error: 'Participant not found in this match' }, 404);
    const { error } = await admin.from('match_participants').update({ character_id: characterId, updated_at: new Date().toISOString() })
      .eq('indicator_id', indicatorId).eq('user_id', targetUserId);
    return error ? json({ error: 'Could not link character' }, 500) : json({ ok: true, characterId });
  }

  if (action === 'set_participant_role') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    const { data: managerParticipant } = await admin.from('match_participants').select('match_role').eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    const canManageParticipants = isOwner || managerParticipant?.match_role === 'gm';
    if (!canManageParticipants) return json({ error: 'Only the board creator or a Discord GM can manage match roles' }, 403);
    const targetUserId = typeof body?.userId === 'string' ? body.userId : '';
    const role = body?.matchRole;
    const participantTeam = ['blue','red'].includes(body?.team) ? body.team : null;
    if (!targetUserId || !['player','spectator'].includes(role)) {
      return json({ error: 'Only player or spectator roles can be assigned manually; GM access comes from Discord roles' }, 400);
    }
    const { error } = await admin.from('match_participants').upsert({
      indicator_id: indicatorId, user_id: targetUserId, match_role: role,
      team: role === 'player' ? participantTeam : null,
    }, { onConflict: 'indicator_id,user_id' });
    if (error) return json({ error: 'Could not update participant role' }, 500);
    if (role === 'player' && participantTeam) {
      await admin.from('match_members').upsert({ indicator_id: indicatorId, user_id: targetUserId, team: participantTeam }, { onConflict: 'indicator_id,user_id' });
    } else {
      await admin.from('match_members').delete().eq('indicator_id', indicatorId).eq('user_id', targetUserId);
    }
    return json({ ok: true });
  }

  if (action === 'get_match_settings') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    const { data: me } = await admin.from('match_participants').select('match_role')
      .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    if (!isOwner && !me) return json({ error: 'You are not a participant in this match' }, 403);
    const { data, error } = await admin.from('match_permissions').select('*')
      .eq('indicator_id', indicatorId).maybeSingle();
    if (error) return json({ error: 'Could not load match settings' }, 500);
    return json({ settings: data ?? null });
  }

  if (action === 'save_match_settings') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    const canManageSettings = isOwner || await hasConfiguredDiscordEditorRole(admin, userId);
    if (!canManageSettings) return json({ error: 'Only the match creator or a Discord GM can edit match settings' }, 403);
    const incoming = body?.settings;
    if (!incoming || typeof incoming !== 'object') return json({ error: 'Settings object is required' }, 400);
    const allowed = ['playersMoveOwn','captainBlue','captainRed','manageParticipants','viewOwnTeamStats','viewOpponentStats','viewAllStats','editScore','editClock','editPaths'];
    const { data: existing } = await admin.from('match_permissions').select('settings,blue_discord_server_id,blue_discord_role_id,red_discord_server_id,red_discord_role_id')
      .eq('indicator_id', indicatorId).maybeSingle();
    const merged: Record<string, unknown> = { ...(existing?.settings ?? {}) };
    for (const key of allowed) if (typeof incoming[key] === 'boolean') merged[key] = incoming[key];
    delete merged.editArena; delete merged.editCharacterCards; delete merged.editMatchStats; delete merged.addPlayers;
    const patch = {
      indicator_id: indicatorId, settings: merged,
      blue_discord_server_id: typeof incoming.blueDiscordServerId === 'string' ? incoming.blueDiscordServerId.slice(0,100) : existing?.blue_discord_server_id ?? null,
      blue_discord_role_id: typeof incoming.blueDiscordRoleId === 'string' ? incoming.blueDiscordRoleId.slice(0,100) : existing?.blue_discord_role_id ?? null,
      red_discord_server_id: typeof incoming.redDiscordServerId === 'string' ? incoming.redDiscordServerId.slice(0,100) : existing?.red_discord_server_id ?? null,
      red_discord_role_id: typeof incoming.redDiscordRoleId === 'string' ? incoming.redDiscordRoleId.slice(0,100) : existing?.red_discord_role_id ?? null,
      updated_at: new Date().toISOString(),
    };
    const { error } = await admin.from('match_permissions').upsert(patch, { onConflict: 'indicator_id' });
    return error ? json({ error: 'Could not save match settings' }, 500) : json({ ok: true });
  }

  if (action === 'read_character_profile') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    const characterId = typeof body?.characterId === 'string' ? body.characterId.slice(0,128) : '';
    if (!characterId) return json({ error: 'characterId is required' }, 400);
    if (team !== 'gm') {
      const { data: publicBoard } = await admin.from('match_public_boards').select('board').eq('indicator_id', indicatorId).maybeSingle();
      const target = publicBoard?.board?.players?.find((p: any) => String(p.id) === characterId && p.team === team);
      if (!target) return json({ error: 'You may only view profiles of players on your team' }, 403);
    }
    const { data, error } = await admin.from('character_profiles').select('character_id,display_name,current_offer,goals,matches,wins,draws,losses,extra_public_stats,updated_at')
      .eq('character_id', characterId).maybeSingle();
    if (error) return json({ error: 'Could not read character profile' }, 500);
    return json({ profile: data ?? { character_id: characterId, display_name: '', current_offer: '—', goals: 0, matches: 0, wins: 0, draws: 0, losses: 0, extra_public_stats: {} } });
  }

  if (action === 'save_character_profile') {
    if (!userId) return json({ error: 'Sign-in required' }, 401);
    const { data: me } = await admin.from('match_participants').select('match_role')
      .eq('indicator_id', indicatorId).eq('user_id', userId).maybeSingle();
    const isGlobalGM = me?.match_role === 'gm' || await hasConfiguredDiscordEditorRole(admin, userId);
    if (!isGlobalGM) return json({ error: 'Only users with a Discord GM role can edit character cards' }, 403);
    const characterId = typeof body?.characterId === 'string' ? body.characterId.slice(0,128) : '';
    const profile = body?.profile;
    if (!characterId || !profile || typeof profile !== 'object') return json({ error: 'Invalid character profile' }, 400);
    const nonNegativeInt = (v: unknown) => Number.isInteger(v) && Number(v) >= 0 ? Number(v) : 0;
    const patch = {
      character_id: characterId,
      display_name: typeof profile.display_name === 'string' ? profile.display_name.slice(0,120) : '',
      current_offer: typeof profile.current_offer === 'string' ? profile.current_offer.slice(0,120) : '—',
      goals: nonNegativeInt(profile.goals), matches: nonNegativeInt(profile.matches),
      wins: nonNegativeInt(profile.wins), draws: nonNegativeInt(profile.draws), losses: nonNegativeInt(profile.losses),
      extra_public_stats: profile.extra_public_stats && typeof profile.extra_public_stats === 'object' ? profile.extra_public_stats : {},
      updated_by: userId, updated_at: new Date().toISOString(),
    };
    const { error } = await admin.from('character_profiles').upsert(patch, { onConflict: 'character_id' });
    return error ? json({ error: 'Could not save character profile' }, 500) : json({ ok: true, profile: patch });
  }

  return json({ error: 'Unknown action' }, 400);
});
