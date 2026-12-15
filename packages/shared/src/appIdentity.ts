// GabCode's public identity. It differs from T3 Code's in every name the operating system, other
// apps or the network see, so both install side by side and never share data or links.

/** The data directory under the user's home; `T3CODE_HOME` overrides it. */
export const APP_HOME_DIRECTORY = ".gabcode";

export const APP_SCHEMES = {
  production: "gabcode",
  development: "gabcode-dev",
  preview: "gabcode-preview",
} as const;

/** Matches the URL protocol of any channel's scheme, such as `gabcode:` or `gabcode-dev:`. */
export const APP_SCHEME_PROTOCOL = /^gabcode(?:-[a-z]+)?:$/;

export const APP_DOMAIN = "gabcode.dev";
export const APP_SITE_URL = `https://${APP_DOMAIN}`;
export const APP_HOSTED_URL = `https://app.${APP_DOMAIN}`;

export const APP_REPOSITORY = "gabrielbrunop/gabcode";
export const APP_REPOSITORY_URL = `https://github.com/${APP_REPOSITORY}`;

/** The command-line program's name. */
export const APP_CLI_NAME = "gabcode";

/** The desktop app's bundle id; also its Windows AppUserModelID and managed-policy domain. */
export const APP_BUNDLE_ID = "dev.gabcode.desktop";
export const APP_DEVELOPMENT_BUNDLE_ID = "dev.gabcode.desktop.dev";

/** The background service's name, and its launchd label beside the app's bundle id. */
export const APP_SERVICE_NAME = "gabcode";
export const APP_SERVICE_LAUNCHD_LABEL = "dev.gabcode.service";
