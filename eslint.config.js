import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import functional from "eslint-plugin-functional";

// Coding standards from CLAUDE.md are errors. Violations that existed when the
// rules were introduced are recorded in eslint-suppressions.json, so only NEW
// violations fail lint. After fixing old code, run `npm run lint:prune` to
// shrink the suppressions file; never add entries to it by hand.

const TESTS = ["src/**/*.test.{ts,tsx}", "src/**/__tests__/**", "src/**/test-utils/**", "src/**/*.fixtures.ts"];

const COMPONENT_SYNTAX = [
  {
    selector: "AwaitExpression",
    message: "Ink components only render. Async work goes in a store action or a service. See CLAUDE.md.",
  },
  {
    selector: "CallExpression[callee.name=/^(fetch|setInterval)$/]",
    message: "Ink components only render. Requests and polling go in a store action or a service. See CLAUDE.md.",
  },
  {
    selector: "CallExpression[callee.property.name=/^(getState|subscribe|setState)$/][callee.object.name=/Store$/]",
    message: "Components read stores only through a hook in src/ui/hooks/ and write them only through store actions. See CLAUDE.md.",
  },
];

const SIDE_EFFECT_MODULES = [
  "fs", "node:fs", "fs/promises", "node:fs/promises",
  "child_process", "node:child_process",
  "net", "node:net", "http", "node:http", "https", "node:https",
  "node-pty", "ws",
].map((name) => ({
  name,
  message: "No file system, process, network or socket calls in a component. Put them in a store action or a service. See CLAUDE.md.",
}));

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Downgrade to warn — pre-existing patterns that need separate refactor
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
    },
  },
  {
    rules: {
      // Allow unused vars prefixed with _
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // Allow explicit any in justified places (connector adapters, dynamic imports)
      "@typescript-eslint/no-explicit-any": "warn",
      // Allow non-null assertions but flag them
      "@typescript-eslint/no-non-null-assertion": "warn",
      // Allow empty catch blocks (common in best-effort cleanup)
      "no-empty": ["error", { allowEmptyCatch: true }],
      // Allow require() for dynamic imports
      "@typescript-eslint/no-require-imports": "off",
      // @ts-ignore used for optional deps with no types
      "@typescript-eslint/ban-ts-comment": ["warn", { "ts-ignore": "allow-with-description" }],
      // Control chars in regex used for ANSI stripping
      "no-control-regex": "off",
    },
  },

  // ── Coding standards: all source code ─────────────────────────────────────
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { functional },
    // immutable-data needs types to tell `items.push()` from `router.push()`.
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "prefer-const": "error",
      "no-var": "error",
      "functional/no-let": "error",
      "functional/no-loop-statements": "error",
      "functional/immutable-data": ["error", { ignoreClasses: "fieldsOnly", ignoreImmediateMutation: true }],
      "no-param-reassign": ["error", { props: true }],
      "max-lines": ["error", { max: 300, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    // Ink component files: smaller cap, and components only render.
    files: ["src/**/*.tsx"],
    rules: {
      "max-lines": ["error", { max: 200, skipBlankLines: true, skipComments: true }],
      "no-restricted-syntax": ["error", ...COMPONENT_SYNTAX],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react",
              importNames: ["useSyncExternalStore"],
              message: "Read stores through a custom hook in src/ui/hooks/. See CLAUDE.md.",
            },
            ...SIDE_EFFECT_MODULES,
          ],
        },
      ],
    },
  },
  {
    // Tests are exempt from the immutability, functional-style and size rules.
    // tsconfig excludes them, so they are linted without types.
    files: TESTS,
    languageOptions: { parserOptions: { projectService: false } },
    rules: {
      "functional/no-let": "off",
      "functional/no-loop-statements": "off",
      "functional/immutable-data": "off",
      "no-param-reassign": "off",
      "max-lines": "off",
      "no-restricted-syntax": "off",
      "no-restricted-imports": "off",
    },
  },
  {
    ignores: ["dist/", "node_modules/", ".flaio/", ".claude/"],
  },
);
