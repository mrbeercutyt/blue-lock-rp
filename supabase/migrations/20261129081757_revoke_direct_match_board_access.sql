-- Direct Data API access to match boards is not used by the application.
-- Edge Functions perform access checks and use service_role.
REVOKE ALL PRIVILEGES ON TABLE public.match_boards FROM anon, authenticated;
