// Every build channel keeps the same files in its own folder; scripts/export-brand-icons.ts
// renders them all.
const variantPaths = <const Directory extends string>(directory: Directory) =>
  ({
    directory,
    macosPng: `assets/${directory}/icon-macos-1024.png`,
    iosPng: `assets/${directory}/icon-ios-1024.png`,
    universalPng: `assets/${directory}/icon-universal-1024.png`,
    windowsIco: `assets/${directory}/icon-windows.ico`,
    webFaviconIco: `assets/${directory}/web-favicon.ico`,
    webFavicon16Png: `assets/${directory}/web-favicon-16x16.png`,
    webFavicon32Png: `assets/${directory}/web-favicon-32x32.png`,
    webAppleTouchPng: `assets/${directory}/web-apple-touch-180.png`,
    webIcon192Png: `assets/${directory}/web-icon-192x192.png`,
    webIcon512Png: `assets/${directory}/web-icon-512x512.png`,
  }) as const;

export type BrandAssetVariantPaths = ReturnType<typeof variantPaths>;

export const BRAND_ASSET_PATHS = {
  production: variantPaths("prod"),
  development: variantPaths("dev"),
  nightly: variantPaths("nightly"),
} as const;

export type WebAssetBrand = "development" | "nightly" | "production";

export const WEB_ASSET_CHANNELS = ["latest", "nightly"] as const;

export type WebAssetChannel = (typeof WEB_ASSET_CHANNELS)[number];

export function resolveWebAssetBrandForChannel(channel: WebAssetChannel): WebAssetBrand {
  return channel === "nightly" ? "nightly" : "production";
}

export interface IconOverride {
  readonly sourceRelativePath: string;
  readonly targetRelativePath: string;
}

const WEB_ICON_TARGET_FILENAMES = {
  faviconIco: "favicon.ico",
  favicon16Png: "favicon-16x16.png",
  favicon32Png: "favicon-32x32.png",
  appleTouchIconPng: "apple-touch-icon.png",
  icon192Png: "icon-192x192.png",
  icon512Png: "icon-512x512.png",
} as const;

export function resolveWebIconOverrides(
  brand: WebAssetBrand,
  targetDirectory: string,
): ReadonlyArray<IconOverride> {
  const paths = BRAND_ASSET_PATHS[brand];
  const sourcePaths = {
    faviconIco: paths.webFaviconIco,
    favicon16Png: paths.webFavicon16Png,
    favicon32Png: paths.webFavicon32Png,
    appleTouchIconPng: paths.webAppleTouchPng,
    icon192Png: paths.webIcon192Png,
    icon512Png: paths.webIcon512Png,
  } satisfies Record<keyof typeof WEB_ICON_TARGET_FILENAMES, string>;
  return [
    {
      sourceRelativePath: sourcePaths.faviconIco,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.faviconIco}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon16Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.favicon16Png}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon32Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.favicon32Png}`,
    },
    {
      sourceRelativePath: sourcePaths.appleTouchIconPng,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.appleTouchIconPng}`,
    },
    {
      sourceRelativePath: sourcePaths.icon192Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.icon192Png}`,
    },
    {
      sourceRelativePath: sourcePaths.icon512Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.icon512Png}`,
    },
  ];
}

export const DEVELOPMENT_ICON_OVERRIDES = resolveWebIconOverrides("development", "dist/client");

export const DEVELOPMENT_PUBLIC_ICON_OVERRIDES = resolveWebIconOverrides(
  "development",
  "apps/web/public",
);
