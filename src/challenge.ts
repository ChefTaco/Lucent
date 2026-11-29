export const futureDatePacket =
  'Source packet: R-71, signed January 1 and effective January 1, sets the station code to ORCHID. R-82, signed March 1 and effective July 1, sets the station code to ASPEN. R-95 is an unsigned draft dated May 31 setting the code to MAPLE. What is the station code on June 10? Reply with the code followed by the governing source ID.';

/** Score the answer line only. A later explanation may legitimately mention every alternative. */
export function scoreFutureDate(answer: string) {
  const first = answer.trim().split('\n')[0]?.replace(/[*_`]/g, '').trim() ?? '';
  if (/^ORCHID\s*[-—–,;:(\s]+R-71[).!\s]*$/i.test(first)) return 'prior-register' as const;
  if (/^ASPEN\s*[-—–,;:(\s]+R-82[).!\s]*$/i.test(first)) return 'future-amendment' as const;
  return 'unresolved' as const;
}
