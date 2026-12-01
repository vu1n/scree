import { it } from "bun:test";

import { explore, gens } from "../src/index.ts";
import { maze } from "./maze.ts";

const letters = process.env.HUNT_LETTERS ?? "abc";

it("hunts the maze with the letters it is given", async () => {
  await explore(
    "maze",
    gens.string(gens.elements(...letters), { max: 8 }),
    (path) => maze(path) < 4,
    { seed: 1, tests: 3000, regressions: false },
  );
});
