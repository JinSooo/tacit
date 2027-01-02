// Logical points before Dynamic Type / font scaling. Native controls need
// the same geometry before NSH finishes mapping its first page.
export const mobileLayout = {
  gutter: 20,
  control: 48,
  trailing: 6,
  button: 44,
  statusMark: 24,
  recordGap: 12,
  recordIcon: 18,
  fieldRadius: 16,
  settingsRadius: 22,
  daySize: 28,
  headingSize: 17,
  bodySize: 16,
  readingLine: 26,
  // Reserve one line per entry while the first NSH layout is in flight.
  entryTop: 11,
  entryBottom: 13,
  entryLine: 25,
  entryWaitMs: 250,
  titleLines: 2,
  summaryLines: 3,
  rulerInset: 44,
  longRulerInset: 67,
  rulerHeight: 48,
  pinGap: 4,
  anchorPercent: 22,
} as const;
