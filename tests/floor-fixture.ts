/** Floor-list args for unit tests of safety.ts: the lists come from the bundled defaults, never from safety.ts. */
import { BUNDLED_FLOOR } from "../defaults.ts";
import { expandHome } from "../safety.ts";

export const FLOOR_LISTS = {
  blockPatterns: BUNDLED_FLOOR.blockPatterns,
  criticalDeletePaths: BUNDLED_FLOOR.criticalDeletePaths,
  dangerLabels: BUNDLED_FLOOR.dangerLabels,
};

/** The bundled protected paths, `~`-expanded against `home`. */
export const bundledProtectedPaths = (home: string): string[] =>
  BUNDLED_FLOOR.protectedPaths.map((path) => expandHome(path, home));
