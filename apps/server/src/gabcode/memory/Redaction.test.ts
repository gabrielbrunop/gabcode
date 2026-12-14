import { assert, describe, it } from "@effect/vitest";

import { byteLength } from "./Lines.ts";
import { entrySecrets, mask, maskIn, maskJsonText, scanSecrets } from "./Redaction.ts";

describe("redaction", () => {
  it("keeps the byte length of what it overwrites", () => {
    for (const text of ["ab", "password1", "ключ-секрет", "🔑🔑 token", "x".repeat(300)]) {
      assert.strictEqual(byteLength(mask(text)), byteLength(text));
      assert.notInclude(mask(text), text);
    }
    assert.isTrue(mask("supersecretvalue").startsWith("[redacted]"));
  });

  it("masks every occurrence, longest secret first", () => {
    const text = "key abc123456 and abc123456789";
    const masked = maskIn(text, ["abc123456", "abc123456789"]);
    assert.notInclude(masked, "abc123456");
    assert.strictEqual(byteLength(masked), byteLength(text));
  });

  it("masks inside stored JSON and keeps it valid", () => {
    const json = JSON.stringify({ text: 'say "hunter22" now', nested: [{ out: "hunter22\n" }] });
    const masked = maskJsonText(json, ['"hunter22"', "hunter22"]);
    assert.notInclude(masked, "hunter22");
    assert.doesNotThrow(() => JSON.parse(masked));
    assert.strictEqual(maskJsonText(json, ["absent"]), json);
  });

  it("finds likely secrets and points at the value, not its label", () => {
    const found = scanSecrets(
      [
        "export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
        "token: ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "password = correcthorse",
        "postgres://admin:s3cretpass@db:5432/app",
        "nothing to see here",
      ].join("\n"),
    );
    const texts = found.map((secret) => secret.text);
    assert.include(texts, "AKIAIOSFODNN7EXAMPLE");
    assert.include(texts, "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.include(texts, "correcthorse");
    assert.include(texts, "s3cretpass");
    assert.notInclude(texts, "password = correcthorse");
  });

  it("splits a whole entry into the lines its sources hold", () => {
    assert.deepStrictEqual(entrySecrets("shell cat .env\nAPI=1\nSECRET=topsecretvalue\n"), [
      "shell cat .env",
      "SECRET=topsecretvalue",
    ]);
  });
});
