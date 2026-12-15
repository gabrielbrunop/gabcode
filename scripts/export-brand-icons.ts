#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp from "sharp";

import {
  BRAND_ASSET_PATHS,
  DEVELOPMENT_PUBLIC_ICON_OVERRIDES,
  type BrandAssetVariantPaths,
} from "./lib/brand-assets.ts";
import {
  brandIconAndroidLayerSvg,
  brandIconSvg,
  type BrandIconShape,
  type BrandIconVariant,
} from "./lib/brand-icon.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const ANDROID_ASSET_DIRECTORY = "apps/mobile/assets";
const DOCS_PUBLIC_DIRECTORY = "apps/docs/public";
// Android draws adaptive icon layers on a 108dp canvas; 432px is its xxxhdpi size.
const ANDROID_LAYER_SIZE = 432;
const ANDROID_NOTIFICATION_SIZE = 96;

export class IconExportFileSystemError extends Schema.TaggedError<IconExportFileSystemError>()(
  "IconExportFileSystemError",
  {
    operation: Schema.String,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Icon export could not ${this.operation} ${this.path}.`;
  }
}

export class IconExportRenderError extends Schema.TaggedError<IconExportRenderError>()(
  "IconExportRenderError",
  {
    asset: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Icon export could not render ${this.asset}.`;
  }
}

export class IconExportAssetsStaleError extends Schema.TaggedError<IconExportAssetsStaleError>()(
  "IconExportAssetsStaleError",
  {
    paths: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Generated icon assets are stale:\n${this.paths.map((path) => `- ${path}`).join("\n")}`;
  }
}

const VARIANTS: ReadonlyArray<readonly [BrandIconVariant, BrandAssetVariantPaths]> = [
  ["production", BRAND_ASSET_PATHS.production],
  ["development", BRAND_ASSET_PATHS.development],
  ["nightly", BRAND_ASSET_PATHS.nightly],
];

const rasterize = (asset: string, svg: string, size: number) =>
  Effect.tryPromise({
    try: () => sharp(Buffer.from(svg)).resize(size, size).png().toBuffer(),
    catch: (cause) => new IconExportRenderError({ asset, cause }),
  });

const renderVariant = Effect.fn("iconExport.renderVariant")(function* (
  variant: BrandIconVariant,
  paths: BrandAssetVariantPaths,
) {
  const render = (shape: BrandIconShape, size: number) =>
    rasterize(`${variant} ${shape} ${size}px`, brandIconSvg(variant, shape), size);
  const icoRenditions = yield* Effect.forEach(WINDOWS_ICON_SIZES, (size) =>
    render("rounded", size).pipe(Effect.map((contents) => ({ size, contents }))),
  );
  const ico = yield* Effect.try({
    try: () => encodePngIco(icoRenditions),
    catch: (cause) => new IconExportRenderError({ asset: `${variant} ico`, cause }),
  });

  return new Map<string, Buffer>([
    [paths.macosPng, yield* render("macos", 1024)],
    [paths.iosPng, yield* render("square", 1024)],
    [paths.universalPng, yield* render("rounded", 1024)],
    [paths.windowsIco, ico],
    [paths.webFaviconIco, ico],
    [paths.webFavicon16Png, yield* render("rounded", 16)],
    [paths.webFavicon32Png, yield* render("rounded", 32)],
    [paths.webAppleTouchPng, yield* render("rounded", 180)],
    [paths.webIcon192Png, yield* render("rounded", 192)],
    [paths.webIcon512Png, yield* render("rounded", 512)],
    [
      `${ANDROID_ASSET_DIRECTORY}/android-icon-background-${paths.directory}.png`,
      yield* rasterize(
        `${variant} android background`,
        brandIconAndroidLayerSvg(variant, "background"),
        ANDROID_LAYER_SIZE,
      ),
    ],
  ]);
});

// The glyph alone is the adaptive foreground and the themed-icon mark. Filled white and fitted to
// its canvas, it is the notification icon, which Android tints itself.
const renderAndroidGlyphs = Effect.gen(function* () {
  const foreground = yield* rasterize(
    "android foreground",
    brandIconAndroidLayerSvg("production", "foreground"),
    ANDROID_LAYER_SIZE,
  );
  const whiteGlyph = yield* rasterize(
    "android notification glyph",
    brandIconAndroidLayerSvg("production", "foreground", "#ffffff"),
    ANDROID_LAYER_SIZE,
  );
  const notification = yield* Effect.tryPromise({
    try: () =>
      sharp(whiteGlyph)
        .trim()
        .resize(ANDROID_NOTIFICATION_SIZE, ANDROID_NOTIFICATION_SIZE, {
          fit: "contain",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer(),
    catch: (cause) => new IconExportRenderError({ asset: "android notification", cause }),
  });
  return new Map<string, Buffer>([
    [`${ANDROID_ASSET_DIRECTORY}/android-icon-foreground.png`, foreground],
    [`${ANDROID_ASSET_DIRECTORY}/android-icon-mark.png`, foreground],
    [`${ANDROID_ASSET_DIRECTORY}/android-notification-icon.png`, notification],
  ]);
});

const writeAtomically = Effect.fn("iconExport.writeAtomically")(function* (
  repositoryRoot: string,
  relativePath: string,
  contents: Buffer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = path.join(repositoryRoot, relativePath);
  const temporaryPath = `${targetPath}.tmp`;
  const failed = (operation: string, target: string) => (cause: unknown) =>
    new IconExportFileSystemError({ operation, path: target, cause });
  yield* fs
    .makeDirectory(path.dirname(targetPath), { recursive: true })
    .pipe(Effect.mapError(failed("make-directory", path.dirname(targetPath))));
  yield* fs
    .writeFile(temporaryPath, contents)
    .pipe(Effect.mapError(failed("write-file", temporaryPath)));
  yield* fs
    .rename(temporaryPath, targetPath)
    .pipe(Effect.mapError(failed("rename-file", targetPath)));
});

const isCurrent = Effect.fn("iconExport.isCurrent")(function* (
  repositoryRoot: string,
  relativePath: string,
  expected: Buffer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = path.join(repositoryRoot, relativePath);
  const failed = (operation: string) => (cause: unknown) =>
    new IconExportFileSystemError({ operation, path: targetPath, cause });
  if (!(yield* fs.exists(targetPath).pipe(Effect.mapError(failed("check-path"))))) return false;
  const actual = yield* fs.readFile(targetPath).pipe(Effect.mapError(failed("read-file")));
  return Buffer.from(actual).equals(expected);
});

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (checkOnly: boolean) {
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");

  const generated = new Map<string, Buffer>();
  for (const [variant, paths] of VARIANTS) {
    for (const [relativePath, contents] of yield* renderVariant(variant, paths)) {
      generated.set(relativePath, contents);
    }
  }
  for (const [relativePath, contents] of yield* renderAndroidGlyphs) {
    generated.set(relativePath, contents);
  }
  for (const override of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
    const contents = generated.get(override.sourceRelativePath);
    if (contents === undefined) {
      return yield* Effect.die(
        new Error(`Generated development web icon is missing: ${override.sourceRelativePath}`),
      );
    }
    generated.set(override.targetRelativePath, contents);
  }

  // The docs site shows the release icon: as its header logo, scaled by the browser, and its tab icons.
  generated.set(
    `${DOCS_PUBLIC_DIRECTORY}/logo.svg`,
    Buffer.from(brandIconSvg("production", "rounded")),
  );
  for (const [source, target] of [
    [BRAND_ASSET_PATHS.production.webFaviconIco, "favicon.ico"],
    [BRAND_ASSET_PATHS.production.webAppleTouchPng, "apple-touch-icon.png"],
  ] as const) {
    const contents = generated.get(source);
    if (contents === undefined) {
      return yield* Effect.die(new Error(`Generated docs icon is missing: ${source}`));
    }
    generated.set(`${DOCS_PUBLIC_DIRECTORY}/${target}`, contents);
  }

  if (checkOnly) {
    const stale = yield* Effect.filter(
      [...generated.entries()],
      ([relativePath, contents]) =>
        isCurrent(repositoryRoot, relativePath, contents).pipe(Effect.map((current) => !current)),
      { concurrency: "unbounded" },
    );
    if (stale.length > 0) {
      return yield* new IconExportAssetsStaleError({
        paths: stale.map(([relativePath]) => relativePath),
      });
    }
    yield* Console.log(`All ${generated.size} generated icon assets are current.`);
    return;
  }

  yield* Effect.forEach(
    generated,
    ([relativePath, contents]) => writeAtomically(repositoryRoot, relativePath, contents),
    { concurrency: 1, discard: true },
  );
  yield* Console.log(`Updated ${generated.size} generated icon assets.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Verify generated icon assets without modifying files."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) => exportBrandIcons(check),
).pipe(
  Command.withDescription(
    "Render the app, web, and Android icons of every build channel from scripts/lib/brand-icon.ts.",
  ),
);

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
