// App standard WEB-4: no HTML string reaches a DOM sink. eslint-plugin-no-unsanitized flags innerHTML,
// outerHTML, insertAdjacentHTML, document.write and their kin; the page also runs Trusted Types with no
// policy, so a sink that slipped past this would throw at runtime. Only these rules run here: style is not
// this file's job. `npm run lint`, and CI runs it before the tests.
import nounsanitized from "eslint-plugin-no-unsanitized";
import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/**", "node_modules/**", "traces/**"] },
  {
    files: ["web/src/**/*.{ts,tsx}", "server/**/*.ts"],
    // The string-taking globals no-implied-eval looks for: without them declared it cannot tell a call is the global one.
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { setTimeout: "readonly", setInterval: "readonly", setImmediate: "readonly", execScript: "readonly", window: "readonly", globalThis: "readonly", self: "readonly" } },
    plugins: { "no-unsanitized": nounsanitized },
    // WEB-1 ASVS V1.3.2: no string becomes code (eval, new Function, setTimeout/setInterval with a string).
    rules: { "no-unsanitized/method": "error", "no-unsanitized/property": "error", "no-eval": "error", "no-implied-eval": "error", "no-new-func": "error" },
  },
];
