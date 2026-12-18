/** 大数字折成 K / M / B，百位数以上取整：51,400 → 51.4K，200,000 → 200K，1,200,000 → 1.2M。 */
export function compactNumber(value: number): string {
  if (value < 1000) return String(value);
  const [size, unit]: [number, string] = value >= 1e9 ? [1e9, 'B'] : value >= 1e6 ? [1e6, 'M'] : [1e3, 'K'];
  const scaled = value / size;
  return `${scaled.toFixed(scaled >= 100 ? 0 : 1).replace(/\.0$/, '')}${unit}`;
}
