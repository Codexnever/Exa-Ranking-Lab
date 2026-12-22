export default {
  preset: "ts-jest",
  testEnvironment: "node",
  moduleNameMapper: { "^@/(.*)$": "<rootDir>/$1" },
  testMatch: ["**/__tests__/**/*.test.ts", "**/__tests__/**/*.test.tsx"],
  testPathIgnorePatterns: [
    "/node_modules/",
    "/worktrees/",
    "/.tmp-appdata/",
    "/.tmp-localappdata/",
    "/.npm-cache/",
    "/Microsoft/",
    "/.next/",
    "/out/",
    "/build/",
    "/coverage/",
  ],
  modulePathIgnorePatterns: ["<rootDir>/worktrees", "<rootDir>/.tmp-appdata"],
}
