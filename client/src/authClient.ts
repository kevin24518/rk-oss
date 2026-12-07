// Better Auth client (multi-user phase). Talks to the /api/auth/*
// endpoints served by our own Hono app; sessions are server-side rows
// behind an HttpOnly cookie, so banning a user or changing a password
// revokes their existing sessions immediately.

import { createAuthClient } from "better-auth/react";
import { adminClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  plugins: [adminClient()],
});

export const { useSession, signOut } = authClient;
