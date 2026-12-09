// Sample-name series for the folder uploaders' "fill series" button: from a row's sample name,
// the names the rows below most likely have (TF00235 -> TF00236, TF00237, ...).

/**
 * The next `count` names after `name`, counting up its last run of digits and keeping its zero
 * padding (TF00235 -> TF00236; film-3a -> film-4a; A099 -> A100; 9 -> 10). Empty when the name
 * has no digits.
 */
export function sampleSeries(name: string, count: number): string[] {
  const m = /^(.*\D|)(\d+)(\D*)$/.exec(name)
  if (!m || count <= 0) return []
  const [, prefix, digits, suffix] = m
  const start = BigInt(digits)
  const out: string[] = []
  for (let i = 1; i <= count; i++) {
    out.push(`${prefix}${(start + BigInt(i)).toString().padStart(digits.length, "0")}${suffix}`)
  }
  return out
}
