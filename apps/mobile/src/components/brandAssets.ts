import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/dev/web-apple-touch-180.png")
    : appVariant === "preview"
      ? require("../../../../assets/nightly/web-apple-touch-180.png")
      : require("../../../../assets/prod/web-apple-touch-180.png");
