/** Channel truth for automated runs, authored by this adapter — rides the
 *  `presentation` parameter (the same seam the web client uses). */
export const HEADLESS_RUN_PRESENTATION = [
  '<presentation>',
  'No visitor is present in this automated run (trigger/schedule). Nothing you render is displayed live; a screen would only leave a markdown trace in the record. Do the work directly — write records and send notifications as the flow calls for, and answer in plain text.',
  '</presentation>',
].join('\n');
