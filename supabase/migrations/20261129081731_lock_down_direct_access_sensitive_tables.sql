-- All application access to these tables is mediated by Edge Functions using service_role.
-- The public/authenticated roles must not have direct table privileges as defense in depth.
REVOKE ALL PRIVILEGES ON TABLE
  public."BlueLockBase",
  public.career_stats,
  public.character_profiles,
  public.characters,
  public.match_bookmarks,
  public.match_members,
  public.match_participants,
  public.match_permissions,
  public.match_player_secrets,
  public.match_public_boards,
  public.offers,
  public.player_costs,
  public.team_players,
  public.teams,
  public.traits,
  public.transfers
FROM anon, authenticated;

-- Match metadata and board payloads are served through the authenticated Edge Function.
DROP POLICY IF EXISTS "Authenticated users can view matches" ON public.match_boards;
REVOKE SELECT ON TABLE public.match_boards FROM anon, authenticated;
