export function grade(score: number): string {
  if (score < 0) throw new RangeError("negative score");
  if (score >= 90) return "A";
  return score >= 50 ? "pass" : "fail";
}
