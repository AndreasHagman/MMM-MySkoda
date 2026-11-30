"use strict";

const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  js.configs.recommended,
  {
    files: ["eslint.config.js", "test/**/*.test.js", "scripts/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: {
        ...globals.node
      }
    }
  },
  {
    files: ["node_helper.js", "skoda-api.js", "skoda-shape.js", "rate-budget.js", "vehicle-controller.js", "pin-gate.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.node,
        ...globals.es2021
      }
    }
  },
  {
    files: ["MMM-MySkoda.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.es2021,
        Module: "readonly",
        Log: "readonly",
        config: "readonly"
      }
    }
  }
];
