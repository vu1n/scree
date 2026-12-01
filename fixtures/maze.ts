export function maze(path: string): number {
  if (path[0] === "m") {
    if (path[1] === "a") {
      if (path[2] === "z") {
        if (path[3] === "e") return 4;
        return 3;
      }
      return 2;
    }
    return 1;
  }
  return 0;
}
