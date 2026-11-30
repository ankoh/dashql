import {defineConfig} from "vitest/config";

export default defineConfig({
    test: {
        environment: "node",
        include: ["src/**/*.test.ts"],
        // The tests of the agents start shells, Node processes and servers, which take seconds on a loaded machine
        testTimeout: 30000,
    },
});
