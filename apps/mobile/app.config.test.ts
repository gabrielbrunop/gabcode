import * as NodeFS from "node:fs";

import { APP_WEBSITE_URL } from "@t3tools/shared/appIdentity";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Apple fetches the file by this exact name, with no extension.
const appleAppSiteAssociation = JSON.parse(
  NodeFS.readFileSync(
    new URL("../site/public/.well-known/apple-app-site-association", import.meta.url),
    "utf8",
  ),
) as { applinks: { details: Array<{ appIDs: Array<string> }> } };

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "dev.gabcode.phone"],
  ["production", "dev.gabcode.phone"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread and prompt links open this app only while the website lists it.
  const host = new URL(APP_WEBSITE_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
    { scheme: "https", host, path: "/new" },
  ]);
});
