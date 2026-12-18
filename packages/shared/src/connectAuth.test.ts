import { describe, expect, it } from "vite-plus/test";

import { buildConnectClerkAuthorizeUrl, connectLoopbackRedirectUri } from "./connectAuth.ts";

describe("connectAuth", () => {
  it("asks Clerk for a PKCE code sent back to the loopback callback", () => {
    const url = new URL(
      buildConnectClerkAuthorizeUrl({
        authorizationEndpoint: "https://clerk.gabcode.dev/oauth/authorize",
        clientId: "client-1",
        redirectUri: connectLoopbackRedirectUri(34338),
        scopes: ["openid", "offline_access"],
        state: "q7mK9xV2pL4nR8sT6wYzAQ",
        challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      }),
    );

    expect(`${url.origin}${url.pathname}`).toBe("https://clerk.gabcode.dev/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client-1",
      redirect_uri: "http://127.0.0.1:34338/callback",
      response_type: "code",
      scope: "openid offline_access",
      state: "q7mK9xV2pL4nR8sT6wYzAQ",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    });
  });
});
